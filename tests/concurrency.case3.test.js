'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { takeFixture } = require('../scripts/concurrency/fixtures');
const { judgeCase3Trial, expectedCase3, checkCopies } = require('../scripts/concurrency/cases');
const { judgePostcheck } = require('../scripts/concurrency/postcheck');
const { rescoreRuns } = require('../scripts/concurrency/rescore');
const { createIsolationProbe } = require('../scripts/concurrency/probe');
const { aggregateCaseRuns, aggregateSameNodeRuns, case3Coverage, buildCase3TestRecords } = require('../scripts/concurrency/report');
const { checkTrial, expectationsFor } = require('../scripts/concurrency/verify');
const { judgeHttpTrial, resolveAppUrls, parseHttpOptions } = require('../scripts/concurrency/http-writes');
const { parseHarnessOptions } = require('../scripts/concurrency/run');

const RC = 'READ COMMITTED';

test('takeFixture returns the requested parity and keeps the other one as a spare', async () => {
  let nextId = 20001;
  const coordinator = {
    async createOrder(fields) {
      const id = nextId;
      nextId += 1;
      return { order: { id, ...fields }, replication: { status: 'applied' } };
    },
  };
  const spares = {};
  let tag = 0;
  const nextTag = () => `t${(tag += 1)}`;

  const even = await takeFixture(coordinator, spares, 'even', nextTag);
  assert.equal(even.id, 20002);
  assert.deepEqual(spares.odd.map((o) => o.id), [20001]);
  const odd = await takeFixture(coordinator, spares, 'odd', nextTag);
  assert.equal(odd.id, 20001, 'the spare is reused before allocating again');
  assert.equal(spares.odd.length, 0);
});

function fakeConnection() {
  return {
    threadId: 42,
    async query() { return [[]]; },
    async execute() { return [{ affectedRows: 1 }]; },
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
  };
}

test('isolation probe records the level MySQL accepted for the transaction that wrote the order', async () => {
  const probe = createIsolationProbe({
    async acquireConnection() { return fakeConnection(); },
    execute: async () => [[]],
  });
  const conn = await probe.poolManager.acquireConnection('odd');
  await conn.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
  await conn.beginTransaction();
  await conn.execute('UPDATE Orders SET deliveryRiderId = ? WHERE id = ?', [1100, 20001]);
  await conn.commit();
  await conn.beginTransaction();
  await conn.execute('DELETE FROM Orders WHERE id = ?', [20001]);

  assert.equal(probe.writes.length, 2);
  assert.deepEqual(
    { level: probe.writes[0].isolationLevel, statement: probe.writes[0].statement, threadId: probe.writes[0].threadId },
    { level: 'SERIALIZABLE', statement: 'UPDATE', threadId: 42 }
  );
  assert.equal(probe.lastWrite('odd', 20001).statement, 'DELETE');
  assert.equal(probe.lastWrite('odd', 20001).isolationLevel, null, 'a one-shot level does not carry into the next transaction');
  assert.equal(probe.lastWrite('even', 20001), null);
});

function case3Run(extra = {}) {
  return {
    level: RC,
    placement: 'P1',
    fragment: 'odd',
    crossNode: true,
    ops: ['update', 'update'],
    pass: true,
    kind: 'both-committed',
    crossNodeCommit: true,
    serialized: true,
    lostUpdate: false,
    converged: true,
    writers: [
      { op: 'update', servedBy: 'central', writeNode: 'central', outcome: 'committed', replicatedTo: 'odd', lockWaitMs: 1 },
      { op: 'update', servedBy: 'odd', writeNode: 'odd', outcome: 'committed', replicatedTo: 'central', lockWaitMs: 310 },
    ],
    ...extra,
  };
}

