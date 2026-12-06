'use strict';

const { performance } = require('node:perf_hooks');
const { getRecordPlacement } = require('../../src/db');
const { createFixture, readCopies, copiesConverged } = require('./fixtures');

const READ_SHARE = 0.7;
const SERVING_NODES = Object.freeze(['central', 'odd', 'even']);
const LOCK_WAIT_BLOCK_THRESHOLD_MS = 100;

const VISIBILITY_MODEL = Object.freeze({
  guarantees:
    'Committed and replicated states are tracked per order via a monotonically ordered commit ledger driven by SignalingReplicator events (committed, replicated, replicationFailed) within the coordinator global lock sequence. Candidate write values are never admitted before commit. Any read matching an aborted/uncommitted write, unknown value, or a value strictly superseded on the target copy before read start is rejected from confirmed-consistent TPS and flagged.',
  limitations:
    'Harness measurements observe committed and replicated events at the Node coordinator boundary without modifying production src/ SQL code. Consequently, a sub-millisecond window can exist between InnoDB COMMIT completion and client receipt of the COMMIT OK / committed signal; observations in that window (and dirty reads under READ UNCOMMITTED) are excluded from confirmed-consistent TPS and classified separately under ambiguousObservations.uncommittedOrPreCommitReads. Concurrent cross-copy reads that begin before Role C finishes propagating a committed update are counted only when propagation is still in-flight (replicaLagReads), not after propagation fails.',
});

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

function recordLedgerEntry(tracker, { mutation, beforeRider, afterRider, sourceNode, committedAtMs, replicationState, replicatedAtMs = null, action = null, recordedViaSignal }) {
  const entry = {
    commitSeq: tracker.ledger.length,
    mutation: mutation || null,
    beforeRider,
    afterRider,
    sourceNode,
    committedAtMs,
    replicatedAtMs,
    replicationState,
    action,
    recordedViaSignal,
  };
  tracker.ledger.push(entry);
  let bucket = tracker.entriesByVal.get(afterRider);
  if (!bucket) {
    bucket = [];
    tracker.entriesByVal.set(afterRider, bucket);
  }
  bucket.push(entry);
  if (mutation && typeof mutation === 'object') {
    tracker.pendingByMutation.set(mutation, entry);
  }
  return entry;
}

function isSupersededBeforeReadStart(tracker, entry, targetCopy, tReadStart) {
  const next = tracker.ledger[entry.commitSeq + 1];
  if (!next) return false;
  if (targetCopy === next.sourceNode) {
    return next.committedAtMs <= tReadStart;
  }
  return (
    next.replicationState === 'applied' &&
    typeof next.replicatedAtMs === 'number' &&
    next.replicatedAtMs <= tReadStart
  );
}

/**
 * Mixed read/write throughput at one isolation level: `workers` loops run for
 * `durationS` seconds over `rows` parity-balanced fixture orders using a reproducible
 * seeded operation stream (70% plain reads / 30% coordinator updates). Tracks
 * confirmed-consistent TPS separately from local-commit TPS so failed, pending,
 * uncommitted, or illegitimately stale observations never inflate confirmed TPS.
 */
