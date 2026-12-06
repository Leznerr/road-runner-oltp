'use strict';

const { performance } = require('node:perf_hooks');
const { getRecordPlacement } = require('../../src/db');
const { createFixture, readCopies, copiesConverged } = require('./fixtures');

const READ_SHARE = 0.7;
const SERVING_NODES = Object.freeze(['central', 'odd', 'even']);
const LOCK_WAIT_BLOCK_THRESHOLD_MS = 100;

function createSeededRng(seed) {
  let state = (Number(seed) >>> 0) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(list, rand) {
  return list[Math.floor(rand() * list.length)];
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return round2(sorted[index]);
}

function summarizeSeries(values) {
  if (values.length === 0) {
    return { n: 0, meanMs: 0, medianMs: 0, p95Ms: 0, maxMs: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    n: sorted.length,
    meanMs: round2(sum / sorted.length),
    medianMs: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: round2(sorted[sorted.length - 1]),
  };
}

/**
 * Mixed read/write throughput at one isolation level: `workers` loops run for
 * `durationS` seconds over `rows` parity-balanced fixture orders using a reproducible
 * seeded operation stream (70% plain reads / 30% coordinator updates). Tracks
 * confirmed-consistent TPS separately from local-commit TPS so failed or pending
 * propagations never inflate converged throughput.
 */
async function measureIsolationLevelThroughput(
  ctx,
  level,
  { workers, durationS, rows, seed = 20261206, round = 1, executionOrder = 1 }
) {
  const rand = createSeededRng(seed);
  const fixtures = [];
  const validRidersById = new Map();
  const lastCommittedRiderById = new Map();
  const lastConfirmedRiderById = new Map();

  for (let i = 0; i < rows; i += 1) {
    const row = await createFixture(ctx.coordinator, `${ctx.runTag}-bench-${ctx.next()}`);
    fixtures.push(row);
    validRidersById.set(row.id, new Set([Number(row.deliveryRiderId)]));
    lastCommittedRiderById.set(row.id, Number(row.deliveryRiderId));
    lastConfirmedRiderById.set(row.id, Number(row.deliveryRiderId));
  }

  const oddCount = fixtures.filter((f) => f.id % 2 === 1).length;
  const evenCount = fixtures.length - oddCount;
  const fixtureIds = new Set(fixtures.map((f) => f.id));

  // Track serialization order inside the held global lock via signals when available.
  const onCommitted = (mutation) => {
    if (mutation && fixtureIds.has(mutation.id) && mutation.after) {
      lastCommittedRiderById.set(mutation.id, Number(mutation.after.deliveryRiderId));
    }
  };
  const onReplicated = (mutation) => {
    if (mutation && fixtureIds.has(mutation.id) && mutation.after) {
      lastConfirmedRiderById.set(mutation.id, Number(mutation.after.deliveryRiderId));
    }
  };
  if (ctx.signals && typeof ctx.signals.on === 'function') {
    ctx.signals.on('committed', onCommitted);
    ctx.signals.on('replicated', onReplicated);
  }

  const latencies = { read: [], write: [], lockWait: [] };
  const counts = {
    attemptedReads: 0,
    attemptedWrites: 0,
    successfulReads: 0,
    failedReads: 0,
    localCommittedWrites: 0,
    confirmedReplicatedWrites: 0,
    unconfirmedPropagationWrites: 0,
    failedWrites: 0,
    retries: 0,
    blockingCount: 0,
    lockTimeouts: 0,
    propagation: { applied: 0, pending: 0, failed: 0, diverged: 0, other: 0 },
    errors: {},
  };

  let inFlightActive = 0;
  let maxConcurrentInFlight = 0;
  let inFlightDrainedAtBoundary = 0;
  const deadline = performance.now() + durationS * 1000;

  async function workerLoop(workerIndex) {
    // Derive independent worker PRNG stream deterministically from run seed.
    const workerRand = createSeededRng((seed >>> 0) + (workerIndex + 1) * 7919);
    while (performance.now() < deadline) {
      const row = pick(fixtures, workerRand);
      const placement = getRecordPlacement(row.id);
      const isRead = workerRand() < READ_SHARE;
      const opStartedAt = performance.now();
      inFlightActive += 1;
      if (inFlightActive > maxConcurrentInFlight) maxConcurrentInFlight = inFlightActive;

      try {
        if (isRead) {
          counts.attemptedReads += 1;
          const targetCopy = pick(placement.nodes, workerRand);
          const got = await ctx.coordinator.readOrder(row.id, { nodeKey: targetCopy, isolationLevel: level });
          const elapsedOp = performance.now() - opStartedAt;
          const validSet = validRidersById.get(row.id);
          if (!got || Number(got.id) !== row.id || got.orderNumber !== row.orderNumber || !validSet.has(Number(got.deliveryRiderId))) {
            counts.failedReads += 1;
            counts.errors.INVALID_READ_VALUE = (counts.errors.INVALID_READ_VALUE || 0) + 1;
          } else {
            counts.successfulReads += 1;
            latencies.read.push(elapsedOp);
          }
        } else {
          counts.attemptedWrites += 1;
          const candidateRider = 1 + Math.floor(workerRand() * 1_000_000);
          validRidersById.get(row.id).add(candidateRider);
          const result = await ctx.coordinator.updateOrder(
            row.id,
            { deliveryRiderId: candidateRider },
            { servingNode: pick(SERVING_NODES, workerRand), isolationLevel: level }
          );
          const elapsedOp = performance.now() - opStartedAt;
          const lockWait = result.meta && typeof result.meta.lockWaitMs === 'number' ? result.meta.lockWaitMs : 0;
          latencies.lockWait.push(lockWait);
          if (lockWait >= LOCK_WAIT_BLOCK_THRESHOLD_MS) counts.blockingCount += 1;
          counts.localCommittedWrites += 1;
          counts.retries += Math.max(0, (result.meta ? result.meta.attempts : 1) - 1);
          latencies.write.push(elapsedOp);

          const repStatus = result.replication && result.replication.status;
          const repCode = result.replication && result.replication.code;
          if (!ctx.signals || typeof ctx.signals.on !== 'function') {
            lastCommittedRiderById.set(row.id, candidateRider);
          }
          if (repStatus === 'applied') {
            counts.confirmedReplicatedWrites += 1;
            counts.propagation.applied += 1;
            if (!ctx.signals || typeof ctx.signals.on !== 'function') {
              lastConfirmedRiderById.set(row.id, candidateRider);
            }
          } else {
            counts.unconfirmedPropagationWrites += 1;
            if (repCode === 'REPLICATION_DIVERGED') counts.propagation.diverged += 1;
            else if (repStatus === 'pending') counts.propagation.pending += 1;
            else if (repStatus === 'failed') counts.propagation.failed += 1;
            else counts.propagation.other += 1;
            const errKey = repCode || `REPLICATION_${String(repStatus || 'UNKNOWN').toUpperCase()}`;
            counts.errors[errKey] = (counts.errors[errKey] || 0) + 1;
          }
        }
      } catch (err) {
        if (isRead) counts.failedReads += 1;
        else counts.failedWrites += 1;
        const code = (err && (err.code || err.outcome)) || 'UNKNOWN';
        if (code === 'LOCK_TIMEOUT' || code === 'ER_LOCK_WAIT_TIMEOUT') counts.lockTimeouts += 1;
        counts.errors[code] = (counts.errors[code] || 0) + 1;
      } finally {
        inFlightActive -= 1;
        if (performance.now() >= deadline && inFlightActive >= 0) {
          inFlightDrainedAtBoundary += 1;
        }
      }
    }
  }

  const startedAt = performance.now();
  await Promise.all(Array.from({ length: workers }, (_, idx) => workerLoop(idx)));
  const elapsedS = (performance.now() - startedAt) / 1000;

  if (ctx.signals && typeof ctx.signals.off === 'function') {
    ctx.signals.off('committed', onCommitted);
    ctx.signals.off('replicated', onReplicated);
  }

  // Post-measurement independent validation on all 3 nodes (excluded from throughput timing).
  let divergentRows = 0;
  let missingRows = 0;
  let misplacedRows = 0;
  let valueMismatchRows = 0;
  for (const row of fixtures) {
    const placement = getRecordPlacement(row.id);
    const copies = await readCopies(ctx.poolManager, placement);
    const otherFragment = placement.fragmentNode === 'odd' ? 'even' : 'odd';
    const [otherRows] = await ctx.poolManager.execute(otherFragment, 'SELECT id FROM Orders WHERE id = ?', [row.id]);
    if (otherRows.length > 0) misplacedRows += 1;
    if (!copies.central || !copies[placement.fragmentNode]) {
      missingRows += 1;
    } else if (!copiesConverged(copies)) {
      divergentRows += 1;
    } else {
      const centralRider = Number(copies.central.deliveryRiderId);
      const validSet = validRidersById.get(row.id);
      const expectedLast = lastConfirmedRiderById.get(row.id);
      if (!validSet.has(centralRider) || (counts.unconfirmedPropagationWrites === 0 && centralRider !== expectedLast)) {
        valueMismatchRows += 1;
      }
    }
  }

  const attemptedOps = counts.attemptedReads + counts.attemptedWrites;
  const completedConsistentTx = counts.successfulReads + counts.confirmedReplicatedWrites;
  const localCommittedTx = counts.successfulReads + counts.localCommittedWrites;
  const failedTransactions = counts.failedReads + counts.failedWrites;
  const confirmedConsistentTps = round1(completedConsistentTx / elapsedS);
  const localCommitTps = round1(localCommittedTx / elapsedS);

  const allLatencies = [...latencies.read, ...latencies.write];
  const allStats = summarizeSeries(allLatencies);
  const readStats = summarizeSeries(latencies.read);
  const writeStats = summarizeSeries(latencies.write);
  const lockWaitStats = summarizeSeries(latencies.lockWait);
  const errorTotal = Object.values(counts.errors).reduce((a, b) => a + b, 0);

  // Use unused rand cleanly to keep parity metadata crisp
  void rand;

  return {
    level,
    round,
    executionOrder,
    seed,
    workers,
    durationS,
    elapsedS: round2(elapsedS),
    inFlightDrained: inFlightDrainedAtBoundary,
    maxConcurrentInFlight,
    rows,
    initialParity: { odd: oddCount, even: evenCount },
    attemptedOps,
    attemptedReads: counts.attemptedReads,
    attemptedWrites: counts.attemptedWrites,
    actualReadShare: attemptedOps > 0 ? round2(counts.attemptedReads / attemptedOps) : 0,
    reads: counts.successfulReads,
    successfulReads: counts.successfulReads,
    failedReads: counts.failedReads,
    writes: counts.confirmedReplicatedWrites,
    localCommittedWrites: counts.localCommittedWrites,
    confirmedReplicatedWrites: counts.confirmedReplicatedWrites,
    unconfirmedPropagationWrites: counts.unconfirmedPropagationWrites,
    propagationBreakdown: counts.propagation,
    failedWrites: counts.failedWrites,
    failedTransactions,
    committedTx: localCommittedTx,
    completedConsistentTx,
    txPerSecond: confirmedConsistentTps,
    confirmedConsistentTps,
    localCommitTps,
    readTps: round1(counts.successfulReads / elapsedS),
    writesPerSecond: round1(counts.confirmedReplicatedWrites / elapsedS),
    localWriteTps: round1(counts.localCommittedWrites / elapsedS),
    meanMs: allStats.meanMs,
    p50Ms: allStats.medianMs,
    p95Ms: allStats.p95Ms,
    maxMs: allStats.maxMs,
    readLatency: readStats,
    writeLatency: writeStats,
    writeP95Ms: writeStats.p95Ms,
    lockWaitMs: lockWaitStats,
    blockingCount: counts.blockingCount,
    lockTimeouts: counts.lockTimeouts,
    retries: counts.retries,
    errors: counts.errors,
    errorTotal,
    divergentRows,
    missingRows,
    misplacedRows,
    valueMismatchRows,
  };
}

module.exports = {
  createSeededRng,
  measureIsolationLevelThroughput,
};