test('Case 3 report keeps same-node runs out of the cross-node table and counts errored trials as failures', () => {
  const runs = [
    case3Run(),
    case3Run({ fragment: 'even' }),
    case3Run({ placement: 'P3', crossNode: false }),
    case3Run({ placement: 'P4', ops: ['update', 'delete'] }),
    case3Run({ placement: 'P6', ops: ['delete', 'update'], kind: 'expected-rejection', crossNodeCommit: false }),
    { level: RC, placement: 'P5', fragment: 'odd', trial: 1, error: { code: 'ER_LOCK_WAIT_TIMEOUT', message: 'x' }, pass: false },
  ];
  const table = aggregateCaseRuns(3, runs);
  assert.equal(table.rows.length, 5, 'P1 odd, P1 even, P4 odd, P6 odd, and the errored P5 odd');
  assert.equal(table.rows.find((r) => r[1] === 'P5')[8], '0/1');
  assert.equal(aggregateSameNodeRuns(runs).rows.length, 1);

  const { header, rows } = case3Coverage(runs);
  const row = Object.fromEntries(header.map((h, i) => [h, rows[0][i]]));
  assert.equal(row['Cross-node trials passed'], '4/4');
  assert.equal(row['Both committed on different nodes'], 3);
  assert.equal(row['Expected rejection'], 1);
  assert.equal(row.Odd, 3);
  assert.equal(row.Even, 1);
  assert.equal(row['update/delete'], 1);
  assert.equal(row['delete/update'], 1);
  assert.equal(row.Directions, 'central→fragment, fragment→central');
  assert.equal(row['Errored trials'], 1);
  assert.equal(row['≥3 cross-node commits'], 'yes');
  const fewCommits = case3Coverage(runs.map((r) => (r.placement === 'P4' ? { ...r, crossNodeCommit: false } : r)));
  assert.equal(fewCommits.rows[0][fewCommits.header.indexOf('≥3 cross-node commits')], 'no', 'rejections do not count toward ≥3');
});

test('Case 3 records name the fragment and show the confirmed isolation level', () => {
  const run = case3Run({
    trial: 1,
    placementLabel: 'writers served by central and fragment',
    orderId: 20001,
    initial: { deliveryRiderId: 100, copies: { central: 100, odd: 100 } },
    commitOrder: ['W1', 'W2'],
    expected: { text: 'both commit' },
    finalCopies: { central: 2100, odd: 2100 },
    writers: case3Run().writers.map((w, i) => ({ ...w, confirmedIsolation: RC, startedAt: `t${i}`, endedAt: `u${i}`, sawBefore: 100, value: 1100, replication: 'applied' })),
  });
  const [record] = buildCase3TestRecords([run], { gitCommit: 'abc', replication: 'Role C' });
  assert.equal(record[0], 'C3-RC-P1-odd-T1');
  assert.match(record[9], /W1 ran at READ COMMITTED, W2 ran at READ COMMITTED/);
  assert.match(record[9], /W1 t0 → u0/);
});

test('verify: expected values on central and the home fragment, nothing on the wrong fragment', () => {
  const run = { level: RC, placement: 'P1', fragment: 'odd', trial: 1, orderId: 20001, expected: { exists: true, deliveryRiderId: 2100 } };
  const row = (v) => ({ orderNumber: 'MCO2-TEST-tag-c3-1', deliveryRiderId: v });
  assert.deepEqual(expectationsFor(run).expected, { even: null, central: 2100, odd: 2100 });

  assert.equal(checkTrial(run, { central: row(2100), odd: row(2100), even: null }, 'tag').pass, true);
  const stale = checkTrial(run, { central: row(2100), odd: row(1100), even: null }, 'tag');
  assert.deepEqual(stale.problems, ['odd has 1100, expected 2100']);
  const misplaced = checkTrial(run, { central: row(2100), odd: row(2100), even: row(2100) }, 'tag');
  assert.deepEqual(misplaced.problems, ['present on the wrong fragment (even)']);
  const foreign = checkTrial(run, { central: { orderNumber: 'REAL-1', deliveryRiderId: 2100 }, odd: row(2100), even: null }, 'tag');
  assert.equal(foreign.pass, false, 'a different order reusing the id is not evidence');

  const deleted = { ...run, expected: { exists: false } };
  assert.equal(checkTrial(deleted, { central: null, odd: null, even: null }, 'tag').pass, true);
  assert.deepEqual(checkTrial(deleted, { central: null, odd: row(100), even: null }, 'tag').problems, ['odd still has the row (100)']);
});