async function measureIsolationLevelThroughput(
  ctx,
  level,
  { workers, durationS, rows, seed = 20261206, round = 1, executionOrder = 1 }
) {
  const rand = createSeededRng(seed);
  const fixtures = [];
  const trackerById = new Map();

  for (let i = 0; i < rows; i += 1) {
    const row = await createFixture(ctx.coordinator, `${ctx.runTag}-bench-${ctx.next()}`);
    fixtures.push(row);
    const initialRider = Number(row.deliveryRiderId);
    const tracker = {
      id: row.id,
      ledger: [],
      entriesByVal: new Map(),
      pendingByMutation: new WeakMap(),
      attemptedValues: new Set(),
      failedWriteValues: new Set(),
      usedCandidateValues: new Set([initialRider]),
    };
    recordLedgerEntry(tracker, {
      mutation: null,
      beforeRider: initialRider,
      afterRider: initialRider,
      sourceNode: null,
      committedAtMs: 0,
      replicatedAtMs: 0,
      replicationState: 'applied',
      action: 'initial',
      recordedViaSignal: true,
    });
    trackerById.set(row.id, tracker);
  }

  const oddCount = fixtures.filter((f) => f.id % 2 === 1).length;
  const evenCount = fixtures.length - oddCount;

  const ledgerStats = {
    committedSignals: 0,
    replicatedSignals: 0,
    failedSignals: 0,
    noopCommits: 0,
    fallbackCommits: 0,
  };

  const onCommitted = (mutation) => {
    const tracker = mutation ? trackerById.get(mutation.id) : null;
    if (!tracker || !mutation.after) return;
    const beforeRider = mutation.before ? Number(mutation.before.deliveryRiderId) : null;
    const afterRider = Number(mutation.after.deliveryRiderId);
    if (beforeRider !== null && beforeRider === afterRider) {
      ledgerStats.noopCommits += 1;
    }
    ledgerStats.committedSignals += 1;
    recordLedgerEntry(tracker, {
      mutation,
      beforeRider,
      afterRider,
      sourceNode: mutation.sourceNode || null,
      committedAtMs: performance.now(),
      replicatedAtMs: null,
      replicationState: 'propagating',
      action: null,
      recordedViaSignal: true,
    });
  };

  const onReplicated = (mutation, outcome) => {
    const tracker = mutation ? trackerById.get(mutation.id) : null;
    if (!tracker) return;
    let entry = tracker.pendingByMutation.get(mutation);
    if (!entry && mutation.after) {
      onCommitted(mutation);
      entry = tracker.pendingByMutation.get(mutation);
    }
    if (entry) {
      entry.replicationState = 'applied';
      entry.action = outcome && outcome.action ? outcome.action : 'applied';
      entry.replicatedAtMs = performance.now();
    }
    ledgerStats.replicatedSignals += 1;
  };

  const onReplicationFailed = (mutation) => {
    const tracker = mutation ? trackerById.get(mutation.id) : null;
    if (!tracker) return;
    const entry = tracker.pendingByMutation.get(mutation);
    if (entry) {
      entry.replicationState = 'failed';
      entry.replicatedAtMs = performance.now();
    }
    ledgerStats.failedSignals += 1;
  };

  const hasSignalEmitter = Boolean(
    ctx.signals && typeof ctx.signals.on === 'function' && typeof ctx.signals.off === 'function'
  );
  const canExpectReplicateSignals = Boolean(
    hasSignalEmitter && typeof ctx.signals.replicateMutation === 'function'
  );

  const latencies = { read: [], write: [], lockWait: [] };
  const counts = {
    attemptedReads: 0,
    attemptedWrites: 0,
    dbSuccessfulReads: 0,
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
    ambiguousObservations: {
      uncommittedOrPreCommitReads: 0,
      staleReads: 0,
      replicaLagReads: 0,
      staleBehindFailedReplicationReads: 0,
      failedOrAbortedWriteReads: 0,
      unknownValueReads: 0,
    },
    errors: {},
  };

  const deferredUncommittedReads = [];
  let inFlightActive = 0;
  let maxConcurrentInFlight = 0;
  let inFlightDrainedAtBoundary = 0;
  let startedAt = 0;
  let elapsedS = 0;

  try {
    if (hasSignalEmitter) {
      ctx.signals.on('committed', onCommitted);
      ctx.signals.on('replicated', onReplicated);
      ctx.signals.on('replicationFailed', onReplicationFailed);
    }

    const deadline = performance.now() + durationS * 1000;

    async function workerLoop(workerIndex) {
      // Derive independent worker PRNG stream deterministically from run seed.
      const workerRand = createSeededRng((seed >>> 0) + (workerIndex + 1) * 7919);
      while (performance.now() < deadline) {
        const row = pick(fixtures, workerRand);
        const tracker = trackerById.get(row.id);
        const placement = getRecordPlacement(row.id);
        const isRead = workerRand() < READ_SHARE;
        const opStartedAt = performance.now();
        inFlightActive += 1;
        if (inFlightActive > maxConcurrentInFlight) maxConcurrentInFlight = inFlightActive;

        try {
          if (isRead) {
            counts.attemptedReads += 1;
            const targetCopy = pick(placement.nodes, workerRand);
            const tReadStart = performance.now();
            const got = await ctx.coordinator.readOrder(row.id, { nodeKey: targetCopy, isolationLevel: level });
            const tReadEnd = performance.now();
            const elapsedOp = tReadEnd - opStartedAt;

            if (!got || Number(got.id) !== row.id || got.orderNumber !== row.orderNumber) {
              counts.failedReads += 1;
              counts.errors.INVALID_READ_ROW = (counts.errors.INVALID_READ_ROW || 0) + 1;
              continue;
            }
            counts.dbSuccessfulReads += 1;

            const val = Number(got.deliveryRiderId);
            const matching = tracker.entriesByVal.get(val);
            const committedMatches = matching
              ? matching.filter((e) => e.committedAtMs <= tReadEnd)
              : [];

            if (committedMatches.length === 0) {
              deferredUncommittedReads.push({
                orderId: row.id,
                targetCopy,
                val,
                tReadStart,
                tReadEnd,
                attemptedBeforeReadEnd: tracker.attemptedValues.has(val),
              });
              continue;
            }

            const nonSuperseded = committedMatches.filter(
              (e) => !isSupersededBeforeReadStart(tracker, e, targetCopy, tReadStart)
            );
            if (nonSuperseded.length === 0) {
              counts.ambiguousObservations.staleReads += 1;
              counts.failedReads += 1;
              counts.errors.STALE_READ = (counts.errors.STALE_READ || 0) + 1;
              continue;
            }

            const latestMatch = nonSuperseded[nonSuperseded.length - 1];
            const nextEntry = tracker.ledger[latestMatch.commitSeq + 1];
            if (
              nextEntry &&
              targetCopy !== nextEntry.sourceNode &&
              nextEntry.committedAtMs <= tReadStart
            ) {
              if (nextEntry.replicationState === 'failed' || nextEntry.replicationState === 'failed_or_pending') {
                counts.ambiguousObservations.staleBehindFailedReplicationReads += 1;
                counts.failedReads += 1;
                counts.errors.STALE_AFTER_FAILED_REPLICATION =
                  (counts.errors.STALE_AFTER_FAILED_REPLICATION || 0) + 1;
                continue;
              }
              counts.ambiguousObservations.replicaLagReads += 1;
            }

            counts.successfulReads += 1;
            latencies.read.push(elapsedOp);
          } else {
            counts.attemptedWrites += 1;
            let candidateRider = 1 + Math.floor(workerRand() * 1_000_000);
            while (tracker.usedCandidateValues.has(candidateRider)) {
              candidateRider = 1 + Math.floor(workerRand() * 1_000_000);
            }
            tracker.usedCandidateValues.add(candidateRider);
            tracker.attemptedValues.add(candidateRider);

            const writeStartedAt = performance.now();
            let result;
            try {
              result = await ctx.coordinator.updateOrder(
                row.id,
                { deliveryRiderId: candidateRider },
                { servingNode: pick(SERVING_NODES, workerRand), isolationLevel: level }
              );
            } catch (writeErr) {
              if (!tracker.entriesByVal.has(candidateRider)) {
                tracker.failedWriteValues.add(candidateRider);
              }
              throw writeErr;
            }

            const elapsedOp = performance.now() - opStartedAt;
            const lockWait = result.meta && typeof result.meta.lockWaitMs === 'number' ? result.meta.lockWaitMs : 0;
            latencies.lockWait.push(lockWait);
            if (lockWait >= LOCK_WAIT_BLOCK_THRESHOLD_MS) counts.blockingCount += 1;
            counts.localCommittedWrites += 1;
            counts.retries += Math.max(0, (result.meta ? result.meta.attempts : 1) - 1);
            latencies.write.push(elapsedOp);

            const repStatus = result.replication && result.replication.status;
            const repCode = result.replication && result.replication.code;
            const committedRider =
              result.order && result.order.deliveryRiderId !== undefined
                ? Number(result.order.deliveryRiderId)
                : candidateRider;

            if (!canExpectReplicateSignals || repStatus === 'pending') {
              const latest = tracker.ledger[tracker.ledger.length - 1];
              const alreadyCaptured =
                latest &&
                latest.recordedViaSignal &&
                latest.afterRider === committedRider &&
                latest.committedAtMs >= writeStartedAt;
              if (!alreadyCaptured) {
                ledgerStats.fallbackCommits += 1;
                if (latest && latest.afterRider === committedRider) {
                  ledgerStats.noopCommits += 1;
                }
                const nowMs = performance.now();
                recordLedgerEntry(tracker, {
                  mutation: null,
                  beforeRider: latest ? latest.afterRider : null,
                  afterRider: committedRider,
                  sourceNode: (result.meta && result.meta.writeNode) || null,
                  committedAtMs: nowMs,
                  replicatedAtMs: repStatus === 'applied' ? nowMs : null,
                  replicationState: repStatus === 'applied' ? 'applied' : 'failed_or_pending',
                  action: repStatus || 'pending',
                  recordedViaSignal: false,
                });
              }
            }

            if (repStatus === 'applied') {
              counts.confirmedReplicatedWrites += 1;
              counts.propagation.applied += 1;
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

    startedAt = performance.now();
    await Promise.all(Array.from({ length: workers }, (_, idx) => workerLoop(idx)));
    elapsedS = (performance.now() - startedAt) / 1000;
  } finally {
    if (hasSignalEmitter) {
      ctx.signals.off('committed', onCommitted);
      ctx.signals.off('replicated', onReplicated);
      ctx.signals.off('replicationFailed', onReplicationFailed);
    }
  }

  // Reconcile reads whose observed value had not committed by read completion.
  for (const item of deferredUncommittedReads) {
    const tracker = trackerById.get(item.orderId);
    const matching = tracker ? tracker.entriesByVal.get(item.val) || [] : [];
    const committedLater = matching.some((e) => e.committedAtMs > item.tReadEnd);
    if (committedLater) {
      counts.ambiguousObservations.uncommittedOrPreCommitReads += 1;
    } else if (tracker && (tracker.failedWriteValues.has(item.val) || item.attemptedBeforeReadEnd)) {
      counts.ambiguousObservations.failedOrAbortedWriteReads += 1;
      counts.failedReads += 1;
      counts.errors.UNCOMMITTED_OR_ABORTED_READ =
        (counts.errors.UNCOMMITTED_OR_ABORTED_READ || 0) + 1;
    } else {
      counts.ambiguousObservations.unknownValueReads += 1;
      counts.failedReads += 1;
      counts.errors.INVALID_READ_VALUE = (counts.errors.INVALID_READ_VALUE || 0) + 1;
    }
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
      const tracker = trackerById.get(row.id);
      const expectedCommittedEntry = tracker.ledger[tracker.ledger.length - 1];
      const appliedEntries = tracker.ledger.filter((e) => e.replicationState === 'applied');
      const expectedReplicatedEntry = appliedEntries[appliedEntries.length - 1];
      const centralRider = Number(copies.central.deliveryRiderId);
      const fragmentRider = Number(copies[placement.fragmentNode].deliveryRiderId);

      if (counts.unconfirmedPropagationWrites === 0) {
        if (
          centralRider !== expectedCommittedEntry.afterRider ||
          fragmentRider !== expectedCommittedEntry.afterRider ||
          expectedCommittedEntry.commitSeq !== expectedReplicatedEntry.commitSeq
        ) {
          valueMismatchRows += 1;
        }
      } else if (
        centralRider !== expectedCommittedEntry.afterRider &&
        centralRider !== expectedReplicatedEntry.afterRider
      ) {
        valueMismatchRows += 1;
      }
    }
  }

  const attemptedOps = counts.attemptedReads + counts.attemptedWrites;
  const excludedReadsTotal =
    counts.ambiguousObservations.uncommittedOrPreCommitReads +
    counts.ambiguousObservations.staleReads +
    counts.ambiguousObservations.staleBehindFailedReplicationReads +
    counts.ambiguousObservations.failedOrAbortedWriteReads +
    counts.ambiguousObservations.unknownValueReads;
  const completedConsistentTx = counts.successfulReads + counts.confirmedReplicatedWrites;
  const localCommittedTx = counts.successfulReads + counts.localCommittedWrites;
  const failedTransactions = counts.failedReads + counts.failedWrites;
  const safeElapsedS = Math.max(elapsedS, 0.001);
  const confirmedConsistentTps = round1(completedConsistentTx / safeElapsedS);
  const localCommitTps = round1(localCommittedTx / safeElapsedS);

  const allLatencies = [...latencies.read, ...latencies.write];
  const allStats = summarizeSeries(allLatencies);
  const readStats = summarizeSeries(latencies.read);
  const writeStats = summarizeSeries(latencies.write);
  const lockWaitStats = summarizeSeries(latencies.lockWait);
  const errorTotal = Object.values(counts.errors).reduce((a, b) => a + b, 0);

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
    visibilityModel: VISIBILITY_MODEL,
    ledgerStats,
    attemptedOps,
    attemptedReads: counts.attemptedReads,
    attemptedWrites: counts.attemptedWrites,
    actualReadShare: attemptedOps > 0 ? round2(counts.attemptedReads / attemptedOps) : 0,
    reads: counts.successfulReads,
    dbSuccessfulReads: counts.dbSuccessfulReads,
    acceptedConfirmedReads: counts.successfulReads,
    successfulReads: counts.successfulReads,
    excludedReadsTotal,
    failedReads: counts.failedReads,
    ambiguousObservations: counts.ambiguousObservations,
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
    readTps: round1(counts.successfulReads / safeElapsedS),
    writesPerSecond: round1(counts.confirmedReplicatedWrites / safeElapsedS),
    localWriteTps: round1(counts.localCommittedWrites / safeElapsedS),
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
  VISIBILITY_MODEL,
  createSeededRng,
  measureIsolationLevelThroughput,
};
