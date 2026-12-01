'use strict';

const { performance } = require('node:perf_hooks');
const { getRecordPlacement } = require('../../src/db');
const { createFixture, readCopies, copiesConverged } = require('./fixtures');

const READ_SHARE = 0.7;
const SERVING_NODES = Object.freeze(['central', 'odd', 'even']);

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[index] * 100) / 100;
}

/**
 * Mixed read/write throughput at one isolation level: `workers` loops run for
 * `durationS` seconds over a fixed set of fixture orders. 70% of operations are
 * plain reads on a random copy; 30% are coordinator updates served by a random
 * node. Afterwards every fixture's copies are compared for convergence.
 */
async function measureIsolationLevelThroughput(ctx, level, { workers, durationS, rows }) {
  const fixtures = [];
  for (let i = 0; i < rows; i += 1) {
    fixtures.push(await createFixture(ctx.coordinator, `${ctx.runTag}-bench-${ctx.next()}`));
  }

  const latencies = { read: [], write: [] };
  const counts = { reads: 0, writes: 0, retries: 0, errors: {} };
  const deadline = performance.now() + durationS * 1000;

  async function workerLoop() {
    while (performance.now() < deadline) {
      const row = pick(fixtures);
      const placement = getRecordPlacement(row.id);
      const isRead = Math.random() < READ_SHARE;
      const startedAt = performance.now();
      try {
        if (isRead) {
          await ctx.coordinator.readOrder(row.id, { nodeKey: pick(placement.nodes), isolationLevel: level });
          counts.reads += 1;
          latencies.read.push(performance.now() - startedAt);
        } else {
          const result = await ctx.coordinator.updateOrder(
            row.id,
            { deliveryRiderId: 1 + Math.floor(Math.random() * 1_000_000) },
            { servingNode: pick(SERVING_NODES), isolationLevel: level }
          );
          counts.writes += 1;
          counts.retries += result.meta.attempts - 1;
          latencies.write.push(performance.now() - startedAt);
          if (result.replication.status !== 'applied') {
            const key = `REPLICATION_${result.replication.status.toUpperCase()}`;
            counts.errors[key] = (counts.errors[key] || 0) + 1;
          }
        }
      } catch (err) {
        const code = (err && (err.code || err.outcome)) || 'UNKNOWN';
        counts.errors[code] = (counts.errors[code] || 0) + 1;
      }
    }
  }

  const startedAt = performance.now();
  await Promise.all(Array.from({ length: workers }, workerLoop));
  const elapsedS = (performance.now() - startedAt) / 1000;

  let divergent = 0;
  for (const row of fixtures) {
    if (!copiesConverged(await readCopies(ctx.poolManager, getRecordPlacement(row.id)))) {
      divergent += 1;
    }
  }

  const all = [...latencies.read, ...latencies.write].sort((a, b) => a - b);
  const committed = counts.reads + counts.writes;
  const errorTotal = Object.values(counts.errors).reduce((a, b) => a + b, 0);
  return {
    level,
    workers,
    durationS,
    rows,
    committedTx: committed,
    txPerSecond: Math.round((committed / elapsedS) * 10) / 10,
    reads: counts.reads,
    writes: counts.writes,
    writesPerSecond: Math.round((counts.writes / elapsedS) * 10) / 10,
    p50Ms: percentile(all, 50),
    p95Ms: percentile(all, 95),
    writeP95Ms: percentile(latencies.write.sort((a, b) => a - b), 95),
    retries: counts.retries,
    errors: counts.errors,
    errorTotal,
    divergentRows: divergent,
  };
}

module.exports = {
  measureIsolationLevelThroughput,
};