test('HTTP judge: derives the serial order from what each write saw', () => {
  const update = (value, sawBefore, extra = {}) => ({ op: 'update', value, sawBefore, outcome: 'committed', ...extra });
  const del = (sawBefore) => ({ op: 'delete', value: null, sawBefore, outcome: 'committed' });

  const forward = judgeHttpTrial(['update', 'update'], 100, [update(1100, 100), update(2100, 1100)]);
  assert.deepEqual(forward.order, [0, 1]);
  assert.equal(forward.expected.deliveryRiderId, 2100);
  const reverse = judgeHttpTrial(['update', 'update'], 100, [update(1100, 2100), update(2100, 100)]);
  assert.deepEqual(reverse.order, [1, 0]);
  assert.equal(reverse.expected.deliveryRiderId, 1100);
  assert.equal(judgeHttpTrial(['update', 'update'], 100, [update(1100, 100), update(2100, 100)]).serialized, false, 'lost update');

  const updateThenDelete = judgeHttpTrial(['update', 'delete'], 100, [update(1100, 100), del(1100)]);
  assert.deepEqual(updateThenDelete.order, [0, 1]);
  assert.equal(updateThenDelete.expected.exists, false);
  const deleteFirst = judgeHttpTrial(['update', 'delete'], 100, [
    { op: 'update', value: 1100, outcome: 'rejected', code: 'NOT_FOUND', sawBefore: null },
    del(100),
  ]);
  assert.deepEqual(deleteFirst.order, [1, 0]);
  const failed = judgeHttpTrial(['update', 'update'], 100, [update(1100, 100), { op: 'update', value: 2100, outcome: 'failed', code: 'LOCK_TIMEOUT' }]);
  assert.equal(failed.serialized, false);
});

test('HTTP options: local needs loopback URLs, cloud needs --allow-remote and all three URLs', () => {
  const local = parseHttpOptions([]);
  assert.deepEqual(resolveAppUrls({}, local), {
    central: 'http://127.0.0.1:3001',
    odd: 'http://127.0.0.1:3002',
    even: 'http://127.0.0.1:3003',
  });
  assert.throws(() => resolveAppUrls({ APP_URL_ODD: 'http://example.test:3002' }, local), /loopback/);

  const cloud = parseHttpOptions(['--target', 'cloud']);
  const env = { APP_URL_CENTRAL: 'http://a.test', APP_URL_ODD: 'http://b.test', APP_URL_EVEN: 'http://c.test' };
  assert.throws(() => resolveAppUrls(env, cloud), /--allow-remote/);
  assert.throws(() => resolveAppUrls({}, { ...cloud, allowRemote: true }), /APP_URL_CENTRAL/);
  assert.equal(resolveAppUrls(env, { ...cloud, allowRemote: true }).odd, 'http://b.test');
});

test('harness option --keep-fixtures is parsed', () => {
  assert.equal(parseHarnessOptions(['--case', '3', '--keep-fixtures']).keepFixtures, true);
  assert.equal(parseHarnessOptions(['--case', '3']).keepFixtures, false);
});

const INITIAL_ROW = { id: 20001, orderNumber: 'MCO2-TEST-tag-c3-1', userId: 1, deliveryDate: '2026-12-01', deliveryRiderId: 100 };

