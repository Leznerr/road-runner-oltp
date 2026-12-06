'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { takeFixture } = require('../scripts/concurrency/fixtures');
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
    { level: RC, placement: 'P5', fragment: 'odd', trial: 1, error: { code: 'ER_LOCK_WAIT_TIMEOUT', message: 'x' }, pass: false },
  ];
  const table = aggregateCaseRuns(3, runs);
  assert.equal(table.rows.length, 4, 'P1 odd, P1 even, P4 odd, and the errored P5 odd');
  assert.equal(table.rows.find((r) => r[1] === 'P5')[8], '0/1');
  assert.equal(aggregateSameNodeRuns(runs).rows.length, 1);

  const { header, rows } = case3Coverage(runs);
  const row = Object.fromEntries(header.map((h, i) => [h, rows[0][i]]));
  assert.equal(row['Cross-node trials passed'], '3/3');
  assert.equal(row.Odd, 2);
  assert.equal(row.Even, 1);
  assert.equal(row['update/delete'], 1);
  assert.equal(row['delete/update'], 0);
  assert.equal(row.Directions, 'central→fragment, fragment→central');
  assert.equal(row['Errored trials'], 1);
  assert.equal(row['≥3 valid cross-node'], 'yes');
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
