'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  mean,
  standardDeviation,
  formatMeanSd,
  formatRate,
  aggregateCaseRuns,
  aggregateBaselineRuns,
  aggregateBenchmarks,
  selectIsolationLevel,
} = require('../scripts/concurrency/report');
const { summarizeLevel } = require('../scripts/concurrency/summary');

const RC = 'READ COMMITTED';
const RR = 'REPEATABLE READ';
const RU = 'READ UNCOMMITTED';
const SER = 'SERIALIZABLE';

function bench(level, txPerSecond, extra = {}) {
  return {
    level,
    txPerSecond,
    workers: 8,
    durationS: 10,
    rows: 20,
    p95Ms: 10,
    writeP95Ms: 12,
    retries: 0,
    errors: {},
    divergentRows: 0,
    ...extra,
  };
}

test('statistics: mean, sample standard deviation, and formatting', () => {
  assert.equal(mean([]), 0);
  assert.equal(mean([2, 4, 6]), 4);
  assert.equal(standardDeviation([5]), 0);
  assert.equal(standardDeviation([2, 4, 4, 4, 5, 5, 7, 9]).toFixed(4), '2.1381');
  assert.equal(formatMeanSd([]), '—');
  assert.equal(formatMeanSd([3.14159], 2), '3.14');
  assert.equal(formatMeanSd([10, 12], 1), '11.0 ± 1.4');
  assert.equal(formatRate([true, false, true]), '2/3');
});

test('aggregation: repeated Case 2 trials collapse into one row per level × placement × reader copy', () => {
  const reader = (same, dirty) => ({
    node: same ? 'central' : 'odd',
    sameCopyAsWriter: same,
    dirtyRead: dirty,
    nonRepeatableRead: !dirty,
    sawCommittedValue: true,
    blocked: false,
    blockedMs: 0,
  });
  const run = (dirty) => ({
    level: RU,
    placement: 'P3',
    replicationBlockedMs: 0,
    converged: true,
    readers: [reader(true, dirty), reader(false, false)],
  });
  const { header, rows } = aggregateCaseRuns(2, [run(true), run(true), run(false)]);
  assert.equal(header[4], 'Dirty read');
  assert.equal(rows.length, 2, 'one row for the writer copy, one for the other copy');
  const writerCopy = rows.find((r) => r[2] === "writer's copy");
  assert.deepEqual(writerCopy.slice(3, 6), [3, '2/3', '1/3']);
});

test('aggregation: Case 3 ignores baseline runs in the coordinated table and reports them separately', () => {
  const coordinated = {
    level: RC,
    placement: 'P1',
    writers: [
      { servedBy: 'central', writeNode: 'central', lockWaitMs: 0.3 },
      { servedBy: 'odd', writeNode: 'odd', lockWaitMs: 312 },
    ],
    serialized: true,
    lostUpdate: false,
    converged: true,
  };
  const baseline = {
    mode: 'uncoordinated',
    level: RC,
    placement: 'P3',
    sameCopy: true,
    original: 100,
    writers: [{ node: 'odd' }, { node: 'odd' }],
    finalValues: { central: 100, odd: 110 },
    lostUpdate: true,
    aborted: [],
    diverged: null,
  };
  const table = aggregateCaseRuns(3, [coordinated, baseline]);
  assert.equal(table.rows.length, 1);
  assert.deepEqual(table.rows[0].slice(4, 7), ['1/1', '0/1', '1/1']);

  const control = aggregateBaselineRuns([baseline]);
  assert.equal(control.rows[0][4], '1/1');
  assert.equal(control.rows[0][6], 'n/a (one copy)');
  assert.equal(control.rows[0][7], 'odd +10');
});

test('selection rule: the highest-throughput consistent level wins when it is clearly ahead', () => {
  const summaries = aggregateBenchmarks([
    bench(RU, 3000), bench(RU, 3010),
    bench(RC, 2000), bench(RC, 2010),
    bench(RR, 1500), bench(RR, 1510),
    bench(SER, 900), bench(SER, 910),
  ]);
  const runs = [{ level: RU, readers: [{ dirtyRead: true }] }];
  const selection = selectIsolationLevel(runs, summaries);
  assert.equal(selection.verdicts.find((v) => v.level === RU).consistent, false, 'dirty reads disqualify RU');
  assert.equal(selection.best, RC);
  assert.deepEqual(selection.tied, [RC]);
  assert.equal(selection.selected, RC);
});

test('selection rule: statistically tied levels resolve to the one that blocks least, then to throughput', () => {
  const summaries = aggregateBenchmarks([
    bench(RC, 1850), bench(RC, 2050),
    bench(RR, 1900), bench(RR, 2100),
    bench(SER, 1880), bench(SER, 2080),
  ]);
  const reader = (blockedMs) => ({ dirtyRead: false, blockedMs });
  const runs = [
    { level: RC, readers: [reader(0)], replicationBlockedMs: 0 },
    { level: RR, readers: [reader(0)], replicationBlockedMs: 40 },
    { level: SER, readers: [reader(300)], replicationBlockedMs: 1000 },
  ];
  const selection = selectIsolationLevel(runs, summaries);
  assert.equal(selection.best, RR, 'RR has the highest mean throughput');
  assert.deepEqual(selection.tied, [RC, RR, SER]);
  assert.equal(selection.verdicts.find((v) => v.level === SER).blockingMs, 1300);
  assert.equal(selection.selected, RC, 'least blocking among the tied levels');

  // Without blocking data (e.g. a Case 1 benchmark), ties fall back to throughput.
  assert.equal(selectIsolationLevel([], summaries).selected, RR);
});

test('selection rule: lost updates, divergence, or ambiguous benchmark writes make a level inconsistent', () => {
  const summaries = aggregateBenchmarks([
    bench(RC, 2000),
    bench(RR, 1900, { divergentRows: 2 }),
    bench(SER, 1800, { errors: { UNCERTAIN_COMMIT: 1 } }),
  ]);
  const runs = [{ level: RC, lostUpdate: true }];
  const selection = selectIsolationLevel(runs, summaries);
  assert.deepEqual(selection.verdicts.map((v) => v.consistent), [false, false, false]);
  assert.equal(selection.selected, null);

  // The uncoordinated control group never disqualifies a level.
  const control = [{ level: RC, mode: 'uncoordinated', lostUpdate: true, converged: false }];
  assert.equal(selectIsolationLevel(control, aggregateBenchmarks([bench(RC, 2000)])).selected, RC);
});

test('summary: one row per level across all three cases', () => {
  const results = {
    1: { runs: [{ level: RC, consistent: true }] },
    2: {
      runs: [{ level: RC, readers: [{ sameCopyAsWriter: true, dirtyRead: false, nonRepeatableRead: true, blocked: false }] }],
    },
    3: {
      runs: [{ level: RC, lostUpdate: false, serialized: true }],
      baselineRuns: [
        { level: RC, sameCopy: true, lostUpdate: true, aborted: [] },
        { level: RC, sameCopy: false, lostUpdate: true, aborted: [] },
      ],
    },
  };
  assert.deepEqual(summarizeLevel(results, RC), [
    RC, '1/1', '0/1', '1/1', '0/1', '0/1 lost, 1/1 serialized', '1/1 lost, 0/1 aborted', '1/1 lost',
  ]);
  assert.equal(summarizeLevel(results, SER)[1], '—');
});