function judgedTrial(extra = {}) {
  const writers = [
    { op: 'update', writeNode: 'central', outcome: 'committed', replication: 'applied', value: 1100, sawBefore: 100, confirmedIsolation: RC },
    { op: 'update', writeNode: 'odd', outcome: 'committed', replication: 'applied', value: 2100, sawBefore: 1100, confirmedIsolation: RC },
  ];
  return {
    writers,
    commitOrder: ['W1', 'W2'],
    globalCommits: [
      { op: 'update', sourceNode: 'central', committedAt: '2026-12-06T00:00:00.100Z' },
      { op: 'update', sourceNode: 'odd', committedAt: '2026-12-06T00:00:00.400Z' },
    ],
    initial: { row: INITIAL_ROW, copiesEqual: true },
    expected: { exists: true, deliveryRiderId: 2100, row: { ...INITIAL_ROW, deliveryRiderId: 2100 } },
    finalRows: { central: { ...INITIAL_ROW, deliveryRiderId: 2100 }, odd: { ...INITIAL_ROW, deliveryRiderId: 2100 } },
    serialized: true,
    lostUpdate: false,
    converged: true,
    copiesEqual: true,
    placedCorrectly: true,
    outcomesAsExpected: true,
    replicationApplied: true,
    isolationConfirmed: true,
    overlapped: true,
    ...extra,
  };
}

test('judgeCase3Trial: PASS needs overlap, equal copies and the right global commit order', () => {
  const ok = judgeCase3Trial(judgedTrial());
  assert.deepEqual({ pass: ok.pass, kind: ok.kind, cross: ok.crossNodeCommit, five: ok.fiveFieldsChecked }, { pass: true, kind: 'both-committed', cross: true, five: true });

  assert.deepEqual(judgeCase3Trial(judgedTrial({ overlapped: false })).failedChecks, ['overlapped']);
  assert.deepEqual(judgeCase3Trial(judgedTrial({ copiesEqual: false })).failedChecks, ['copiesEqual']);
  const swapped = judgedTrial();
  swapped.globalCommits = [...swapped.globalCommits].reverse();
  assert.deepEqual(judgeCase3Trial(swapped).failedChecks, ['commitOrderCorrect']);
  assert.deepEqual(judgeCase3Trial(judgedTrial({ initial: { row: INITIAL_ROW, copiesEqual: false } })).failedChecks, ['initialCopiesEqual']);

  const sameNode = judgedTrial();
  sameNode.writers = sameNode.writers.map((w) => ({ ...w, writeNode: 'central' }));
  sameNode.globalCommits = sameNode.globalCommits.map((c) => ({ ...c, sourceNode: 'central' }));
  assert.equal(judgeCase3Trial(sameNode).crossNodeCommit, false);

  const rejection = judgeCase3Trial(judgedTrial({
    writers: [
      { op: 'delete', writeNode: 'odd', outcome: 'committed', replication: 'applied', confirmedIsolation: RC },
      { op: 'update', writeNode: null, outcome: 'rejected', code: 'NOT_FOUND' },
    ],
    globalCommits: [{ op: 'delete', sourceNode: 'odd', committedAt: '2026-12-06T00:00:00.100Z' }],
  }));
  assert.deepEqual({ kind: rejection.kind, cross: rejection.crossNodeCommit, pass: rejection.pass }, { kind: 'expected-rejection', cross: false, pass: true });
});

test('five-field comparison catches a copy that differs outside deliveryRiderId', () => {
  const expected = expectedCase3(['update', 'update'], INITIAL_ROW, [1100, 2100]);
  assert.deepEqual(expected.row, { ...INITIAL_ROW, deliveryRiderId: 2100 });
  const good = { ...INITIAL_ROW, deliveryRiderId: 2100 };
  assert.equal(checkCopies({ central: good, odd: good }, expected), true);
  assert.equal(checkCopies({ central: good, odd: { ...good, deliveryDate: '2026-12-02' } }, expected), false);
  assert.equal(checkCopies({ central: good, odd: { ...good, userId: 2 } }, expected), false);
});

test('verify: compares all five fields when the report recorded the expected row', () => {
  const want = { ...INITIAL_ROW, deliveryRiderId: 2100 };
  const run = { level: RC, placement: 'P1', fragment: 'odd', trial: 1, orderId: 20001, expected: { exists: true, deliveryRiderId: 2100, row: want } };
  const ok = checkTrial(run, { central: want, odd: want, even: null }, 'tag');
  assert.equal(ok.pass, true);
  assert.equal(ok.fiveFieldsChecked, true);
  const drifted = checkTrial(run, { central: want, odd: { ...want, userId: 7 }, even: null }, 'tag');
  assert.deepEqual(drifted.problems, ['odd differs from the expected row in userId']);
});

