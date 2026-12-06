'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  mean,
  standardDeviation,
  formatMeanSd,
  formatRate,
  aggregateCaseRuns,
  isValidCase2Run,
  aggregateBaselineRuns,
  aggregateBenchmarks,
  selectIsolationLevel,
  buildCase3TestRecords,
  writeCaseReport,
  TEST_RECORD_HEADER,
} = require('../scripts/concurrency/report');
const {
  PLACEMENTS,
  expectedCase3,
  checkCopies,
  sameOrderRow,
  measureTxOverlap,
  runReadsDuringWriteCase,
} = require('../scripts/concurrency/cases');
const { removeFixtures } = require('../scripts/concurrency/fixtures');
const {
  summarizeLevel,
  buildSummary,
  assessRecoveryReadiness,
  assessCrossNodeCoverage,
} = require('../scripts/concurrency/summary');
const { runHarness, parseHarnessOptions, summarizeRecoveryStatus, rotateLevelsForRound } = require('../scripts/concurrency/run');
const { createTelemetryPoolManager } = require('../scripts/concurrency/telemetry');
const { createSignalingReplicator } = require('../scripts/concurrency/replicator');
const { createSeededRng, measureIsolationLevelThroughput } = require('../scripts/concurrency/bench');
const {
  parseOptions: parseCase1HttpOptions,
  validateHealthIdentities,
  measureOverlap,
} = require('../scripts/concurrency/case1-http');
const {
  parseOptions: parseCase2HttpOptions,
  validateHealthIdentities: validateCase2HealthIdentities,
  measureOverlap: measureCase2Overlap,
} = require('../scripts/concurrency/case2-http');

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