test('HTTP judge: classifies both-committed and expected rejections, and builds the five-field row', () => {
  const update = (value, sawBefore, writeNode) => ({ op: 'update', value, sawBefore, outcome: 'committed', writeNode });
  const both = judgeHttpTrial(['update', 'update'], 100, [update(1100, 100, 'central'), update(2100, 1100, 'odd')], INITIAL_ROW);
  assert.equal(both.kind, 'both-committed');
  assert.equal(both.crossNodeCommit, true);
  assert.deepEqual(both.expected.row, { ...INITIAL_ROW, deliveryRiderId: 2100 });
  const rejected = judgeHttpTrial(['delete', 'update'], 100, [
    { op: 'delete', value: null, sawBefore: 100, outcome: 'committed', writeNode: 'odd' },
    { op: 'update', value: 2100, outcome: 'rejected', code: 'NOT_FOUND', sawBefore: null },
  ], INITIAL_ROW);
  assert.deepEqual({ kind: rejected.kind, cross: rejected.crossNodeCommit }, { kind: 'expected-rejection', cross: false });
});

test('HTTP and harness options accept --app-commit and --output-name', () => {
  const http = parseHttpOptions(['--app-commit', 'b1ad49b', '--output-name', 'case3_cloud_http_retest']);
  assert.deepEqual({ app: http.appCommit, name: http.outputName }, { app: 'b1ad49b', name: 'case3_cloud_http_retest' });
  assert.throws(() => parseHttpOptions(['--output-name', '../x']), /output-name/);
  assert.equal(parseHarnessOptions(['--case', '3', '--output-name', 'case3_cloud_retest']).outputName, 'case3_cloud_retest');
});

test('postcheck: flags checksum drift, leftovers, unsettled recovery and unhealthy apps', () => {
  const clean = {
    fragments: { odd: { count: 2, checksum: '9', wrongParity: 0 }, even: { count: 1, checksum: '4', wrongParity: 0 } },
    central: { odd: { count: 2, checksum: '9' }, even: { count: 1, checksum: '4' } },
    leftovers: { central: 0, odd: 0, even: 0 },
    allocator: { nextId: 4, maxId: 3 },
    recovery: { hasFailure: false, pendingOrFailed: 0, unresolvedConflicts: 0, unreachableLogs: [], catchingUpNodes: [] },
    health: [{ node: 'odd', status: 'healthy', nodeId: 'odd' }],
  };
  assert.equal(judgePostcheck(clean).pass, true);
  const failing = (patch) => judgePostcheck({ ...clean, ...patch }).checks.filter((c) => !c.pass).map((c) => c.name);
  assert.deepEqual(failing({ fragments: { ...clean.fragments, even: { count: 1, checksum: '5', wrongParity: 0 } } }), ['central even rows = even fragment rows (all five fields)']);
  assert.deepEqual(failing({ leftovers: { central: 1, odd: 0, even: 0 } }), ['no test fixtures left']);
  assert.deepEqual(failing({ recovery: { ...clean.recovery, hasFailure: true, pendingOrFailed: 1 } }), ['RecoveryLog settled']);
  assert.deepEqual(failing({ health: [{ node: 'odd', status: 'healthy', nodeId: 'even' }] }), ['odd app healthy']);
});

test('rescore re-judges stored trials and leaves errored and baseline runs alone', () => {
  const errored = { level: RC, error: 'ER_LOCK_WAIT_TIMEOUT', pass: false, writers: [] };
  const baseline = { mode: 'uncoordinated', pass: false };
  const [judged, err, base] = rescoreRuns([{ ...judgedTrial({ overlapped: false }), pass: true }, errored, baseline]);
  assert.equal(judged.pass, false, 'a stored PASS that misses a check is overturned');
  assert.deepEqual(judged.failedChecks, ['overlapped']);
  assert.equal(err, errored);
  assert.equal(base, baseline);
});