test('summary: one row per level across all three cases and rejects legacy unvalidated Case 1 entries', () => {
  const results = {
    1: {
      runs: [
        { level: RC, overlapped: true, consistent: true, converged: true, placedCorrectly: true, valid: true },
        { level: RU, consistent: true },
      ],
    },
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
  assert.equal(summarizeLevel(results, RU)[1], '0/1', 'legacy Case 1 run without overlap/placement checks must not count as valid');
  assert.equal(summarizeLevel(results, SER)[1], '—');
});

test('Case 3 final-copies check: equal but wrong, or missing, rows are not success', () => {
  const update = expectedCase3(['update', 'update'], { deliveryRiderId: 100 }, [1100, 2100]);
  const row = (v) => ({ deliveryRiderId: v });
  assert.equal(checkCopies({ central: row(2100), odd: row(2100) }, update), true);
  assert.equal(checkCopies({ central: row(1100), odd: row(1100) }, update), false, 'equal but wrong');
  assert.equal(checkCopies({ central: null, odd: null }, update), false, 'both missing');
  assert.equal(checkCopies({ central: row(2100), odd: null }, update), false, 'one missing');

  const deleteFirst = expectedCase3(['delete', 'update'], { deliveryRiderId: 100 }, [1100, 2100]);
  assert.deepEqual(deleteFirst.outcomes, ['committed', 'rejected']);
  assert.equal(checkCopies({ central: null, even: null }, deleteFirst), true);
  assert.equal(checkCopies({ central: null, even: row(100) }, deleteFirst), false, 'deleted row survives on a copy');
});

test('Case 3 test records follow the prescribed format and explain failures', () => {
  const environment = { gitCommit: 'abc1234', replication: 'Role C replication module' };
  const base = {
    level: RC,
    placement: 'P5',
    placementLabel: 'delete on fragment, then update on central',
    trial: 2,
    orderId: 20002,
    initial: { deliveryRiderId: 100, copies: { central: 100, even: 100 } },
    commitOrder: ['W1', 'W2'],
    expected: { text: 'the delete commits; the update is rejected with NOT_FOUND; the row is gone from both copies' },
    writers: [
      { op: 'delete', servedBy: 'even', writeNode: 'even', outcome: 'committed', replication: 'applied', replicatedTo: 'central', value: null, sawBefore: 100, lockWaitMs: 0.4 },
      { op: 'update', servedBy: 'central', writeNode: null, outcome: 'rejected', code: 'NOT_FOUND', value: 2100, sawBefore: null, lockWaitMs: null },
    ],
  };
  const passed = { ...base, finalCopies: { central: null, even: null }, serialized: true, lostUpdate: false, converged: true, outcomesAsExpected: true, replicationApplied: true, pass: true };
  const failed = { ...passed, trial: 3, finalCopies: { central: null, even: 100 }, lostUpdate: true, converged: false, pass: false };
  const [ok, bad] = buildCase3TestRecords([passed, failed, { mode: 'uncoordinated' }], environment);

  assert.equal(TEST_RECORD_HEADER.length, 10);
  assert.equal(ok.length, 10);
  assert.equal(ok[0], 'C3-RC-P5-T2');
  assert.match(ok[3], /initial deliveryRiderId central=100, even=100/);
  assert.match(ok[7], /delete committed on even, saw 100, replicated to central; update rejected \(NOT_FOUND\)/);
  assert.equal(ok[8], 'Pass');
  assert.equal(bad[8], 'Fail');
  assert.match(bad[9], /lost update, final copies wrong/);
  assert.match(bad[7], /final central=absent, even=100/);
});

test('removeFixtures scopes cleanup to the current runTag without touching other members fixtures', async () => {
  const queries = [];
  const fakePoolManager = {
    async execute(nodeKey, sql, params) {
      queries.push({ nodeKey, sql, params });
      return [{ affectedRows: 1 }];
    },
  };

  const count = await removeFixtures(fakePoolManager, 'run42');
  assert.equal(count, 3);
  assert.deepEqual(
    queries.map((q) => q.nodeKey),
    ['central', 'odd', 'even']
  );
  for (const q of queries) {
    assert.deepEqual(q.params, ['MCO2-TEST-run42-%']);
  }

  queries.length = 0;
  await removeFixtures(fakePoolManager);
  for (const q of queries) {
    assert.deepEqual(q.params, ['MCO2-TEST-%']);
  }
});

test('case1-http: validates distinct app endpoints, /health nodeId identities, timeout bounds, and overlap', () => {
  assert.throws(
    () => parseCase1HttpOptions(['--central-url', 'http://127.0.0.1:3001', '--odd-url', 'http://127.0.0.1:3001']),
    /three distinct/
  );
  assert.throws(() => parseCase1HttpOptions(['--timeout-ms', '100']), /500\.\.60000/);

  const urls = {
    central: 'http://127.0.0.1:3001',
    odd: 'http://127.0.0.1:3002',
    even: 'http://127.0.0.1:3003',
  };
  assert.throws(
    () =>
      validateHealthIdentities(urls, {
        central: { status: 200, body: { status: 'healthy', application: { nodeId: 'central' } } },
        odd: { status: 200, body: { status: 'healthy', application: { nodeId: 'central' } } },
        even: { status: 200, body: { status: 'healthy', application: { nodeId: 'even' } } },
      }),
    /reported application\.nodeId=central, expected odd/
  );

  const okHealth = validateHealthIdentities(urls, {
    central: { status: 200, body: { status: 'healthy', application: { nodeId: 'central' } } },
    odd: { status: 200, body: { status: 'healthy', application: { nodeId: 'odd' } } },
    even: { status: 200, body: { status: 'healthy', application: { nodeId: 'even' } } },
  });
  assert.equal(okHealth.odd.nodeId, 'odd');

  assert.equal(
    measureOverlap([
      { startRelMs: 10, endRelMs: 25 },
      { startRelMs: 12, endRelMs: 20 },
    ]).overlapped,
    true
  );
  assert.equal(
    measureOverlap([
      { startRelMs: 10, endRelMs: 15 },
      { startRelMs: 15, endRelMs: 20 },
    ]).overlapped,
    false
  );
});

test('Case 1 SQL validation: overlap windows, 5-column checks, and excluding non-overlapping or failed trials', () => {
  const { isValidCase1Run } = require('../scripts/concurrency/report');
  const rowA = { id: 101, orderNumber: 'MCO2-TEST-1', userId: 1, deliveryDate: '2026-12-01', deliveryRiderId: 100 };
  assert.equal(sameOrderRow(rowA, { ...rowA }), true);
  assert.equal(sameOrderRow(rowA, { ...rowA, orderNumber: 'OTHER' }), false);

  const overlapped = measureTxOverlap([
    { startRelMs: 1.0, endRelMs: 5.5 },
    { startRelMs: 1.4, endRelMs: 5.2 },
  ]);
  assert.equal(overlapped.overlapped, true);
  assert.equal(overlapped.overlapWindowMs, 3.8);

  const disjoint = measureTxOverlap([
    { startRelMs: 1.0, endRelMs: 2.0 },
    { startRelMs: 2.0, endRelMs: 3.0 },
  ]);
  assert.equal(disjoint.overlapped, false);
  assert.equal(measureTxOverlap([{ startRelMs: 1.0, endRelMs: null }, { startRelMs: 1.1, endRelMs: 2.0 }]).overlapped, false);

  const validRun = {
    level: RC,
    placement: 'P1',
    placementLabel: 'central + fragment readers',
    overlapped: true,
    consistent: true,
    converged: true,
    placedCorrectly: true,
    valid: true,
    readers: [{ readMs: 0.5 }, { readMs: 0.7 }],
  };
  const nonOverlapping = { ...validRun, overlapped: false, valid: false };
  const wrongPlacement = { ...validRun, placedCorrectly: false, valid: false };
  const errored = { ...validRun, consistent: false, valid: false, readers: [] };

  const legacy = { level: RC, placement: 'P1', placementLabel: 'central + fragment readers', consistent: true, converged: true };

  const table = aggregateCaseRuns(1, [validRun, nonOverlapping, wrongPlacement, errored, legacy]);
  assert.equal(table.rows.length, 1);
  assert.deepEqual(table.rows[0].slice(3, 8), [5, '1/5', '3/5', '4/5', '3/5']);
  assert.equal(isValidCase1Run(validRun), true);
  assert.equal(isValidCase1Run(nonOverlapping), false);
  assert.equal(isValidCase1Run(legacy), false);
  assert.equal(summarizeLevel({ 1: { runs: [validRun, nonOverlapping, wrongPlacement, errored, legacy] } }, RC)[1], '1/5');
});

test('Case 1 harness reliability: cleans acquired reader on sibling failure, rejects commit failure, and preserves failures', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { CASE_RUNNERS, PLACEMENTS, LEVELS } = require('../scripts/concurrency/cases');
  const { writeCaseReport } = require('../scripts/concurrency/report');

  // 1. Reader acquisition failure still rolls back and releases every already-opened reader connection.
  let released1 = 0;
  let rolledBack1 = 0;
  let acquireCount = 0;
  const ctxAcquireFail = {
    poolManager: {
      async acquireConnection() {
        acquireCount += 1;
        if (acquireCount === 1) {
          return {
            async query(sql) { return sql.includes('@@') ? [[{ level: 'READ-COMMITTED', dbName: 'central', connectionId: 11 }]] : [[]]; },
            async beginTransaction() {},
            async commit() { throw new Error('must rollback instead of commit on acquire failure'); },
            async rollback() { rolledBack1 += 1; },
            release() { released1 += 1; },
            destroy() {},
          };
        }
        throw Object.assign(new Error('peer down'), { code: 'ECONNREFUSED' });
      },
      async execute() { return [[]]; },
    },
    coordinator: {
      async createOrder() {
        return {
          order: { id: 1, orderNumber: 'MCO2-TEST-1', userId: 1, deliveryDate: '2026-12-01', deliveryRiderId: 100 },
          replication: { status: 'applied' },
        };
      },
    },
    runTag: 't1',
    next: () => 1,
  };
  const rAcquire = await CASE_RUNNERS[1](ctxAcquireFail, LEVELS.RC, PLACEMENTS[1][0]);
  assert.equal(rAcquire.valid, false);
  assert.equal(rAcquire.error, 'ECONNREFUSED');
  assert.equal(rolledBack1, 1);
  assert.equal(released1, 1);

  // 2. Commit failure marks affected trial invalid and exposes commitError without suppressing it.
  let destroyedOnCommitErr = 0;
  const ctxCommitFail = {
    poolManager: {
      async acquireConnection(k) {
        return {
          async query(sql) { return sql.includes('@@') ? [[{ level: 'READ-COMMITTED', dbName: k, connectionId: 21 }]] : [[]]; },
          async beginTransaction() {},
          async execute() { return [[{ id: 1, orderNumber: 'MCO2-TEST-2', userId: 1, deliveryDate: '2026-12-01', deliveryRiderId: 100 }]]; },
          async commit() { throw Object.assign(new Error('commit lost'), { code: 'UNCERTAIN_COMMIT' }); },
          release() {},
          destroy() { destroyedOnCommitErr += 1; },
        };
      },
      async execute(k, sql) {
        if (sql.includes('orderNumber')) return [[{ id: 1, orderNumber: 'MCO2-TEST-2', userId: 1, deliveryDate: '2026-12-01', deliveryRiderId: 100 }]];
        return [[]];
      },
    },
    coordinator: {
      async createOrder() {
        return {
          order: { id: 1, orderNumber: 'MCO2-TEST-2', userId: 1, deliveryDate: '2026-12-01', deliveryRiderId: 100 },
          replication: { status: 'applied' },
        };
      },
    },
    runTag: 't2',
    next: () => 2,
  };
  const rCommit = await CASE_RUNNERS[1](ctxCommitFail, LEVELS.RC, PLACEMENTS[1][0]);
  assert.equal(rCommit.valid, false);
  assert.equal(rCommit.consistent, false);
  assert.equal(rCommit.error, 'UNCERTAIN_COMMIT');
  assert.ok(destroyedOnCommitErr >= 1);
  assert.equal(rCommit.readers.some((r) => r.committed === false && r.commitError === 'UNCERTAIN_COMMIT'), true);

  // 3. Fixture creation & post-read verification failures return failed trial objects instead of throwing.
  const rFixtureFail = await CASE_RUNNERS[1]({
    poolManager: ctxCommitFail.poolManager,
    coordinator: { async createOrder() { throw Object.assign(new Error('alloc down'), { code: 'DB_UNAVAILABLE' }); } },
    runTag: 't3',
    next: () => 3,
  }, LEVELS.RC, PLACEMENTS[1][0]);
  assert.equal(rFixtureFail.valid, false);
  assert.equal(rFixtureFail.error, 'DB_UNAVAILABLE');

  const rVerifyFail = await CASE_RUNNERS[1]({
    poolManager: {
      acquireConnection: async (k) => ({
        async query(sql) { return sql.includes('@@') ? [[{ level: 'READ-COMMITTED', dbName: k, connectionId: 31 }]] : [[]]; },
        async beginTransaction() {},
        async execute() { return [[{ id: 1, orderNumber: 'MCO2-TEST-4', userId: 1, deliveryDate: '2026-12-01', deliveryRiderId: 100 }]]; },
        async commit() {},
        release() {},
        destroy() {},
      }),
      async execute() { throw Object.assign(new Error('verify failed'), { code: 'VERIFY_ERR' }); },
    },
    coordinator: {
      async createOrder() {
        return {
          order: { id: 1, orderNumber: 'MCO2-TEST-4', userId: 1, deliveryDate: '2026-12-01', deliveryRiderId: 100 },
          replication: { status: 'applied' },
        };
      },
    },
    runTag: 't4',
    next: () => 4,
  }, LEVELS.RC, PLACEMENTS[1][0]);
  assert.equal(rVerifyFail.valid, false);
  assert.equal(rVerifyFail.error, 'VERIFY_ERR');

  // 4. Retesting preserves prior failed trials inside preservedFailures without losing earlier failure evidence.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-case1-preserve-'));
  try {
    const env = { generatedAt: '2026-12-05T00:00:00Z', gitCommit: 'abc1234', mysqlVersions: ['central 8.0.46'], replication: 'Role C replication module', lockTimeoutS: 5 };
    writeCaseReport({
      caseNumber: 1,
      target: 'cloud',
      environment: env,
      runs: [rCommit],
      repeat: 1,
      outDir: tmpDir,
    });
    const cleanRun = {
      case: 1,
      level: LEVELS.RC,
      placement: 'P1',
      placementLabel: 'central + fragment readers',
      overlapped: true,
      consistent: true,
      converged: true,
      placedCorrectly: true,
      valid: true,
      readers: [{ readMs: 0.4 }, { readMs: 0.5 }],
    };
    const retest = writeCaseReport({
      caseNumber: 1,
      target: 'cloud',
      environment: { ...env, gitCommit: 'def5678' },
      runs: [cleanRun],
      repeat: 1,
      outDir: tmpDir,
    });
    const saved = JSON.parse(fs.readFileSync(retest.jsonPath, 'utf8'));
    assert.equal(saved.runs.length, 1);
    assert.equal(saved.runs[0].valid, true);
    assert.equal(saved.preservedFailures.length, 1);
    assert.equal(saved.preservedFailures[0].failedRuns[0].error, 'UNCERTAIN_COMMIT');
    assert.match(fs.readFileSync(retest.markdownPath, 'utf8'), /Preserved prior failures:.*1 failed trial/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Case 2 and Case 3 reporting safely handle failed runner records without readers or writers', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  const case2FailedMissingReaders = {
    case: 2,
    level: RC,
    placement: 'P1',
    placementLabel: 'same-copy vs other-copy readers',
    trial: 1,
    valid: false,
    error: 'CASE2_READER_FAIL',
  };
  const case2Agg = aggregateCaseRuns(2, [case2FailedMissingReaders, { ...case2FailedMissingReaders, readers: [] }]);
  assert.deepEqual(case2Agg.rows, []);

  const case3Failed = {
    case: 3,
    level: RR,
    placement: 'P1',
    placementLabel: 'central vs odd writers',
    trial: 1,
    writers: [],
    serialized: false,
    lostUpdate: false,
    converged: false,
    pass: false,
    error: 'CASE3_WRITER_FAIL',
  };
  const case3FailedMissingWriters = {
    case: 3,
    level: SER,
    placement: 'P2',
    placementLabel: 'central vs even writers',
    trial: 1,
    error: 'CASE3_PRE_WRITER_FAIL',
  };
  const case3Agg = aggregateCaseRuns(3, [case3Failed, case3FailedMissingWriters]);
  assert.equal(case3Agg.rows.length, 2);
  assert.match(case3Agg.rows[0][2], /CASE3_WRITER_FAIL/);
  assert.match(case3Agg.rows[1][2], /CASE3_PRE_WRITER_FAIL/);

  const baselineAgg = aggregateBaselineRuns([
    {
      case: 3,
      mode: 'uncoordinated',
      level: RC,
      placement: 'P1',
      trial: 1,
      sameCopy: true,
      lostUpdate: false,
      error: 'BASELINE_FAIL',
    },
  ]);
  assert.equal(baselineAgg.rows.length, 1);
  assert.match(baselineAgg.rows[0][2], /BASELINE_FAIL/);

  const env = {
    generatedAt: '2026-06-01T00:00:00.000Z',
    gitCommit: '45dff73',
    servingNodeId: 'central',
    mysqlVersions: ['central 8.0'],
    lockTimeoutS: 5,
    replication: 'sync',
    recovery: 'idle',
  };
  assert.deepEqual(buildCase3TestRecords([case3Failed, case3FailedMissingWriters], env), []);

  const summaryRow = summarizeLevel(
    {
      2: { runs: [case2FailedMissingReaders] },
      3: {
        runs: [case3Failed, case3FailedMissingWriters],
        baselineRuns: [{ case: 3, mode: 'uncoordinated', level: RC, sameCopy: true, lostUpdate: false }],
      },
    },
    RC
  );
  assert.equal(summaryRow[0], RC);
  assert.equal(summaryRow[6], '0/1 lost, 0/1 aborted');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mco2-c23-fail-'));
  try {
    const c2Report = writeCaseReport({
      caseNumber: 2,
      target: 'local',
      environment: env,
      runs: [case2FailedMissingReaders],
      repeat: 1,
      outDir: tmpDir,
    });
    assert.ok(fs.existsSync(c2Report.markdownPath));

    const c3Report = writeCaseReport({
      caseNumber: 3,
      target: 'local',
      environment: env,
      runs: [case3Failed, case3FailedMissingWriters],
      baselineRuns: [{ case: 3, mode: 'uncoordinated', level: RC, placement: 'P1', trial: 1, sameCopy: true }],
      repeat: 1,
      outDir: tmpDir,
    });
    assert.ok(fs.existsSync(c3Report.markdownPath));
    assert.ok(fs.existsSync(c3Report.recordsPath));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runHarness preserves Case 2/3 failure fields and runs cleanup even if report generation fails', async () => {
  const localConfig = {
    env: 'test',
    nodeId: 'central',
    pool: { connectionLimit: 10 },
    transactions: { lockTimeoutS: 5 },
    replication: { mode: 'sync' },
    recovery: { retryIntervalMs: 1000 },
    databases: {
      central: { host: '127.0.0.1', port: 3311, database: 'roadrunner_central' },
      odd: { host: '127.0.0.1', port: 3312, database: 'roadrunner_shard_odd' },
      even: { host: '127.0.0.1', port: 3313, database: 'roadrunner_shard_even' },
    },
  };

  async function invokeWithInjections({ caseNumber, runnerError, reportError }) {
    let reportInput = null;
    let fixturesCleaned = false;
    let recoveryStopped = false;
    let poolClosed = false;

    const runnerErr = runnerError ? Object.assign(new Error(runnerError), { code: runnerError }) : null;
    const thrownReportErr = reportError ? new Error(reportError) : null;

    await assert.rejects(
      () =>
        runHarness(
          {
            caseNumber,
            levels: [RC],
            target: 'local',
            allowRemote: false,
            bench: false,
            durationS: 1,
            workers: 1,
            hotRows: 1,
            repeat: 1,
            baseline: false,
          },
          {
            loadConfig: () => localConfig,
            createPoolManager: () => ({
              execute: async () => [[{ version: '8.0.36' }]],
              close: async () => {
                poolClosed = true;
              },
            }),
            createReplicationManager: () => ({}),
            createRecoveryManager: () => ({
              getStatus: async () => ({ logs: [] }),
              stop: () => {
                recoveryStopped = true;
              },
            }),
            runners: {
              [caseNumber]: async (_ctx, level, placement) => {
                if (runnerErr) throw runnerErr;
                return {
                  case: caseNumber,
                  level,
                  placement: placement.id,
                  placementLabel: placement.label,
                  writers: [
                    { op: 'update', servedBy: 'central', writeNode: 'odd', value: 1, lockWaitMs: 0, outcome: 'committed' },
                    { op: 'update', servedBy: 'even', writeNode: 'odd', value: 2, lockWaitMs: 5, outcome: 'committed' },
                  ],
                  serialized: true,
                  lostUpdate: false,
                  converged: true,
                  pass: true,
                };
              },
            },
            writeCaseReport: (payload) => {
              reportInput = payload;
              if (thrownReportErr) throw thrownReportErr;
              return { markdownPath: 'ignored.md' };
            },
            removeFixtures: async () => {
              fixturesCleaned = true;
              return 3;
            },
          }
        ),
      (err) => err === (runnerErr || thrownReportErr)
    );

    return { reportInput, fixturesCleaned, recoveryStopped, poolClosed };
  }

  const case2Outcome = await invokeWithInjections({
    caseNumber: 2,
    runnerError: 'CASE2_ABORTED',
    reportError: 'REPORT_WRITE_FAILED',
  });
  assert.equal(case2Outcome.fixturesCleaned, true);
  assert.equal(case2Outcome.recoveryStopped, true);
  assert.equal(case2Outcome.poolClosed, true);
  assert.ok(Array.isArray(case2Outcome.reportInput.runs[0].readers));
  assert.equal(case2Outcome.reportInput.runs[0].readers.length, 0);
  assert.equal(case2Outcome.reportInput.runs[0].error, 'CASE2_ABORTED');

  const case3FailureOutcome = await invokeWithInjections({
    caseNumber: 3,
    runnerError: 'CASE3_ABORTED',
    reportError: null,
  });
  assert.equal(case3FailureOutcome.fixturesCleaned, true);
  assert.equal(case3FailureOutcome.recoveryStopped, true);
  assert.equal(case3FailureOutcome.poolClosed, true);
  assert.deepEqual(case3FailureOutcome.reportInput.runs[0].writers, []);
  assert.equal(case3FailureOutcome.reportInput.runs[0].pass, false);

  const reportOnlyFailure = await invokeWithInjections({
    caseNumber: 3,
    runnerError: null,
    reportError: 'REPORT_DISK_FULL',
  });
  assert.equal(reportOnlyFailure.fixturesCleaned, true);
  assert.equal(reportOnlyFailure.recoveryStopped, true);
  assert.equal(reportOnlyFailure.poolClosed, true);
});

test('runHarness rejects cleanup, unsettled recovery, and pool-close failures without writing passing reports', async () => {
  const localConfig = {
    env: 'test',
    nodeId: 'central',
    pool: { connectionLimit: 10 },
    transactions: { lockTimeoutS: 5 },
    replication: { mode: 'sync' },
    recovery: { retryIntervalMs: 1000 },
    databases: {
      central: { host: '127.0.0.1', port: 3311, database: 'roadrunner_central' },
      odd: { host: '127.0.0.1', port: 3312, database: 'roadrunner_shard_odd' },
      even: { host: '127.0.0.1', port: 3313, database: 'roadrunner_shard_even' },
    },
  };

  async function runWithShutdownInjections({ removeError, unsettledCount = 0, getStatusError, stopError, closeError }) {
    let reportCalled = false;
    let recoveryStopped = false;
    let poolClosed = false;

    let rejected = null;
    try {
      await runHarness(
        {
          caseNumber: 2,
          levels: [RC],
          target: 'local',
          allowRemote: false,
          bench: false,
          durationS: 1,
          workers: 1,
          hotRows: 1,
          repeat: 1,
          baseline: false,
        },
        {
          loadConfig: () => localConfig,
          createPoolManager: () => ({
            execute: async () => [[{ version: '8.0.46' }]],
            close: async () => {
              poolClosed = true;
              if (closeError) throw closeError;
            },
          }),
          createReplicationManager: () => ({}),
          createRecoveryManager: () => ({
            getStatus: async () => {
              if (getStatusError) throw getStatusError;
              return {
                logs: unsettledCount > 0 ? [{ logNode: 'central', counts: [{ status: 'pending', count: unsettledCount }] }] : [],
              };
            },
            stop: () => {
              recoveryStopped = true;
              if (stopError) throw stopError;
            },
          }),
          runners: {
            2: async (_ctx, level, placement) => ({
              case: 2,
              level,
              placement: placement.id,
              placementLabel: placement.label,
              readers: [{ sameCopyAsWriter: true }],
              converged: true,
            }),
          },
          writeCaseReport: () => {
            reportCalled = true;
            return { markdownPath: 'should-not-write.md' };
          },
          removeFixtures: async () => {
            if (removeError) throw removeError;
            return 3;
          },
        }
      );
    } catch (err) {
      rejected = err;
    }

    return { rejected, reportCalled, recoveryStopped, poolClosed };
  }

  const cleanupFailure = await runWithShutdownInjections({ removeError: new Error('FIXTURE_CLEANUP_FAILED') });
  assert.match(cleanupFailure.rejected?.message || '', /FIXTURE_CLEANUP_FAILED/);
  assert.equal(cleanupFailure.reportCalled, false);
  assert.equal(cleanupFailure.recoveryStopped, true);
  assert.equal(cleanupFailure.poolClosed, true);

  const unsettledFailure = await runWithShutdownInjections({ unsettledCount: 2 });
  assert.match(unsettledFailure.rejected?.message || '', /2 unsettled entries/);
  assert.equal(unsettledFailure.reportCalled, false);
  assert.equal(unsettledFailure.recoveryStopped, true);
  assert.equal(unsettledFailure.poolClosed, true);

  const statusCheckFailure = await runWithShutdownInjections({
    getStatusError: new Error('RECOVERY_STATUS_UNAVAILABLE'),
  });
  assert.match(statusCheckFailure.rejected?.message || '', /RECOVERY_STATUS_UNAVAILABLE/);
  assert.equal(statusCheckFailure.reportCalled, false);
  assert.equal(statusCheckFailure.recoveryStopped, true);
  assert.equal(statusCheckFailure.poolClosed, true);

  const shutdownFailure = await runWithShutdownInjections({
    stopError: new Error('RECOVERY_STOP_FAILED'),
    closeError: new Error('POOL_CLOSE_FAILED'),
  });
  assert.match(shutdownFailure.rejected?.message || '', /RECOVERY_STOP_FAILED/);
  assert.equal(shutdownFailure.reportCalled, false);
  assert.equal(shutdownFailure.recoveryStopped, true);
  assert.equal(shutdownFailure.poolClosed, true);
});

test('runHarness rejects unresolved recovery conflicts and unreachable logs while allowing safely superseded entries', async () => {
  const localConfig = {
    env: 'test',
    nodeId: 'central',
    pool: { connectionLimit: 10 },
    transactions: { lockTimeoutS: 5 },
    replication: { mode: 'sync' },
    recovery: { retryIntervalMs: 1000 },
    databases: {
      central: { host: '127.0.0.1', port: 3311, database: 'roadrunner_central' },
      odd: { host: '127.0.0.1', port: 3312, database: 'roadrunner_shard_odd' },
      even: { host: '127.0.0.1', port: 3313, database: 'roadrunner_shard_even' },
    },
  };

  async function runWithRecoveryState({ logs, catchUpResult, catchUpError }) {
    let reportCalled = false;
    let recoveryStopped = false;
    let poolClosed = false;
    let rejected = null;

    const recoveryMock = {
      getStatus: async () => ({ logs }),
      stop: () => {
        recoveryStopped = true;
      },
    };
    if (catchUpResult !== undefined || catchUpError) {
      recoveryMock.catchUpStatus = async () => {
        if (catchUpError) throw catchUpError;
        return catchUpResult;
      };
    }

    try {
      await runHarness(
        {
          caseNumber: 2,
          levels: [RC],
          target: 'local',
          allowRemote: false,
          bench: false,
          durationS: 1,
          workers: 1,
          hotRows: 1,
          repeat: 1,
          baseline: false,
        },
        {
          loadConfig: () => localConfig,
          createPoolManager: () => ({
            execute: async () => [[{ version: '8.0.46' }]],
            close: async () => {
              poolClosed = true;
            },
          }),
          createReplicationManager: () => ({}),
          createRecoveryManager: () => recoveryMock,
          runners: {
            2: async (_ctx, level, placement) => ({
              case: 2,
              level,
              placement: placement.id,
              placementLabel: placement.label,
              readers: [{ sameCopyAsWriter: true }],
              converged: true,
            }),
          },
          writeCaseReport: () => {
            reportCalled = true;
            return { markdownPath: 'ignored.md' };
          },
          removeFixtures: async () => 3,
        }
      );
    } catch (err) {
      rejected = err;
    }

    return { rejected, reportCalled, recoveryStopped, poolClosed };
  }

  // Without catchUpStatus semantics available, skipped_stale and partially_applied must fail closed.
  const skippedStale = await runWithRecoveryState({
    logs: [{ logNode: 'central', reachable: true, counts: [{ status: 'skipped_stale', count: 1 }] }],
  });
  assert.match(skippedStale.rejected?.message || '', /unresolved recovery conflict/);
  assert.equal(skippedStale.reportCalled, false);
  assert.equal(skippedStale.recoveryStopped, true);
  assert.equal(skippedStale.poolClosed, true);

  const partiallyApplied = await runWithRecoveryState({
    logs: [{ logNode: 'central', reachable: true, counts: [{ status: 'partially_applied', count: 1 }] }],
  });
  assert.match(partiallyApplied.rejected?.message || '', /unresolved recovery conflict/);
  assert.equal(partiallyApplied.reportCalled, false);
  assert.equal(partiallyApplied.recoveryStopped, true);
  assert.equal(partiallyApplied.poolClosed, true);

  const unreachableLog = await runWithRecoveryState({
    logs: [{ logNode: 'odd', reachable: false, counts: [] }],
  });
  assert.match(unreachableLog.rejected?.message || '', /unreachable RecoveryLog on odd/);
  assert.equal(unreachableLog.reportCalled, false);
  assert.equal(unreachableLog.recoveryStopped, true);
  assert.equal(unreachableLog.poolClosed, true);

  // With catchUpStatus semantics: unresolved conflict rejects, whereas safely superseded (unverified: []) passes.
  const unresolvedWithSemantics = await runWithRecoveryState({
    logs: [{ logNode: 'central', reachable: true, counts: [{ status: 'partially_applied', count: 1 }] }],
    catchUpResult: { catchingUp: [], unverified: ['central', 'odd'] },
  });
  assert.match(unresolvedWithSemantics.rejected?.message || '', /2 unresolved recovery conflict.*central, odd/);
  assert.equal(unresolvedWithSemantics.reportCalled, false);

  const catchUpThrows = await runWithRecoveryState({
    logs: [{ logNode: 'central', reachable: true, counts: [] }],
    catchUpError: new Error('CATCHUP_PROBE_FAILED'),
  });
  assert.match(catchUpThrows.rejected?.message || '', /CATCHUP_PROBE_FAILED/);
  assert.equal(catchUpThrows.reportCalled, false);

  const safelySuperseded = await runWithRecoveryState({
    logs: [{ logNode: 'central', reachable: true, counts: [{ status: 'partially_applied', count: 1 }] }],
    catchUpResult: { catchingUp: [], unverified: [] },
  });
  assert.equal(safelySuperseded.rejected, null);
  assert.equal(safelySuperseded.reportCalled, true);
  assert.equal(safelySuperseded.recoveryStopped, true);
  assert.equal(safelySuperseded.poolClosed, true);

  // Direct helper unit checks across combined failure states.
  const combined = summarizeRecoveryStatus(
    {
      logs: [
        { logNode: 'central', reachable: true, counts: [{ status: 'pending', count: 2 }, { status: 'skipped_stale', count: 1 }] },
        { logNode: 'odd', reachable: false, counts: [] },
      ],
    },
    { catchingUp: ['central'], unverified: ['odd'] }
  );
  assert.equal(combined.hasFailure, true);
  assert.equal(combined.pendingOrFailed, 2);
  assert.deepEqual(combined.unreachableLogs, ['odd']);
  assert.deepEqual(combined.catchingUpNodes, ['central']);
  assert.deepEqual(combined.unverifiedNodes, ['odd']);
});

test('Case 2 placements cover both update and delete across all three schedules', () => {
  assert.deepEqual(
    PLACEMENTS[2].map((p) => [p.id, p.op]),
    [
      ['P1', 'update'],
      ['P2', 'update'],
      ['P3', 'update'],
      ['P1-DEL', 'delete'],
      ['P2-DEL', 'delete'],
      ['P3-DEL', 'delete'],
    ]
  );
});

test('telemetry wrapper preserves primary writer transaction when replication runs later', async () => {
  const conn = {
    async query() {
      return [[{ connectionId: 42, dbName: 'roadrunner_central', sessionBaseline: 'REPEATABLE-READ' }]];
    },
    async execute() {
      return [{ affectedRows: 1 }];
    },
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    destroy() {},
  };
  let callIndex = 0;
  const wrapped = createTelemetryPoolManager({
    async acquireConnection() {
      callIndex += 1;
      return {
        ...conn,
        async query(sql) {
          if (sql.startsWith('SELECT CONNECTION_ID')) {
            return [[{ connectionId: 100 + callIndex, dbName: callIndex === 1 ? 'roadrunner_central' : 'roadrunner_shard_odd', sessionBaseline: 'REPEATABLE-READ' }]];
          }
          return [[]];
        },
      };
    },
  });

  const c1 = await wrapped.acquireConnection('central');
  await c1.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
  await c1.beginTransaction();
  await c1.execute('UPDATE Orders SET deliveryRiderId = ? WHERE id = ?', [200, 999]);
  await c1.commit();

  const c2 = await wrapped.acquireConnection('odd');
  await c2.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  await c2.beginTransaction();
  await c2.execute('UPDATE Orders SET deliveryRiderId = ? WHERE id = ?', [200, 999]);
  await c2.commit();

  const primary = wrapped.telemetry.getWriterTx(999, 'central');
  assert.equal(primary.nodeKey, 'central');
  assert.equal(primary.connectionId, 101);
  assert.equal(primary.requestedIsolation, 'READ COMMITTED');
  assert.equal(primary.isolationSqlExecuted, true);
  assert.equal(wrapped.telemetry.getOrderTxs(999).length, 2);
});

test('replicator waitFor enforces bounded timeout and cancel stops listener cleanly', async () => {
  const inner = {
    async replicateUpdate() { return { status: 'applied' }; },
    async replicateDelete() { return { status: 'applied' }; },
  };
  const sig = createSignalingReplicator(inner);
  const canceled = sig.waitFor('replicated', 123, { timeoutMs: 5000 });
  canceled.cancel();

  const timedOut = sig.waitFor('replicated', 123, { timeoutMs: 25 });
  await assert.rejects(() => timedOut, (err) => err.code === 'SIGNAL_WAIT_TIMEOUT');
});

test('Case 2 runner rejects missing writer telemetry, failed replication, and verifies delete convergence', async () => {
  const baseOrder = {
    id: 20001,
    orderNumber: 'MCO2-TEST-c2-del',
    userId: 1,
    deliveryDate: '2026-12-01',
    deliveryRiderId: 100,
  };
  let oddRow = { ...baseOrder };
  let centralRow = { ...baseOrder };

  function makeMockConn(nodeKey) {
    return {
      async query(sql) {
        if (sql.includes('@@transaction_isolation')) {
          return [[{ level: 'READ-COMMITTED', dbName: `roadrunner_${nodeKey}`, connectionId: nodeKey === 'central' ? 11 : 22 }]];
        }
        return [[]];
      },
      async execute(_sql, [id]) {
        assert.equal(id, baseOrder.id);
        const r = nodeKey === 'central' ? centralRow : oddRow;
        return [r ? [r] : []];
      },
      async beginTransaction() {},
      async commit() {},
      async rollback() {},
      release() {},
      destroy() {},
    };
  }

  const rawPoolManager = {
    async acquireConnection(nodeKey) {
      return makeMockConn(nodeKey);
    },
    async execute(nodeKey, sql, params) {
      if (sql.startsWith('SELECT id FROM Orders')) return [[]];
      const id = params[0];
      assert.equal(id, baseOrder.id);
      const r = nodeKey === 'central' ? centralRow : oddRow;
      return [r ? [r] : []];
    },
  };
  const poolManager = createTelemetryPoolManager(rawPoolManager);
  const sig = createSignalingReplicator({
    async replicateMutation() {
      oddRow = null;
      return { status: 'applied', targetNode: 'odd' };
    },
  });

  const ctx = {
    poolManager,
    telemetry: poolManager.telemetry,
    signals: sig,
    runTag: 't',
    next: () => 1,
    coordinator: {
      async createOrder() {
        return { order: { ...baseOrder }, replication: { status: 'applied' } };
      },
      async deleteOrder(id, opts) {
        const wConn = await poolManager.acquireConnection('central');
        await wConn.query(`SET TRANSACTION ISOLATION LEVEL ${opts.isolationLevel}`);
        await wConn.beginTransaction();
        await wConn.execute('DELETE FROM Orders WHERE id = ?', [id]);
        centralRow = null;
        if (opts.hooks?.afterWrite) await opts.hooks.afterWrite();
        await wConn.commit();
        const replication = await sig.replicateMutation({
          id,
          op: 'delete',
          sourceNode: 'central',
          after: null,
        });
        return {
          deleted: { ...baseOrder },
          meta: { writeNode: 'central', lockWaitMs: 0, txMs: 5, attempts: 1 },
          replication,
        };
      },
    },
  };

  const deleteRun = await runReadsDuringWriteCase(ctx, RC, PLACEMENTS[2].find((p) => p.id === 'P1-DEL'));
  assert.equal(deleteRun.op, 'delete');
  assert.equal(deleteRun.valid, true);
  assert.equal(deleteRun.converged, true);
  assert.equal(deleteRun.placedCorrectly, true);
  assert.equal(deleteRun.overlapped, true);
  assert.equal(deleteRun.readers[0].read1State, 'present');
  assert.equal(deleteRun.readers[0].read2State, 'absent');
  assert.equal(deleteRun.readers[0].nonRepeatableRead, true);
  assert.equal(deleteRun.readers[0].dirtyRead, false);
  assert.equal(deleteRun.readers[0].sawCommittedValue, true);

  // Absent -> absent within the same reader tx (e.g. SERIALIZABLE unblocked after commit) is repeatable.
  oddRow = null;
  centralRow = { ...baseOrder };
  const absentRepeatableRun = await runReadsDuringWriteCase(ctx, RC, PLACEMENTS[2].find((p) => p.id === 'P1-DEL'));
  assert.equal(absentRepeatableRun.readers[0].read1State, 'absent');
  assert.equal(absentRepeatableRun.readers[0].read2State, 'absent');
  assert.equal(absentRepeatableRun.readers[0].nonRepeatableRead, false);

  // Failed replication must mark the run invalid and failed.
  oddRow = { ...baseOrder };
  centralRow = { ...baseOrder };
  const sigFail = createSignalingReplicator({
    async replicateMutation() {
      return { status: 'failed', targetNode: 'odd' };
    },
  });
  ctx.signals = sigFail;
  ctx.coordinator.deleteOrder = async (id, opts) => {
    const wConn = await poolManager.acquireConnection('central');
    await wConn.query(`SET TRANSACTION ISOLATION LEVEL ${opts.isolationLevel}`);
    await wConn.beginTransaction();
    await wConn.execute('DELETE FROM Orders WHERE id = ?', [id]);
    centralRow = null;
    if (opts.hooks?.afterWrite) await opts.hooks.afterWrite();
    await wConn.commit();
    const replication = await sigFail.replicateMutation({
      id,
      op: 'delete',
      sourceNode: 'central',
      after: null,
    });
    return {
      deleted: { ...baseOrder },
      meta: { writeNode: 'central', lockWaitMs: 0, txMs: 5, attempts: 1 },
      replication,
    };
  };
  const failedReplRun = await runReadsDuringWriteCase(ctx, RC, PLACEMENTS[2].find((p) => p.id === 'P1-DEL'));
  assert.equal(failedReplRun.valid, false);
  assert.equal(failedReplRun.converged, false);
  assert.match(failedReplRun.error || '', /CASE2_REPLICATION_FAILED/);
  assert.equal(isValidCase2Run(failedReplRun), false);
});

test('benchmark excludes unconfirmed/failed propagation from confirmedConsistentTps and disqualifies inconsistency', async () => {
  let seq = 0;
  const fixture = {
    id: 20003,
    orderNumber: 'MCO2-TEST-bench-1',
    userId: 1,
    deliveryDate: '2026-12-01',
    deliveryRiderId: 100,
  };
  let writeCount = 0;
  const ctx = {
    runTag: 'btest',
    next: () => ++seq,
    signals: { on() {}, off() {}, removeListener() {} },
    poolManager: {
      async execute() {
        return [[{ ...fixture }]];
      },
    },
    coordinator: {
      async createOrder() {
        return { order: { ...fixture }, replication: { status: 'applied' } };
      },
      async readOrder() {
        return { ...fixture };
      },
      async updateOrder(_id, patch) {
        writeCount += 1;
        // Simulate unconfirmed pending propagation on every write!
        return {
          order: { ...fixture, ...patch },
          meta: { lockWaitMs: 0, txMs: 1, attempts: 1 },
          replication: { status: 'pending' },
        };
      },
    },
  };

  const b = await measureIsolationLevelThroughput(ctx, RC, {
    workers: 1,
    durationS: 0.05,
    rows: 1,
    seed: 42,
    round: 1,
    executionOrder: 2,
  });
  assert.equal(b.seed, 42);
  assert.equal(b.executionOrder, 2);
  assert.equal(b.confirmedReplicatedWrites, 0);
  if (writeCount > 0) {
    assert.equal(b.unconfirmedPropagationWrites, b.localCommittedWrites);
    assert.ok(b.localCommitTps >= b.confirmedConsistentTps);
    const [agg] = aggregateBenchmarks([b]);
    const sel = selectIsolationLevel([], [agg]);
    assert.equal(sel.verdicts[0].consistent, false);
    assert.match(sel.verdicts[0].reasons.join('; '), /lacked confirmed replication/);
  }

  // Deterministic RNG & level rotation check.
  const r1 = createSeededRng(12345)();
  const r2 = createSeededRng(12345)();
  assert.equal(r1, r2);
  assert.deepEqual(rotateLevelsForRound([RU, RC, RR, SER], 1), [RU, RC, RR, SER]);
  assert.deepEqual(rotateLevelsForRound([RU, RC, RR, SER], 2), [RC, RR, SER, RU]);
  assert.deepEqual(rotateLevelsForRound([RU, RC, RR, SER], 3), [RR, SER, RU, RC]);
});

test('Case 2 HTTP helper validates options, app identities, and overlap intervals', () => {
  assert.throws(
    () => parseCase2HttpOptions(['--target', 'cloud', '--odd-url', 'http://127.0.0.1:3001']),
    /three distinct application endpoints/
  );
  const parsed = parseCase2HttpOptions(['--target', 'cloud', '--repeat', '3']);
  assert.equal(parsed.target, 'cloud');
  assert.equal(parsed.repeat, 3);

  assert.throws(
    () =>
      validateCase2HealthIdentities(
        { central: 'http://127.0.0.1:3001', odd: 'http://127.0.0.1:3002', even: 'http://127.0.0.1:3003' },
        {
          central: { status: 200, body: { status: 'healthy', application: { nodeId: 'central' } } },
          odd: { status: 200, body: { status: 'healthy', application: { nodeId: 'central' } } },
          even: { status: 200, body: { status: 'healthy', application: { nodeId: 'even' } } },
        }
      ),
    /reported application\.nodeId=central, expected odd/
  );

  const ov = measureCase2Overlap([
    { startRelMs: 10, endRelMs: 50 },
    { startRelMs: 25, endRelMs: 45 },
  ]);
  assert.equal(ov.overlapped, true);
  assert.equal(ov.overlapWindowMs, 20);
});

test('createSignalingReplicator exposes EventEmitter subscription methods and emits replicationFailed on divergedColumns', async () => {
  const sig = createSignalingReplicator({
    async replicateMutation(m) {
      if (m.after && m.after.deliveryRiderId === 777) {
        return { status: 'applied', action: 'already-applied', columns: [], divergedColumns: [] };
      }
      if (m.after && m.after.deliveryRiderId === 888) {
        return { targetNode: 'odd', action: 'already-applied', columns: [], divergedColumns: ['deliveryRiderId'] };
      }
      throw Object.assign(new Error('peer down'), { code: 'PEER_DOWN' });
    },
  });

  const eventsSeen = [];
  const onCommit = (m) => eventsSeen.push(['committed', m.id, m.after?.deliveryRiderId]);
  const onRepl = (m, o) => eventsSeen.push(['replicated', m.id, o.action]);
  const onFail = (m, err) => eventsSeen.push(['failed', m.id, err.code]);

  sig.on('committed', onCommit);
  sig.on('replicated', onRepl);
  sig.on('replicationFailed', onFail);
  assert.equal(sig.listenerCount('committed'), 1);

  await sig.replicateMutation({ id: 1, op: 'update', sourceNode: 'central', after: { id: 1, deliveryRiderId: 777 } });
  await sig.replicateMutation({ id: 2, op: 'update', sourceNode: 'central', after: { id: 2, deliveryRiderId: 888 } });
  await assert.rejects(
    () => sig.replicateMutation({ id: 3, op: 'update', sourceNode: 'central', after: { id: 3, deliveryRiderId: 999 } }),
    /peer down/
  );

  assert.deepEqual(eventsSeen, [
    ['committed', 1, 777],
    ['replicated', 1, 'already-applied'],
    ['committed', 2, 888],
    ['failed', 2, 'REPLICATION_DIVERGED'],
    ['committed', 3, 999],
    ['failed', 3, 'PEER_DOWN'],
  ]);

  sig.off('committed', onCommit);
  sig.off('replicated', onRepl);
  sig.off('replicationFailed', onFail);
  assert.equal(sig.listenerCount('committed'), 0);
  assert.equal(sig.listenerCount('replicated'), 0);
  assert.equal(sig.listenerCount('replicationFailed'), 0);
});

test('benchmark rejects uncommitted, failed-write, and superseded-stale reads, cleans up listeners, and checks commit order', async () => {
  const fixture = {
    id: 20005,
    orderNumber: 'MCO2-TEST-strict-1',
    userId: 1,
    deliveryDate: '2026-12-01',
    deliveryRiderId: 100,
  };
  let centralRow = { ...fixture };
  let oddRow = { ...fixture };
  let step = 0;

  const sig = createSignalingReplicator({
    async replicateMutation(m) {
      oddRow = { ...m.after };
      return { status: 'applied', targetNode: 'odd', action: m.before.deliveryRiderId === m.after.deliveryRiderId ? 'already-applied' : 'updated', divergedColumns: [] };
    },
  });

  // Scenario 1: Worker 0 writes and fails BEFORE commit while a read observes that uncommitted candidate value -> MUST fail consistency!
  let leakedCandidate = null;
  let seq1 = 0;
  const ctxLeak = {
    runTag: 'leak',
    next: () => ++seq1,
    signals: sig,
    poolManager: {
      async execute(nodeKey, sql) {
        if (sql.startsWith('SELECT id FROM Orders')) return [[]];
        return [[nodeKey === 'central' ? { ...centralRow } : { ...oddRow }]];
      },
    },
    coordinator: {
      async createOrder() {
        return { order: { ...fixture }, replication: { status: 'applied' } };
      },
      async readOrder() {
        step += 1;
        if (leakedCandidate !== null && step >= 2) {
          return { ...fixture, deliveryRiderId: leakedCandidate };
        }
        return { ...centralRow };
      },
      async updateOrder(_id, patch) {
        leakedCandidate = patch.deliveryRiderId;
        await new Promise((r) => setTimeout(r, 15));
        throw Object.assign(new Error('LOCK_TIMEOUT'), { code: 'LOCK_TIMEOUT' });
      },
    },
  };

  const leakBench = await measureIsolationLevelThroughput(ctxLeak, RU, {
    workers: 2,
    durationS: 0.08,
    rows: 1,
    seed: 101,
  });
  assert.equal(sig.listenerCount('committed'), 0, 'committed listener must be removed after run');
  assert.equal(sig.listenerCount('replicated'), 0, 'replicated listener must be removed after run');
  assert.equal(sig.listenerCount('replicationFailed'), 0, 'replicationFailed listener must be removed after run');
  if (leakBench.ambiguousObservations.failedOrAbortedWriteReads > 0) {
    assert.ok(leakBench.errors.UNCOMMITTED_OR_ABORTED_READ >= 1);
    const [aggLeak] = aggregateBenchmarks([leakBench]);
    const selLeak = selectIsolationLevel([], [aggLeak]);
    assert.equal(selLeak.verdicts[0].consistent, false);
  }

  // Scenario 2: Strictly superseded stale read AND wrong final commit order must both fail cleanly!
  centralRow = { ...fixture };
  oddRow = { ...fixture };
  let staleReturned = false;
  let forceWrongFinalRow = true;
  let seq2 = 0;
  let committedOnce = false;
  const ctxStale = {
    runTag: 'stale',
    next: () => ++seq2,
    signals: sig,
    poolManager: {
      async execute(nodeKey, sql) {
        if (sql.startsWith('SELECT id FROM Orders')) return [[]];
        if (forceWrongFinalRow) {
          // Pretend DB lost the last committed mutation (rolled back silently to initial 100)!
          return [[{ ...fixture, deliveryRiderId: 100 }]];
        }
        return [[nodeKey === 'central' ? { ...centralRow } : { ...oddRow }]];
      },
    },
    coordinator: {
      async createOrder() {
        return { order: { ...fixture }, replication: { status: 'applied' } };
      },
      async readOrder(_id, opts) {
        if (committedOnce && !staleReturned && opts.nodeKey === 'central') {
          staleReturned = true;
          // Return initial 100 even though central already committed & replicated a newer value before read started!
          return { ...fixture, deliveryRiderId: 100 };
        }
        return { ...centralRow };
      },
      async updateOrder(id, patch) {
        const before = { ...centralRow };
        const after = { ...centralRow, deliveryRiderId: patch.deliveryRiderId };
        centralRow = after;
        committedOnce = true;
        const outcome = await sig.replicateMutation({
          op: 'update',
          id,
          before,
          after,
          sourceNode: 'central',
        });
        return {
          order: { ...after },
          meta: { writeNode: 'central', lockWaitMs: 0, txMs: 1, attempts: 1 },
          replication: { status: 'applied', ...outcome },
        };
      },
    },
  };

  const staleBench = await measureIsolationLevelThroughput(ctxStale, RC, {
    workers: 2,
    durationS: 0.08,
    rows: 1,
    seed: 202,
  });
  assert.equal(sig.listenerCount('committed'), 0);
  if (staleReturned) {
    assert.ok(staleBench.ambiguousObservations.staleReads >= 1, 'superseded read must be rejected as stale');
    assert.ok(staleBench.errors.STALE_READ >= 1);
  }
  if (staleBench.localCommittedWrites > 0) {
    assert.equal(staleBench.valueMismatchRows, 1, 'final copy holding initial 100 after committed writes must fail commit-order validation');
  }
});

test('runHarness --bench-only preserves validated SQL runs, prior benchmarks, and separates harnessCommit from deployedAppCommit', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mco2-bench-only-'));
  try {
    const priorPath = path.join(tmpDir, 'case2_cloud.json');
    const priorPayload = {
      caseNumber: 2,
      target: 'cloud',
      repeat: 1,
      environment: { gitCommit: 'b1ad49b', harnessCommit: '24afb8c', deployedAppCommit: 'b1ad49b' },
      runs: [
        {
          case: 2,
          level: RC,
          placement: 'P1',
          valid: true,
          converged: true,
          readers: [{ sameCopyAsWriter: false, dirtyRead: false, nonRepeatableRead: true, sawCommittedValue: true, blocked: false, blockedMs: 0 }],
          replicationBlockedMs: 0,
        },
      ],
      benchmarks: [bench(RC, 700)],
      benchmarkSummaries: [{ level: RC, txPerSecondMean: 700, txPerSecondSd: 0 }],
    };
    fs.writeFileSync(priorPath, JSON.stringify(priorPayload, null, 2));

    const opts = parseHarnessOptions([
      '--case', '2',
      '--level', 'RC',
      '--target', 'cloud',
      '--allow-remote',
      '--bench',
      '--bench-only',
      '--preserve-case-runs', priorPath,
      '--harness-commit', '892db11',
      '--app-commit', 'b1ad49b',
      '--duration', '1',
      '--workers', '1',
      '--hot-rows', '1',
      '--repeat', '1',
    ]);
    assert.equal(opts.benchOnly, true);
    assert.equal(opts.harnessCommit, '892db11');
    assert.equal(opts.appCommit, 'b1ad49b');

    let runnerInvoked = false;
    let written = null;
    await runHarness(opts, {
      loadConfig: () => ({
        env: 'development',
        nodeId: 'central',
        pool: { connectionLimit: 10 },
        transactions: { lockTimeoutS: 5 },
        replication: { mode: 'sync' },
        recovery: { retryIntervalMs: 1000 },
        databases: {
          central: { host: '10.0.0.1', port: 3306, database: 'c' },
          odd: { host: '10.0.0.2', port: 3306, database: 'o' },
          even: { host: '10.0.0.3', port: 3306, database: 'e' },
        },
      }),
      createPoolManager: () => ({
        async execute(nodeKey, sql) {
          if (sql.includes('VERSION')) return [[{ version: '8.0.46' }]];
          if (sql.startsWith('SELECT id FROM Orders')) return [[]];
          return [[{ id: 20001, orderNumber: 'MCO2-TEST-1', userId: 1, deliveryDate: '2026-12-01', deliveryRiderId: 100 }]];
        },
        async close() {},
      }),
      createReplicationManager: () => ({ status: 'active', async replicateMutation() { return { targetNode: 'odd', action: 'updated', divergedColumns: [] }; } }),
      createRecoveryManager: () => ({ status: 'active', async getStatus() { return { logs: [] }; }, stop() {} }),
      runners: {
        2: async () => {
          runnerInvoked = true;
          throw new Error('Should not run SQL matrix when --bench-only is set');
        },
      },
      measureThroughput: async (_ctx, level, benchOpts) => ({
        ...bench(level, 715),
        seed: benchOpts.seed,
        round: benchOpts.round,
        executionOrder: benchOpts.executionOrder,
      }),
      removeFixtures: async () => 1,
      writeCaseReport: (payload) => {
        written = writeCaseReport({ ...payload, outDir: tmpDir });
        return written;
      },
    });

    assert.equal(runnerInvoked, false, '--bench-only must skip SQL Case runners');
    const saved = JSON.parse(fs.readFileSync(written.jsonPath, 'utf8'));
    assert.equal(saved.runs.length, 1, 'preserved existing SQL runs');
    assert.equal(saved.preservedBenchmarks.length, 1, 'preserved prior benchmark run');
    assert.equal(saved.environment.harnessCommit, '892db11');
    assert.equal(saved.environment.deployedAppCommit, 'b1ad49b');
    const md = fs.readFileSync(written.markdownPath, 'utf8');
    assert.match(md, /harness commit `892db11` against deployed app commit `b1ad49b`/);
    assert.doesNotMatch(md, /statistically tied/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function makeCompleteCrossNodeMatrix(overrides = {}) {
  const levels = [RU, RC, RR, SER];
  const case1Runs = levels.flatMap((level) =>
    Array.from({ length: 3 }, (_, i) => ({
      case: 1,
      level,
      trial: i + 1,
      crossNode: true,
      overlapped: true,
      consistent: true,
      converged: true,
      placedCorrectly: true,
      valid: true,
    }))
  );
  const case2Runs = levels.flatMap((level) =>
    Array.from({ length: 3 }, (_, i) => ({
      case: 2,
      level,
      trial: i + 1,
      crossNode: true,
      readers: [
        {
          sameCopyAsWriter: true,
          dirtyRead: level === RU,
          nonRepeatableRead: level === RC,
          blocked: level === SER,
          blockedMs: level === SER ? 300 : 0,
        },
      ],
      replicationBlockedMs: level === SER ? 500 : 0,
      converged: true,
      placedCorrectly: true,
      valid: true,
    }))
  );
  const case3Runs = levels.flatMap((level) =>
    Array.from({ length: 3 }, (_, i) => ({
      case: 3,
      level,
      trial: i + 1,
      crossNode: true,
      serialized: true,
      lostUpdate: false,
      placedCorrectly: true,
      pass: true,
    }))
  );
  const benchmarkSummaries = [
    {
      level: RU,
      txPerSecondMean: 710,
      txPerSecondSd: 20,
      tx: [710],
      confirmedTps: [710],
      localCommitTps: [710],
      dbSuccessfulReads: 76808,
      acceptedConfirmedReads: 74381,
      successfulReads: 74381,
      ambiguousObservations: { uncommittedOrPreCommitReads: 2427, staleReads: 0, replicaLagReads: 532 },
      errors: {},
      divergentRows: 0,
    },
    {
      level: RC,
      txPerSecondMean: 728,
      txPerSecondSd: 20,
      tx: [728],
      confirmedTps: [728],
      localCommitTps: [728],
      dbSuccessfulReads: 76837,
      acceptedConfirmedReads: 76789,
      successfulReads: 76789,
      ambiguousObservations: { uncommittedOrPreCommitReads: 48, staleReads: 0, replicaLagReads: 1925 },
      errors: {},
      divergentRows: 0,
    },
    {
      level: RR,
      txPerSecondMean: 727,
      txPerSecondSd: 20,
      tx: [727],
      confirmedTps: [727],
      localCommitTps: [727],
      dbSuccessfulReads: 76547,
      acceptedConfirmedReads: 76498,
      successfulReads: 76498,
      ambiguousObservations: { uncommittedOrPreCommitReads: 49, staleReads: 0, replicaLagReads: 1891 },
      errors: {},
      divergentRows: 0,
    },
    {
      level: SER,
      txPerSecondMean: 719,
      txPerSecondSd: 20,
      tx: [719],
      confirmedTps: [719],
      localCommitTps: [719],
      dbSuccessfulReads: 76620,
      acceptedConfirmedReads: 75504,
      successfulReads: 75504,
      ambiguousObservations: { uncommittedOrPreCommitReads: 1116, staleReads: 0, replicaLagReads: 200 },
      errors: {},
      divergentRows: 0,
    },
  ];
  return {
    case1Runs: overrides.case1Runs || case1Runs,
    case2Runs: overrides.case2Runs || case2Runs,
    case3Runs: overrides.case3Runs || case3Runs,
    benchmarkSummaries: overrides.benchmarkSummaries || benchmarkSummaries,
  };
}

function writePassingCloudRecoveryFiles(recoveryDir, { runCount12 = 3, runCount34 = 3 } = {}) {
  const fs = require('node:fs');
  const path = require('node:path');
  fs.mkdirSync(recoveryDir, { recursive: true });
  for (let i = 1; i <= runCount12; i += 1) {
    fs.writeFileSync(
      path.join(recoveryDir, `fr1_fr2_cloud_run${i}.txt`),
      [
        `# Recovery test FR-1 / FR-2 — Run ${i} (CCS Cloud)`,
        '# Result: PASS (10/10 checks)',
        '- [PASS] missed writes logged and replayed (0 pending; remaining:0; failed=0)',
      ].join('\n')
    );
  }
  for (let i = 1; i <= runCount34; i += 1) {
    const frag = i % 2 === 1 ? 'odd' : 'even';
    fs.writeFileSync(
      path.join(recoveryDir, `fr3_fr4_cloud_run${i}.txt`),
      [
        `# Recovery test FR-3 / FR-4 — Run ${i} (CCS Cloud)`,
        `# Run ID: FR34-CLOUD-RUN${i} | Deployed app commit: b1ad49b | Fragment: ${frag}`,
        '# Result: PASS',
        `{"targetNode":"${frag}","status":"completed","applied":1,"failed":0,"remaining":0}`,
      ].join('\n')
    );
  }
}

test('summary buildSummary combines Cases 1-3 correctness gates and checks recovery readiness', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mco2-summary-gate-'));
  try {
    const matrix = makeCompleteCrossNodeMatrix();
    // Inject a Case 1 failure on RR (even though Case 2 passed and RR benchmark throughput is bumped higher!)
    matrix.case1Runs = matrix.case1Runs.filter((r) => r.level !== RR);
    matrix.case1Runs.push({
      case: 1,
      level: RR,
      trial: 1,
      crossNode: true,
      overlapped: true,
      consistent: false,
      converged: true,
      placedCorrectly: true,
      valid: false,
    });
    matrix.benchmarkSummaries = matrix.benchmarkSummaries.map((b) =>
      b.level === RR ? { ...b, txPerSecondMean: 790, tx: [790], confirmedTps: [790] } : b
    );

    fs.writeFileSync(path.join(tmpDir, 'case1_cloud.json'), JSON.stringify({ runs: matrix.case1Runs }));
    fs.writeFileSync(
      path.join(tmpDir, 'case2_cloud.json'),
      JSON.stringify({ runs: matrix.case2Runs, benchmarkSummaries: matrix.benchmarkSummaries })
    );
    fs.writeFileSync(path.join(tmpDir, 'case3_cloud.json'), JSON.stringify({ runs: matrix.case3Runs }));

    const outPath = buildSummary('cloud', {
      outDir: tmpDir,
      recoveryDir: path.join(tmpDir, 'empty-rec'),
      cloudIssue23Dir: path.join(tmpDir, 'empty-i23'),
    });
    const md = fs.readFileSync(outPath, 'utf8');
    // RR had higher throughput (790 > 728), yet MUST be disqualified by Case 1 gate -> RU dirty-read fails too!
    assert.match(md, /REPEATABLE READ.*no \(.*invalid case trial/);
    // Distinguishes accepted confirmed benchmark reads from DB-successful reads after exclusions
    assert.match(md, /74381 \/ 76808 \(2427\)/);
    assert.match(md, /76789 \/ 76837 \(48\)/);
    // Coverage gate catches RR's invalid cross-node run and missing reps; recovery gate is BLOCKED
    assert.match(md, /Coverage gate \(Cases 1–3\):\*\* FAIL/);
    assert.match(md, /Recovery gate \(cloud\):\*\* BLOCKED/);
    assert.match(md, /Readiness verdict \(cloud\):\*\* BLOCKED/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('negative readiness gates reject incomplete cross-node coverage, filename stubs, failed/pending/local recovery logs', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mco2-neg-gates-'));
  try {
    // 1. Missing cross-node repetitions (Case 1 / SERIALIZABLE only 2/3; Case 3 same-node only)
    const matrix = makeCompleteCrossNodeMatrix();
    matrix.case1Runs = matrix.case1Runs.filter((r) => !(r.level === SER && r.trial === 3));
    matrix.case3Runs = matrix.case3Runs.map((r) =>
      r.level === SER ? { ...r, crossNode: false } : r
    );
    const cov = assessCrossNodeCoverage({
      1: { runs: matrix.case1Runs },
      2: { runs: matrix.case2Runs },
      3: { runs: matrix.case3Runs },
    });
    assert.equal(cov.complete, false);
    assert.ok(cov.gaps.some((g) => /Case 1 \/ SERIALIZABLE: 2\/3/.test(g)));
    assert.ok(cov.gaps.some((g) => /Case 3 \/ SERIALIZABLE: 0\/3/.test(g)));

    // 2. Stub recovery files with matching filenames MUST NOT pass
    const recDirStub = path.join(tmpDir, 'rec-stubs');
    fs.mkdirSync(recDirStub, { recursive: true });
    for (let i = 1; i <= 3; i += 1) {
      fs.writeFileSync(path.join(recDirStub, `fr1_fr2_cloud_run${i}.txt`), 'placeholder stub without checks');
      fs.writeFileSync(path.join(recDirStub, `fr3_fr4_cloud_run${i}.txt`), 'placeholder stub');
    }
    const stubGate = assessRecoveryReadiness('cloud', { recoveryDir: recDirStub, cloudIssue23Dir: path.join(tmpDir, 'none') });
    assert.equal(stubGate.complete, false);
    assert.match(stubGate.detail, /BLOCKED/);

    // 3. Recovery file marked LOCAL in cloud directory MUST FAIL
    const recLocalSpoof = path.join(tmpDir, 'rec-local-spoof');
    writePassingCloudRecoveryFiles(recLocalSpoof);
    fs.writeFileSync(
      path.join(recLocalSpoof, 'fr1_fr2_cloud_run1.txt'),
      '# Recovery test FR-1 / FR-2 — Run 1 (LOCAL, Docker Compose; not cloud evidence)\n# Result: PASS (10/10 checks)\n'
    );
    const localSpoofGate = assessRecoveryReadiness('cloud', { recoveryDir: recLocalSpoof, cloudIssue23Dir: path.join(tmpDir, 'none') });
    assert.equal(localSpoofGate.complete, false);
    assert.match(localSpoofGate.detail, /local\/non-cloud evidence/);

    // 4. Recovery run with # Result: FAIL or unresolved remaining/failed replay MUST FAIL
    const recFailed = path.join(tmpDir, 'rec-failed');
    writePassingCloudRecoveryFiles(recFailed);
    fs.writeFileSync(
      path.join(recFailed, 'fr3_fr4_cloud_run2.txt'),
      '# Recovery FR-3 FR-4 Run 2\n# Result: FAIL\n- [FAIL] catch-up\n{"failed":1,"remaining":2}\n'
    );
    const failedGate = assessRecoveryReadiness('cloud', { recoveryDir: recFailed, cloudIssue23Dir: path.join(tmpDir, 'none') });
    assert.equal(failedGate.complete, false);
    assert.match(failedGate.detail, /Result: FAIL/);

    // 5. Text-only files (without authoritative structured JSON) MUST FAIL (text-only false PASS blocked)
    const recTextOnly = path.join(tmpDir, 'rec-text-only');
    writePassingCloudRecoveryFiles(recTextOnly, { runCount12: 3, runCount34: 4 });
    const textOnlyGate = assessRecoveryReadiness('cloud', {
      recoveryDir: recTextOnly,
      cloudIssue23Dir: path.join(tmpDir, 'none'),
    });
    assert.equal(textOnlyGate.complete, false);
    assert.equal(textOnlyGate.totalCaseRecords, 0);
    assert.match(textOnlyGate.detail, /text-only summaries cannot satisfy cloud readiness/);

    // 6. Summary with complete valid concurrency (36+) + failed or text-only recovery cannot emit PASS
    const outDirBlocked = path.join(tmpDir, 'out-blocked');
    fs.mkdirSync(outDirBlocked, { recursive: true });
    const validMatrix = makeCompleteCrossNodeMatrix();
    fs.writeFileSync(path.join(outDirBlocked, 'case1_cloud.json'), JSON.stringify({ runs: validMatrix.case1Runs }));
    fs.writeFileSync(
      path.join(outDirBlocked, 'case2_cloud.json'),
      JSON.stringify({ runs: validMatrix.case2Runs, benchmarkSummaries: validMatrix.benchmarkSummaries })
    );
    fs.writeFileSync(path.join(outDirBlocked, 'case3_cloud.json'), JSON.stringify({ runs: validMatrix.case3Runs }));
    const blockedMd = fs.readFileSync(
      buildSummary('cloud', { outDir: outDirBlocked, recoveryDir: recFailed, cloudIssue23Dir: path.join(tmpDir, 'none') }),
      'utf8'
    );
    assert.match(blockedMd, /\*\*Selected level:\*\* READ COMMITTED/);
    assert.match(blockedMd, /Coverage gate \(Cases 1–3\):\*\* PASS \(36 valid cross-node trials/);
    assert.match(blockedMd, /Recovery gate \(cloud\):\*\* BLOCKED/);
    assert.match(blockedMd, /Readiness verdict \(cloud\):\*\* BLOCKED/);

    const textOnlySummaryMd = fs.readFileSync(
      buildSummary('cloud', { outDir: outDirBlocked, recoveryDir: recTextOnly, cloudIssue23Dir: path.join(tmpDir, 'none') }),
      'utf8'
    );
    assert.match(textOnlySummaryMd, /Recovery gate \(cloud\):\*\* BLOCKED/);
    assert.match(textOnlySummaryMd, /Readiness verdict \(cloud\):\*\* BLOCKED/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function buildCompleteAuditRecord(kind, runNo, { fragment = 'odd', interrupt = false, deployedAppCommit = 'b1ad49b', overrides = {} } = {}) {
  const baseId = (kind === '12' ? 100 : 200) + runNo * 10;
  if (kind === '12') {
    const oddId = baseId + 1;
    const evenId = baseId + 2;
    const delId = baseId + 3;
    return {
      runId: `FR12-CLOUD-RUN${runNo}`,
      runNo,
      cases: ['FR-1', 'FR-2'],
      target: 'cloud',
      deployedAppCommit,
      passed: true,
      checks: [
        { name: 'FR-1 rolled-back fragment transaction writes nothing', pass: true },
        { name: 'FR-2 five-field parity reconciled', pass: true },
      ],
      extra: {
        ids: { oddId, evenId, delId },
        beforeOutage: {
          central: {
            [oddId]: { id: oddId, orderNumber: `O-${oddId}`, userId: 100, deliveryDate: '2026-12-10', deliveryRiderId: 10 },
            [evenId]: { id: evenId, orderNumber: `E-${evenId}`, userId: 100, deliveryDate: '2026-12-10', deliveryRiderId: 10 },
          },
        },
        afterAllRows: {
          central: {
            [oddId]: { id: oddId, orderNumber: `O-${oddId}`, userId: 502, deliveryDate: '2026-12-10', deliveryRiderId: 501 },
            [evenId]: { id: evenId, orderNumber: `E-${evenId}`, userId: 100, deliveryDate: '2026-12-10', deliveryRiderId: 601 },
            [delId]: null,
          },
          odd: {
            [oddId]: { id: oddId, orderNumber: `O-${oddId}`, userId: 502, deliveryDate: '2026-12-10', deliveryRiderId: 501 },
            [evenId]: null,
            [delId]: null,
          },
          even: {
            [oddId]: null,
            [evenId]: { id: evenId, orderNumber: `E-${evenId}`, userId: 100, deliveryDate: '2026-12-10', deliveryRiderId: 601 },
            [delId]: null,
          },
        },
        duringPendingOutbox: [
          { logNode: 'odd', seq: runNo * 10 + 1, op: 'update', id: oddId, sourceNode: 'odd', targetNode: 'central', status: 'pending' },
          { logNode: 'even', seq: runNo * 10 + 2, op: 'update', id: evenId, sourceNode: 'even', targetNode: 'central', status: 'pending' },
        ],
        afterAllLogs: [
          { logNode: 'odd', seq: runNo * 10 + 1, op: 'update', id: oddId, sourceNode: 'odd', targetNode: 'central', status: 'applied' },
          { logNode: 'even', seq: runNo * 10 + 2, op: 'update', id: evenId, sourceNode: 'even', targetNode: 'central', status: 'applied' },
        ],
        cleanup: { ok: true, cleaned: true },
        ...(interrupt
          ? {
              interruptionTrace: {
                interrupted: { status: 'stopped_on_error', applied: 1, failed: 1, remaining: 1 },
                duringInterruptLogs: [{ attempts: 1, status: 'pending' }],
                resumed: { status: 'completed', applied: 1, failed: 0, remaining: 0 },
              },
            }
          : {}),
        ...(overrides.extra || {}),
      },
      ...overrides,
    };
  }
  const oddOrEven = fragment === 'even' ? 0 : 1;
  const insId = baseId + oddOrEven;
  const updId = baseId + 2 + oddOrEven;
  const delId = baseId + 4 + oddOrEven;
  return {
    runId: `FR34-CLOUD-RUN${runNo}`,
    runNo,
    cases: ['FR-3', 'FR-4'],
    fragment,
    target: 'cloud',
    deployedAppCommit,
    passed: true,
    checks: [
      { name: 'FR-3 rolled-back central transaction writes nothing', pass: true },
      { name: 'FR-4 five-field parity reconciled', pass: true },
    ],
    extra: {
      fragment,
      ids: { insId, updId, delId },
      beforeOutage: {
        central: {
          [updId]: { id: updId, orderNumber: `U-${updId}`, userId: 100, deliveryDate: '2026-12-10', deliveryRiderId: 10 },
        },
      },
      afterAllRows: {
        central: {
          [insId]: { id: insId, orderNumber: `I-${insId}`, userId: 100, deliveryDate: '2026-12-10', deliveryRiderId: 10 },
          [updId]: { id: updId, orderNumber: `U-${updId}`, userId: 704, deliveryDate: '2026-12-10', deliveryRiderId: 703 },
          [delId]: null,
        },
        [fragment]: {
          [insId]: { id: insId, orderNumber: `I-${insId}`, userId: 100, deliveryDate: '2026-12-10', deliveryRiderId: 10 },
          [updId]: { id: updId, orderNumber: `U-${updId}`, userId: 704, deliveryDate: '2026-12-10', deliveryRiderId: 703 },
          [delId]: null,
        },
        [fragment === 'odd' ? 'even' : 'odd']: { [insId]: null, [updId]: null, [delId]: null },
      },
      duringPendingOutbox: [
        { logNode: 'central', seq: runNo * 10 + 1, op: 'update', id: updId, sourceNode: 'central', targetNode: fragment, status: 'pending' },
      ],
      afterAllLogs: [
        { logNode: 'central', seq: runNo * 10 + 1, op: 'update', id: updId, sourceNode: 'central', targetNode: fragment, status: 'applied' },
      ],
      cleanup: { ok: true, cleaned: true },
      ...(interrupt
        ? {
            interruptionTrace: {
              interrupted: { status: 'stopped_on_error', applied: 0, failed: 1, remaining: 1 },
              duringInterruptLogs: [{ attempts: 1, status: 'pending' }],
              resumed: { status: 'completed', applied: 1, failed: 0, remaining: 0 },
            },
          }
        : {}),
      ...(overrides.extra || {}),
    },
    ...overrides,
  };
}

function writeCompleteStructuredCloudFixture(recDir, i23Dir, records, deployedAppCommit = 'b1ad49b') {
  const fs = require('node:fs');
  const path = require('node:path');
  const c12 = records.filter((r) => r.cases.includes('FR-1')).length;
  const c34 = records.filter((r) => r.cases.includes('FR-3')).length;
  writePassingCloudRecoveryFiles(recDir, { runCount12: c12, runCount34: c34 });
  fs.mkdirSync(i23Dir, { recursive: true });
  fs.writeFileSync(
    path.join(i23Dir, 'recovery_cloud_records.json'),
    JSON.stringify({ target: 'cloud', deployedAppCommit, records })
  );
}

test('recovery readiness gate prevents JSON/text double counting, enforces runId uniqueness, schema invariants, and fragment symmetry', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  // 1. Live repository Issue #23 + validation/recovery audit: exactly 14 unique case records (no 28x double count!)
  const repoGate = assessRecoveryReadiness('cloud');
  assert.equal(repoGate.complete, true);
  assert.equal(repoGate.uniqueRuns, 7);
  assert.equal(repoGate.totalCaseRecords, 14);
  assert.deepEqual(repoGate.casePassCounts, { 'FR-1': 3, 'FR-2': 3, 'FR-3': 4, 'FR-4': 4 });
  assert.equal(repoGate.totalReconciledMissedWrites, 32);
  assert.equal(repoGate.interruptedRunsVerified, 3);
  assert.deepEqual(repoGate.fr34FragmentsCovered, ['even', 'odd']);
  assert.equal(repoGate.historicalFailures.length, 2);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mco2-rec-dedup-'));
  try {
    // 2. Full complete paired structured+text cloud fixture yields PASS
    const recFull = path.join(tmpDir, 'rec-full');
    const i23Full = path.join(tmpDir, 'i23-full');
    const fullRecords = [
      buildCompleteAuditRecord('12', 1),
      buildCompleteAuditRecord('12', 2, { interrupt: true }),
      buildCompleteAuditRecord('12', 3),
      buildCompleteAuditRecord('34', 1, { fragment: 'odd' }),
      buildCompleteAuditRecord('34', 2, { fragment: 'even', interrupt: true }),
      buildCompleteAuditRecord('34', 3, { fragment: 'odd' }),
    ];
    writeCompleteStructuredCloudFixture(recFull, i23Full, fullRecords);
    const fullGate = assessRecoveryReadiness('cloud', { recoveryDir: recFull, cloudIssue23Dir: i23Full });
    assert.equal(fullGate.complete, true);
    assert.equal(fullGate.totalCaseRecords, 12);
    assert.equal(fullGate.uniqueRuns, 6);

    const outValid = path.join(tmpDir, 'out-valid');
    fs.mkdirSync(outValid, { recursive: true });
    const validMatrix = makeCompleteCrossNodeMatrix();
    fs.writeFileSync(path.join(outValid, 'case1_cloud.json'), JSON.stringify({ environment: { deployedAppCommit: 'b1ad49b' }, runs: validMatrix.case1Runs }));
    fs.writeFileSync(
      path.join(outValid, 'case2_cloud.json'),
      JSON.stringify({ environment: { deployedAppCommit: 'b1ad49b' }, runs: validMatrix.case2Runs, benchmarkSummaries: validMatrix.benchmarkSummaries })
    );
    fs.writeFileSync(path.join(outValid, 'case3_cloud.json'), JSON.stringify({ environment: { deployedAppCommit: 'b1ad49b' }, runs: validMatrix.case3Runs }));
    const passMd = fs.readFileSync(
      buildSummary('cloud', { outDir: outValid, recoveryDir: recFull, cloudIssue23Dir: i23Full }),
      'utf8'
    );
    assert.match(passMd, /Recovery gate \(cloud\):\*\* PASS \(12 unique cloud case records/);
    assert.match(passMd, /Readiness verdict \(cloud\):\*\* PASS/);

    // 3. Same runId in BOTH .txt and .json must be deduplicated into 1 run (NOT 2/3 or 3/3)
    const recDedup = path.join(tmpDir, 'rec-dedup');
    const i23Dedup = path.join(tmpDir, 'i23-dedup');
    writeCompleteStructuredCloudFixture(recDedup, i23Dedup, [buildCompleteAuditRecord('12', 1)]);
    const dedupGate = assessRecoveryReadiness('cloud', { recoveryDir: recDedup, cloudIssue23Dir: i23Dedup });
    assert.equal(dedupGate.complete, false);
    assert.equal(dedupGate.uniqueRuns, 1);
    assert.equal(dedupGate.casePassCounts['FR-1'], 1, 'equivalent text+JSON pair counted once');

    // 4. Duplicate runId inside JSON fails validation
    const recDup = path.join(tmpDir, 'rec-dup');
    const i23Dup = path.join(tmpDir, 'i23-dup');
    writeCompleteStructuredCloudFixture(recDup, i23Dup, [
      buildCompleteAuditRecord('12', 1),
      buildCompleteAuditRecord('12', 1),
      buildCompleteAuditRecord('12', 2),
    ]);
    const dupGate = assessRecoveryReadiness('cloud', { recoveryDir: recDup, cloudIssue23Dir: i23Dup });
    assert.equal(dupGate.complete, false);
    assert.match(dupGate.detail, /duplicate runId/);

    // 5. passed: false or unresolved afterAllLogs entry fails
    const recBad = path.join(tmpDir, 'rec-bad');
    const i23Bad = path.join(tmpDir, 'i23-bad');
    const rBadLog = buildCompleteAuditRecord('34', 1, { fragment: 'odd' });
    rBadLog.extra.afterAllLogs[0].status = 'pending';
    writeCompleteStructuredCloudFixture(recBad, i23Bad, [
      buildCompleteAuditRecord('12', 1, { overrides: { passed: false } }),
      rBadLog,
    ]);
    const badGate = assessRecoveryReadiness('cloud', { recoveryDir: recBad, cloudIssue23Dir: i23Bad });
    assert.equal(badGate.complete, false);
    assert.match(badGate.detail, /passed\/pass !== true/);
    assert.match(badGate.detail, /lacked unique applied match/);

    // 6. Missing structured reconciliation data (beforeOutage/afterAllRows/duringPendingOutbox) fails
    const recNoStruct = path.join(tmpDir, 'rec-nostruct');
    const i23NoStruct = path.join(tmpDir, 'i23-nostruct');
    const noStructRecs = fullRecords.map((r) => structuredClone(r));
    delete noStructRecs[0].extra.beforeOutage;
    writeCompleteStructuredCloudFixture(recNoStruct, i23NoStruct, noStructRecs);
    const noStructGate = assessRecoveryReadiness('cloud', { recoveryDir: recNoStruct, cloudIssue23Dir: i23NoStruct });
    assert.equal(noStructGate.complete, false);
    assert.match(noStructGate.detail, /missing structured five-field reconciliation data/);

    // 7. Missing interruption evidence (all checks pass, 0 interruption traces) fails
    const recNoInt = path.join(tmpDir, 'rec-noint');
    const i23NoInt = path.join(tmpDir, 'i23-noint');
    const noIntRecs = [
      buildCompleteAuditRecord('12', 1),
      buildCompleteAuditRecord('12', 2),
      buildCompleteAuditRecord('12', 3),
      buildCompleteAuditRecord('34', 1, { fragment: 'odd' }),
      buildCompleteAuditRecord('34', 2, { fragment: 'even' }),
      buildCompleteAuditRecord('34', 3, { fragment: 'odd' }),
    ];
    writeCompleteStructuredCloudFixture(recNoInt, i23NoInt, noIntRecs);
    const noIntGate = assessRecoveryReadiness('cloud', { recoveryDir: recNoInt, cloudIssue23Dir: i23NoInt });
    assert.equal(noIntGate.complete, false);
    assert.match(noIntGate.detail, /verified interrupted-recovery proof/);

    // 8. Missing cleanup verification fails
    const recNoClean = path.join(tmpDir, 'rec-noclean');
    const i23NoClean = path.join(tmpDir, 'i23-noclean');
    const noCleanRecs = fullRecords.map((r) => structuredClone(r));
    noCleanRecs[2].extra.cleanup = { cleaned: false };
    writeCompleteStructuredCloudFixture(recNoClean, i23NoClean, noCleanRecs);
    const noCleanGate = assessRecoveryReadiness('cloud', { recoveryDir: recNoClean, cloudIssue23Dir: i23NoClean });
    assert.equal(noCleanGate.complete, false);
    assert.match(noCleanGate.detail, /cleanup verification/);

    // 9. Missing rollback check or commit provenance mismatch fails
    const recBadProv = path.join(tmpDir, 'rec-badprov');
    const i23BadProv = path.join(tmpDir, 'i23-badprov');
    const badProvRecs = fullRecords.map((r) => structuredClone(r));
    badProvRecs[0].checks = [{ name: 'only replay check', pass: true }];
    writeCompleteStructuredCloudFixture(recBadProv, i23BadProv, badProvRecs, 'deadbeef');
    const badProvGate = assessRecoveryReadiness('cloud', {
      recoveryDir: recBadProv,
      cloudIssue23Dir: i23BadProv,
      expectedDeployedAppCommit: 'b1ad49b',
    });
    assert.equal(badProvGate.complete, false);
    assert.match(badProvGate.detail, /deployedAppCommit mismatch/);
    assert.match(badProvGate.detail, /missing passing rollback verification check/);

    // 10. Unbacked text-only file alongside valid structured JSON fails
    const recOrphanTxt = path.join(tmpDir, 'rec-orphan');
    const i23OrphanTxt = path.join(tmpDir, 'i23-orphan');
    writeCompleteStructuredCloudFixture(recOrphanTxt, i23OrphanTxt, fullRecords);
    fs.writeFileSync(
      path.join(recOrphanTxt, 'fr3_fr4_cloud_run9.txt'),
      '# Recovery test FR-3 / FR-4 — Run 9 (CCS Cloud)\n# Run ID: FR34-CLOUD-RUN9 | Deployed app commit: b1ad49b | Fragment: odd\n# Result: PASS\n'
    );
    const orphanGate = assessRecoveryReadiness('cloud', { recoveryDir: recOrphanTxt, cloudIssue23Dir: i23OrphanTxt });
    assert.equal(orphanGate.complete, false);
    assert.match(orphanGate.detail, /unbacked text-only record/);

    // 11. Insufficient reconciled missed writes (< 2 minimum) fails
    const lowMissedGate = assessRecoveryReadiness('cloud', {
      recoveryDir: recFull,
      cloudIssue23Dir: i23Full,
      minMissedWrites: 99,
    });
    assert.equal(lowMissedGate.complete, false);
    assert.match(lowMissedGate.detail, /reconciled missed writes/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
