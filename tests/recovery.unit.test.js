'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRecoveryManager, classifyEntry, otherCopy } = require('../src/recovery');

const silent = { log() {}, error() {} };
const row = (id, rider = 1) => ({
  id, orderNumber: `ORD-${id}`, userId: 10, deliveryDate: '2026-01-01', deliveryRiderId: rider,
});

/**
 * In-memory stand-in for the pool manager: one Orders map and one RecoveryLog
 * array per node. Understands only the statements the recovery module issues.
 */
function createFakeCluster() {
  const nodes = {};
  let clock = 0;
  for (const n of ['central', 'odd', 'even']) {
    nodes[n] = { up: true, orders: new Map(), log: [], seq: 0 };
  }
  function node(key) {
    const n = nodes[key];
    if (!n.up) {
      const err = new Error(`${key} down`);
      err.code = 'DB_UNAVAILABLE';
      throw err;
    }
    return n;
  }
  function run(key, sql, params) {
    const n = node(key);
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('CREATE TABLE') || s.startsWith('SELECT 1') || s.startsWith('SET ')) return [[{ ok: 1 }]];
    if (s.startsWith('INSERT INTO RecoveryLog')) {
      const [op, order_id, before_json, after_json, source_node, target_node, reason] = params;
      n.seq += 1;
      n.log.push({ seq: n.seq, op, order_id, before_json, after_json, source_node, target_node, reason,
        status: 'pending', attempts: 0, created_at: new Date(1_700_000_000_000 + (clock += 1)) });
      return [{ insertId: n.seq }];
    }
    if (s.startsWith('SELECT seq FROM RecoveryLog WHERE order_id')) {
      const [orderId, target, excludeSeq] = params;
      return [
        n.log
          .filter(
            (e) =>
              e.order_id === orderId &&
              e.target_node === target &&
              e.status === 'pending' &&
              (excludeSeq === undefined || e.seq !== excludeSeq)
          )
          .slice(0, 1),
      ];
    }
    if (s.startsWith('DELETE FROM RecoveryLog WHERE seq = ?')) {
      const [seq] = params;
      const idx = n.log.findIndex((e) => e.seq === seq && e.status === 'pending' && e.reason === 'in_flight');
      if (idx >= 0) {
        n.log.splice(idx, 1);
        return [{ affectedRows: 1 }];
      }
      return [{ affectedRows: 0 }];
    }
    if (s.startsWith('UPDATE RecoveryLog SET reason = ?')) {
      const [reason, seq] = params;
      const e = n.log.find((x) => x.seq === seq && x.status === 'pending');
      if (e) e.reason = reason;
      return [{ affectedRows: e ? 1 : 0 }];
    }
    if (s.startsWith('SELECT seq FROM RecoveryLog WHERE target_node')) {
      const [target] = params;
      return [n.log.filter((e) => e.target_node === target && e.status === 'pending').slice(0, 1)];
    }
    if (s.startsWith('SELECT op, last_error FROM RecoveryLog')) {
      const [target] = params;
      return [
        n.log
          .filter((e) => e.status === 'skipped_stale' && (e.target_node === target || e.source_node === target))
          .map((e) => ({ op: e.op, last_error: e.last_error ?? null })),
      ];
    }
    if (s.startsWith('SELECT status FROM RecoveryLog WHERE seq')) {
      const [seq, id, target] = params;
      return [n.log.filter((e) => e.seq === seq && e.order_id === id && e.target_node === target).map((e) => ({ status: e.status }))];
    }
    if (s.startsWith('SELECT seq, source_node, before_json')) {
      const [orderId, target] = params;
      return [n.log.filter((e) => e.order_id === orderId && e.target_node === target && e.op === 'update')];
    }
    if (s.startsWith('SELECT op, before_json, after_json FROM RecoveryLog WHERE order_id')) {
      const [orderId, target, excludeSeq] = params;
      return [
        n.log
          .filter(
            (e) =>
              e.order_id === orderId &&
              e.target_node === target &&
              e.status === 'pending' &&
              (excludeSeq === undefined || e.seq !== excludeSeq)
          )
          .map((e) => ({ op: e.op, before_json: e.before_json, after_json: e.after_json })),
      ];
    }
    if (s.startsWith('SELECT seq, op')) {
      const [target, limit] = params;
      return [n.log.filter((e) => e.target_node === target && e.status === 'pending').slice(0, limit)];
    }
    if (s.startsWith('UPDATE RecoveryLog SET status')) {
      const [status, note, seq] = params;
      const e = n.log.find((x) => x.seq === seq && x.status === 'pending');
      if (e) { e.status = status; e.attempts += 1; e.last_error = note; }
      return [{ affectedRows: e ? 1 : 0 }];
    }
    if (s.startsWith('UPDATE RecoveryLog SET attempts')) {
      const [msg, seq] = params;
      const e = n.log.find((x) => x.seq === seq && x.status === 'pending');
      if (e) { e.attempts += 1; e.last_error = msg; }
      return [{ affectedRows: e ? 1 : 0 }];
    }
    if (s.startsWith('SELECT target_node, CASE WHEN status')) {
      const counts = new Map();
      for (const e of n.log) {
        const status = e.status === 'skipped_stale' && e.last_error?.startsWith('PARTIAL_REPLAY:') ? 'partially_applied' : e.status;
        const key = e.target_node + ':' + status;
        counts.set(key, { target_node: e.target_node, status, n: (counts.get(key)?.n || 0) + 1 });
      }
      return [[...counts.values()]];
    }
    if (s.startsWith('SELECT id, orderNumber')) {
      const r = n.orders.get(params[0]);
      return [r ? [r] : []];
    }
    if (s.startsWith('DELETE FROM Orders')) { n.orders.delete(params[0]); return [{}]; }
    if (s.startsWith('UPDATE Orders SET')) {
      const columns = [...s.matchAll(/`(\w+)` = \?/g)].map((m) => m[1]);
      const r = n.orders.get(params[columns.length]);
      columns.forEach((col, i) => { r[col] = params[i]; });
      return [{ affectedRows: 1 }];
    }
    if (s.startsWith('INSERT INTO Orders')) {
      const [id, orderNumber, userId, deliveryDate, deliveryRiderId] = params;
      n.orders.set(id, { id, orderNumber, userId, deliveryDate, deliveryRiderId });
      return [{}];
    }
    throw new Error(`fake cluster: unhandled SQL ${s}`);
  }
  const poolManager = {
    async query(key, sql, params = []) { return run(key, sql, params); },
    async execute(key, sql, params = []) { return run(key, sql, params); },
    async acquireConnection(key) {
      node(key);
      return {
        async query(sql, params = []) { return run(key, sql, params); },
        async execute(sql, params = []) { return run(key, sql, params); },
        async beginTransaction() {}, async commit() {}, async rollback() {},
        release() {}, destroy() {},
      };
    },
  };
  const lockLog = [];
  const coordinator = {
    async withGlobalLocks(names, fn) {
      node('central');
      lockLog.push(...names);
      const connection = await poolManager.acquireConnection('central');
      return fn({ lockWaitMs: 0, lockSession: { connection, usable: true, markUnusable() {} } });
    },
  };
  return { nodes, poolManager, coordinator, lockLog };
}

function makeManager(cluster) {
  const m = createRecoveryManager({ config: { nodeId: 'central' }, poolManager: cluster.poolManager, logger: silent });
  m.attachCoordinator(cluster.coordinator);
  return m;
}

test('classifyEntry: idempotent and stale-safe decisions', () => {
  const v0 = row(8, 1); const v1 = row(8, 2); const v2 = row(8, 3);
  assert.equal(classifyEntry({ op: 'insert', after: v0 }, null), 'apply');
  assert.equal(classifyEntry({ op: 'insert', after: v0 }, v0), 'already_applied');
  assert.equal(classifyEntry({ op: 'insert', after: v0 }, v1), 'stale');
  assert.equal(classifyEntry({ op: 'update', before: v0, after: v1 }, v0), 'apply');
  assert.equal(classifyEntry({ op: 'update', before: v0, after: v1 }, v1), 'already_applied');
  assert.equal(classifyEntry({ op: 'update', before: v0, after: v1 }, v2), 'stale');
  assert.equal(classifyEntry({ op: 'update', before: v0, after: v1 }, null), 'stale');
  assert.equal(classifyEntry({ op: 'delete', before: v0 }, v0), 'apply');
  assert.equal(classifyEntry({ op: 'delete', before: v0 }, null), 'already_applied');
});

test('otherCopy routes central writes to the parity fragment and fragment writes to central', () => {
  assert.equal(otherCopy('central', 7), 'odd');
  assert.equal(otherCopy('central', 8), 'even');
  assert.equal(otherCopy('even', 8), 'central');
});

test('logMissedWrite stores on the source node and falls back to central', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  const r1 = await m.logMissedWrite({ op: 'update', id: 7, before: row(7), after: row(7, 2), sourceNode: 'odd', targetNode: 'central' });
  assert.equal(r1.logNode, 'odd');
  c.nodes.even.up = false;
  const r2 = await m.logMissedWrite({ op: 'update', id: 8, before: row(8), after: row(8, 2), sourceNode: 'central', targetNode: 'even' });
  assert.equal(r2.logNode, 'central');
  await assert.rejects(() => m.logMissedWrite({ op: 'nope', id: 1, sourceNode: 'central', targetNode: 'odd' }));
});

test('logMissedWrite refuses to lose a write silently when no outbox is reachable', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  c.nodes.odd.up = false; c.nodes.central.up = false;
  await assert.rejects(
    () => m.logMissedWrite({ op: 'update', id: 7, before: row(7), after: row(7, 2), sourceNode: 'odd', targetNode: 'central' }),
    (err) => err.status === 503
  );
});

test('recordIfMissed logs failover and failed replication only', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  const mutation = { op: 'update', id: 8, before: row(8), after: row(8, 2), sourceNode: 'central' };
  assert.equal(await m.recordIfMissed({ mutation, failover: false, replication: { status: 'pending' } }), null);
  assert.equal(await m.recordIfMissed({ mutation, failover: false, replication: { status: 'applied' } }), null);
  const r = await m.recordIfMissed({ mutation, failover: true, replication: { status: 'pending' } });
  assert.equal(r.targetNode, 'even');
  assert.equal(c.nodes.central.log[0].reason, 'fragment_unreachable_failover');
});

test('FR-4 style: fragment down, writes fail over, fragment returns and catches up in log order', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  const v0 = row(8, 1); const v1 = row(8, 2); const v2 = row(8, 3);
  c.nodes.central.orders.set(8, v0); c.nodes.even.orders.set(8, v0);
  c.nodes.central.orders.set(10, row(10)); c.nodes.even.orders.set(10, row(10));
  c.nodes.even.up = false;
  for (const mutation of [
    { op: 'update', id: 8, before: v0, after: v1, sourceNode: 'central' },
    { op: 'update', id: 8, before: v1, after: v2, sourceNode: 'central' },
    { op: 'insert', id: 12, before: null, after: row(12), sourceNode: 'central' },
    { op: 'delete', id: 10, before: row(10), after: null, sourceNode: 'central' },
  ]) {
    await m.recordIfMissed({ mutation, failover: true, replication: { status: 'pending' } });
  }
  const down = await m.replayPendingOperations({ targetNode: 'even' });
  assert.equal(down.results[0].status, 'target_unavailable');
  assert.equal(c.nodes.central.log.filter((e) => e.status === 'pending').length, 4);

  c.nodes.even.up = true;
  const up = await m.replayPendingOperations({ targetNode: 'even' });
  assert.equal(up.results[0].applied, 4);
  assert.deepEqual(c.nodes.even.orders.get(8), v2);
  assert.deepEqual(c.nodes.even.orders.get(12), row(12));
  assert.equal(c.nodes.even.orders.has(10), false);
  assert.ok(c.lockLog.includes('rr:order:8'));

  // Idempotence: a second replay finds nothing pending and changes nothing.
  const again = await m.replayPendingOperations({ targetNode: 'even' });
  assert.equal(again.results[0].applied, 0);
  assert.deepEqual(c.nodes.even.orders.get(8), v2);
});

test('interrupted recovery: re-applying an entry that was applied but not marked is harmless', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  c.nodes.even.orders.set(8, row(8, 2)); // already holds the after-image
  await m.logMissedWrite({ op: 'update', id: 8, before: row(8, 1), after: row(8, 2), sourceNode: 'central', targetNode: 'even' });
  const r = await m.replayPendingOperations({ targetNode: 'even' });
  assert.equal(r.results[0].alreadyApplied, 1);
  assert.equal(c.nodes.central.log[0].status, 'applied');
});

test('stale entries are skipped, not applied over a newer value', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  c.nodes.even.orders.set(8, row(8, 9)); // newer value than the log knows about
  await m.logMissedWrite({ op: 'update', id: 8, before: row(8, 1), after: row(8, 2), sourceNode: 'central', targetNode: 'even' });
  const r = await m.replayPendingOperations({ targetNode: 'even' });
  assert.equal(r.results[0].skippedStale, 1);
  assert.deepEqual(c.nodes.even.orders.get(8), row(8, 9));
  assert.equal(c.nodes.central.log[0].status, 'skipped_stale');
});

test('FR-2 style: fragment-sourced entries replay into central once it returns', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  c.nodes.central.orders.set(7, row(7, 1));
  await m.logMissedWrite({ op: 'update', id: 7, before: row(7, 1), after: row(7, 5), sourceNode: 'odd', targetNode: 'central' });
  c.nodes.central.up = false;
  const down = await m.replayPendingOperations({ targetNode: 'central' });
  assert.equal(down.results[0].status, 'target_unavailable');
  c.nodes.central.up = true;
  const up = await m.replayPendingOperations({ targetNode: 'central' });
  assert.equal(up.results[0].applied, 1);
  assert.deepEqual(c.nodes.central.orders.get(7), row(7, 5));
  assert.equal(c.nodes.odd.log[0].status, 'applied');
});

test('lazy CREATE TABLE statement is the real statement, not text from the header comment', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const sql = fs.readFileSync(path.resolve(__dirname, '../sql/04_recovery_log.sql'), 'utf8');
  const stmt = sql.slice(sql.search(/^CREATE TABLE/m));
  assert.match(stmt, /^CREATE TABLE IF NOT EXISTS `RecoveryLog` \(/);
  assert.doesNotMatch(stmt, /^--/m);
});

test('hasPendingFor: true only while the target still has a pending entry for that order', async () => {
  const cluster = createFakeCluster();
  const m = makeManager(cluster);
  assert.equal(await m.hasPendingFor('central', 7), false);

  // A degraded write of order 7 on the odd fragment is logged on odd for central.
  await m.logMissedWrite({ op: 'update', id: 7, before: row(7, 1), after: row(7, 2), sourceNode: 'odd', targetNode: 'central' });
  assert.equal(await m.hasPendingFor('central', 7), true);
  assert.equal(await m.hasPendingFor('central', 9), false, 'other orders are not affected');
  assert.equal(await m.hasPendingFor('odd', 7), false, 'other targets are not affected');

  // Once replayed into central, the backlog is clear.
  cluster.nodes.central.orders.set(7, row(7, 1));
  await m.replayPendingOperations({ targetNode: 'central' });
  assert.equal(await m.hasPendingFor('central', 7), false);
  assert.equal(cluster.nodes.central.orders.get(7).deliveryRiderId, 2);
});

test('hasPendingFor: reads the order\'s other copy and Node 1, and throws when one is unreachable', async () => {
  const cluster = createFakeCluster();
  const m = makeManager(cluster);
  // Central-to-fragment backlog lives on central's outbox.
  await m.logMissedWrite({ op: 'update', id: 8, before: row(8, 1), after: row(8, 3), sourceNode: 'central', targetNode: 'even' });
  assert.equal(await m.hasPendingFor('even', 8), true);
  cluster.nodes.central.up = false;
  await assert.rejects(m.hasPendingFor('even', 8), 'an unreadable outbox must not be reported as clear');
  await assert.rejects(m.hasPendingFor('nowhere', 8), TypeError);
});

test('catchUpStatus: a copy is catching up while any reachable outbox holds a pending entry for it', async () => {
  const cluster = createFakeCluster();
  const m = makeManager(cluster);
  assert.deepEqual(await m.catchUpStatus(['central']), { catchingUp: [], unverified: [] });

  await m.logMissedWrite({ op: 'update', id: 7, before: row(7, 1), after: row(7, 2), sourceNode: 'odd', targetNode: 'central' });
  assert.deepEqual(await m.catchUpStatus(['central', 'even']), { catchingUp: ['central'], unverified: [] });

  cluster.nodes.central.orders.set(7, row(7, 1));
  await m.replayPendingOperations({ targetNode: 'central' });
  assert.deepEqual(await m.catchUpStatus(['central']), { catchingUp: [], unverified: [] });
});

test('catchUpStatus: an unreadable or skipped outbox leaves the copy unverified, never current', async () => {
  const cluster = createFakeCluster();
  const m = makeManager(cluster);
  cluster.nodes.odd.up = false;
  assert.deepEqual(await m.catchUpStatus(['central']), { catchingUp: [], unverified: ['central'] });

  cluster.nodes.odd.up = true;
  // Callers pass nodes they already found unreachable so no second timeout is paid.
  assert.deepEqual(await m.catchUpStatus(['odd', 'even'], { skip: ['central'] }), { catchingUp: [], unverified: ['odd', 'even'] });

  await m.logMissedWrite({ op: 'update', id: 8, before: row(8, 1), after: row(8, 2), sourceNode: 'central', targetNode: 'even' });
  cluster.nodes.odd.up = false;
  assert.deepEqual(await m.catchUpStatus(['even']), { catchingUp: ['even'], unverified: [] }, 'a found entry wins over an unreadable outbox');
});

test('catchUpStatus: unresolved recovery conflicts prevent current even when zero pending logs remain', async () => {
  // Resolved later-change-wins partial conflict becomes current once all pending entries finish.
  const resolvedCluster = createFakeCluster();
  const resolvedMgr = makeManager(resolvedCluster);
  resolvedCluster.nodes.central.orders.set(7, order7({ userId: 20, deliveryRiderId: 2 }));
  resolvedCluster.nodes.odd.orders.set(7, order7({ deliveryRiderId: 9 }));
  await resolvedMgr.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7({ userId: 20, deliveryRiderId: 2 }), sourceNode: 'central', targetNode: 'odd' });
  await resolvedMgr.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7({ deliveryRiderId: 9 }), sourceNode: 'odd', targetNode: 'central' });
  await resolvedMgr.replayPendingOperations({ targetNode: 'odd' });
  assert.deepEqual(await resolvedMgr.catchUpStatus(['central']), { catchingUp: ['central'], unverified: [] });
  await resolvedMgr.replayPendingOperations({ targetNode: 'central' });
  assert.deepEqual(await resolvedMgr.catchUpStatus(['central', 'odd']), { catchingUp: [], unverified: [] });

  // Unexplained divergence on target leaves unresolvedColumns -> must stay unverified with 0 pending.
  const unresolvedCluster = createFakeCluster();
  const unresolvedMgr = makeManager(unresolvedCluster);
  unresolvedCluster.nodes.odd.orders.set(7, row(7, 99));
  await unresolvedMgr.logMissedWrite({ op: 'update', id: 7, before: row(7, 1), after: row(7, 2), sourceNode: 'central', targetNode: 'odd' });
  const r1 = (await unresolvedMgr.replayPendingOperations({ targetNode: 'odd' })).results[0];
  assert.equal(r1.skippedStale, 1);
  assert.deepEqual(await unresolvedMgr.catchUpStatus(['central', 'odd']), { catchingUp: [], unverified: ['central', 'odd'] });

  // Conflicting skipped_stale insert -> must stay unverified with 0 pending.
  const insertConflictCluster = createFakeCluster();
  const insertConflictMgr = makeManager(insertConflictCluster);
  insertConflictCluster.nodes.odd.orders.set(7, row(7, 88));
  await insertConflictMgr.logMissedWrite({ op: 'insert', id: 7, before: null, after: row(7, 2), sourceNode: 'central', targetNode: 'odd' });
  await insertConflictMgr.replayPendingOperations({ targetNode: 'odd' });
  assert.deepEqual(await insertConflictMgr.catchUpStatus(['central', 'odd']), { catchingUp: [], unverified: ['central', 'odd'] });
});

test('recordIfMissed: an explicit reason forces logging and is stored as given', async () => {
  const cluster = createFakeCluster();
  const m = makeManager(cluster);
  const mutation = { op: 'update', id: 7, before: row(7, 1), after: row(7, 4), sourceNode: 'odd' };

  const queued = await m.recordIfMissed({
    mutation, failover: false, replication: { status: 'pending', code: 'QUEUED_BEHIND_PENDING' }, reason: 'queued_behind_pending',
  });
  assert.equal(queued.logged, true);
  assert.equal(cluster.nodes.odd.log.at(-1).reason, 'queued_behind_pending');

  const degraded = await m.recordIfMissed({
    mutation, failover: false, replication: { status: 'failed' }, reason: 'central_unreachable_degraded',
  });
  assert.equal(degraded.targetNode, 'central');
  assert.equal(cluster.nodes.odd.log.at(-1).reason, 'central_unreachable_degraded');

  // Without a reason, an applied write is still not logged.
  assert.equal(await m.recordIfMissed({ mutation, failover: false, replication: { status: 'applied' } }), null);
});

test('pre-provisioned recovery logs work on DML-only peer pools without CREATE', async () => {
  const c = createFakeCluster();
  const original = c.poolManager.query;
  const ddlAttempts = [];
  c.poolManager.query = async (key, sql, params) => {
    if (/^CREATE TABLE/i.test(sql)) {
      ddlAttempts.push(key);
      throw Object.assign(new Error('CREATE denied'), { code: 'ER_TABLEACCESS_DENIED_ERROR', errno: 1142 });
    }
    return original(key, sql, params);
  };
  const m = makeManager(c);
  const before = row(7);
  const after = row(7, 5);
  c.nodes.central.orders.set(7, before);
  await m.logMissedWrite({ op: 'update', id: 7, before, after, sourceNode: 'odd', targetNode: 'central' });
  assert.equal(await m.hasPendingFor('central', 7), true);
  assert.ok((await m.getStatus()).logs.every((log) => log.reachable));
  const replay = await m.replayPendingOperations({ targetNode: 'central' });
  assert.equal(replay.results[0].applied, 1);
  assert.deepEqual(c.nodes.central.orders.get(7), after);
  assert.equal(await m.hasPendingFor('central', 7), false);
  assert.deepEqual(ddlAttempts, []);
});

test('missing recovery table is created only after a missing-table error and then probed', async () => {
  const c = createFakeCluster();
  const original = c.poolManager.query;
  const events = [];
  let present = false;
  c.poolManager.query = async (key, sql, params) => {
    if (key === 'odd' && /^SELECT 1 FROM RecoveryLog/.test(sql)) {
      events.push('probe');
      if (!present) throw Object.assign(new Error('table absent'), { code: 'ER_NO_SUCH_TABLE', errno: 1146 });
    }
    if (key === 'odd' && /^CREATE TABLE/.test(sql)) {
      events.push('create');
      present = true;
    }
    return original(key, sql, params);
  };
  const m = makeManager(c);
  assert.equal(await m.hasPendingFor('central', 7), false);
  assert.deepEqual(events, ['probe', 'create', 'probe']);
  assert.equal(await m.hasPendingFor('central', 7), false);
  assert.deepEqual(events, ['probe', 'create', 'probe']);
});

test('missing outbox with CREATE denied is not cached as ready; later migration permits retry', async () => {
  const c = createFakeCluster();
  const original = c.poolManager.query;
  let present = false;
  let ddlAttempts = 0;
  c.poolManager.query = async (key, sql, params) => {
    if (key === 'odd' && /^SELECT 1 FROM RecoveryLog/.test(sql) && !present) {
      throw Object.assign(new Error('table absent'), { code: 'ER_NO_SUCH_TABLE', errno: 1146 });
    }
    if (key === 'odd' && /^CREATE TABLE/.test(sql)) {
      ddlAttempts++;
      throw Object.assign(new Error('CREATE denied'), { code: 'ER_TABLEACCESS_DENIED_ERROR', errno: 1142 });
    }
    return original(key, sql, params);
  };
  const m = makeManager(c);
  await assert.rejects(m.hasPendingFor('central', 7), { code: 'ER_TABLEACCESS_DENIED_ERROR' });
  present = true;
  assert.equal(await m.hasPendingFor('central', 7), false);
  assert.equal(ddlAttempts, 1);
});

test('outbox permission or connectivity errors never trigger DDL or report an empty backlog', async () => {
  for (const code of ['ER_TABLEACCESS_DENIED_ERROR', 'ECONNREFUSED', 'ETIMEDOUT']) {
    const c = createFakeCluster();
    const original = c.poolManager.query;
    let ddlAttempts = 0;
    c.poolManager.query = async (key, sql, params) => {
      if (/^CREATE TABLE/.test(sql)) ddlAttempts++;
      if (key === 'odd' && /^SELECT 1 FROM RecoveryLog/.test(sql)) {
        throw Object.assign(new Error('probe failed'), { code });
      }
      return original(key, sql, params);
    };
    const m = makeManager(c);
    await assert.rejects(m.hasPendingFor('central', 7), { code });
    assert.equal(ddlAttempts, 0);
  }
});

// Issue #15: stale copies, competing changes, delete/update conflicts and placement.

const order7 = (over = {}) => ({
  id: 7, orderNumber: 'ORD-7', userId: 10, deliveryDate: '2026-01-01', deliveryRiderId: 1, ...over,
});

async function replayBoth(m) {
  const odd = await m.replayPendingOperations({ targetNode: 'odd' });
  const central = await m.replayPendingOperations({ targetNode: 'central' });
  return [...odd.results, ...central.results];
}

test('#15 stale copy: userId changed while odd was down, deliveryRiderId changed on odd after it returned; both changes survive', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  c.nodes.central.orders.set(7, order7({ userId: 20 }));
  c.nodes.odd.orders.set(7, order7({ deliveryRiderId: 5 }));
  await m.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7({ userId: 20 }), sourceNode: 'central', targetNode: 'odd' });
  await m.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7({ deliveryRiderId: 5 }), sourceNode: 'odd', targetNode: 'central' });

  const results = await replayBoth(m);

  const expected = order7({ userId: 20, deliveryRiderId: 5 });
  assert.deepEqual(c.nodes.central.orders.get(7), expected);
  assert.deepEqual(c.nodes.odd.orders.get(7), expected);
  assert.equal(results.reduce((n, r) => n + r.skippedStale, 0), 0);
});

test('#15 competing same-field changes on both copies converge to one value', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  c.nodes.central.orders.set(7, order7({ deliveryRiderId: 2 }));
  c.nodes.odd.orders.set(7, order7({ deliveryRiderId: 9 }));
  await m.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7({ deliveryRiderId: 2 }), sourceNode: 'central', targetNode: 'odd' });
  await m.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7({ deliveryRiderId: 9 }), sourceNode: 'odd', targetNode: 'central' });

  await replayBoth(m);

  assert.deepEqual(c.nodes.central.orders.get(7), c.nodes.odd.orders.get(7));
});

test('#15 a later assignment equal to the stale value is not overwritten by the older change', async () => {
  // Central set userId 10 -> 20 while odd was down; later, with central down, a user set userId = 10 on odd.
  const c = createFakeCluster();
  const m = makeManager(c);
  c.nodes.central.orders.set(7, order7({ userId: 20 }));
  c.nodes.odd.orders.set(7, order7());
  await m.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7({ userId: 20 }), sourceNode: 'central', targetNode: 'odd' });
  await m.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7(), assignedColumns: ['userId'], sourceNode: 'odd', targetNode: 'central' });

  await replayBoth(m);

  assert.deepEqual(c.nodes.central.orders.get(7), order7());
  assert.deepEqual(c.nodes.odd.orders.get(7), order7());
});

test('#15 a delayed update never brings back a row deleted on the other copy', async () => {
  // Odd missed central's rider change, then the order was deleted on odd while central was down.
  const c = createFakeCluster();
  const m = makeManager(c);
  c.nodes.central.orders.set(7, order7({ deliveryRiderId: 2 }));
  await m.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7({ deliveryRiderId: 2 }), sourceNode: 'central', targetNode: 'odd' });
  await m.logMissedWrite({ op: 'delete', id: 7, before: order7(), after: null, sourceNode: 'odd', targetNode: 'central' });

  await replayBoth(m);

  assert.equal(c.nodes.central.orders.has(7), false);
  assert.equal(c.nodes.odd.orders.has(7), false);
});

test('#15 a missed write aimed at the wrong fragment is rejected, not logged', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  await assert.rejects(
    m.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7({ userId: 20 }), sourceNode: 'central', targetNode: 'even' })
  );
  assert.equal(c.nodes.central.log.length, 0);
});

test('#15 replaying the same backlog twice changes nothing the second time', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  c.nodes.central.orders.set(7, order7({ userId: 20 }));
  c.nodes.odd.orders.set(7, order7());
  await m.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7({ userId: 20 }), sourceNode: 'central', targetNode: 'odd' });

  await replayBoth(m);
  const again = await replayBoth(m);

  assert.deepEqual(c.nodes.odd.orders.get(7), order7({ userId: 20 }));
  assert.equal(again.reduce((n, r) => n + r.applied, 0), 0);
});

test('#15 tied timestamps resolve the same way on both copies (central wins)', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  c.nodes.central.orders.set(7, order7({ deliveryRiderId: 2 }));
  c.nodes.odd.orders.set(7, order7({ deliveryRiderId: 9 }));
  await m.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7({ deliveryRiderId: 2 }), sourceNode: 'central', targetNode: 'odd' });
  await m.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7({ deliveryRiderId: 9 }), sourceNode: 'odd', targetNode: 'central' });
  c.nodes.odd.log[0].created_at = c.nodes.central.log[0].created_at;

  await replayBoth(m);

  assert.deepEqual(c.nodes.central.orders.get(7), order7({ deliveryRiderId: 2 }));
  assert.deepEqual(c.nodes.odd.orders.get(7), order7({ deliveryRiderId: 2 }));
});

test('#15 the later of two same-field changes wins on both copies', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  c.nodes.central.orders.set(7, order7({ deliveryRiderId: 2 }));
  c.nodes.odd.orders.set(7, order7({ deliveryRiderId: 9 }));
  await m.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7({ deliveryRiderId: 2 }), sourceNode: 'central', targetNode: 'odd' });
  await m.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7({ deliveryRiderId: 9 }), sourceNode: 'odd', targetNode: 'central' });

  const results = await replayBoth(m);

  assert.deepEqual(c.nodes.central.orders.get(7), order7({ deliveryRiderId: 9 }));
  assert.deepEqual(c.nodes.odd.orders.get(7), order7({ deliveryRiderId: 9 }));
  assert.equal(results.reduce((n, r) => n + r.skippedStale, 0), 1, 'the losing change is reported, not counted as applied');
});

test('#15 logged updates keep the fields the user assigned', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  await m.recordIfMissed({
    mutation: { op: 'update', id: 7, before: order7(), after: order7(), assignedColumns: ['userId'], sourceNode: 'odd' },
    failover: false,
    replication: { status: 'failed' },
  });
  assert.deepEqual(JSON.parse(c.nodes.odd.log[0].after_json).assignedColumns, ['userId']);
});

test('#38 concurrent stale batch cannot reapply settled entries after another app catches up', async () => {
  const c = createFakeCluster();
  const a = makeManager(c);
  c.nodes.central.orders.set(7, row(7, 1));
  c.nodes.odd.orders.set(7, row(7, 1));
  await a.logMissedWrite({ op: 'update', id: 7, before: row(7, 1), after: row(7, 2), sourceNode: 'central', targetNode: 'odd' });
  await a.logMissedWrite({ op: 'update', id: 7, before: row(7, 2), after: row(7, 1), sourceNode: 'central', targetNode: 'odd' });
  let notify, resume;
  const ready = new Promise((resolve) => { notify = resolve; });
  const gate = new Promise((resolve) => { resume = resolve; });
  let calls = 0;
  const b = makeManager(c);
  b.attachCoordinator({
    async withGlobalLocks(names, fn) {
      calls++;
      if (calls === 1) { notify(); await gate; }
      else throw Object.assign(new Error('interrupted'), { code: 'ECONNRESET' });
      return c.coordinator.withGlobalLocks(names, fn);
    },
  });
  const delayed = b.replayPendingOperations({ targetNode: 'odd' });
  await ready;
  let first;
  try { first = await a.replayPendingOperations({ targetNode: 'odd' }); }
  finally { resume(); }
  const second = await delayed;
  assert.equal(first.results[0].applied, 2);
  assert.equal(second.results[0].applied, 0);
  assert.equal(second.results[0].alreadyHandled, 1);
  assert.equal(second.results[0].status, 'stopped_on_error');
  assert.deepEqual(c.nodes.odd.orders.get(7), c.nodes.central.orders.get(7));
  assert.equal(c.nodes.odd.orders.get(7).deliveryRiderId, 1);
  assert.equal(c.nodes.central.log.filter((e) => e.status === 'pending').length, 0);
  assert.deepEqual(c.nodes.central.log.map((e) => e.attempts), [1, 1]);
  assert.equal((await a.replayPendingOperations({ targetNode: 'odd' })).results[0].applied, 0);
});

test('#38 mixed conflict persists partial outcome instead of claiming full application', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  c.nodes.central.orders.set(7, order7({ userId: 20, deliveryRiderId: 2 }));
  c.nodes.odd.orders.set(7, order7({ deliveryRiderId: 9 }));
  await m.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7({ userId: 20, deliveryRiderId: 2 }), sourceNode: 'central', targetNode: 'odd' });
  await m.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7({ deliveryRiderId: 9 }), sourceNode: 'odd', targetNode: 'central' });
  const replay = (await m.replayPendingOperations({ targetNode: 'odd' })).results[0];
  assert.equal(replay.applied, 0);
  assert.equal(replay.partiallyApplied, 1);
  assert.equal(replay.details[0].outcome, 'partially_applied');
  assert.deepEqual(replay.details[0].appliedColumns, ['userId']);
  assert.deepEqual(replay.details[0].supersededColumns, ['deliveryRiderId']);
  assert.deepEqual(replay.details[0].unresolvedColumns, []);
  assert.equal(c.nodes.central.log[0].status, 'skipped_stale');
  assert.match(c.nodes.central.log[0].last_error, /^PARTIAL_REPLAY:/);
  const note = JSON.parse(c.nodes.central.log[0].last_error.slice('PARTIAL_REPLAY:'.length));
  assert.deepEqual(note.superseded, ['deliveryRiderId']);
  const status = await m.getStatus();
  assert.ok(status.logs[0].counts.some((e) => e.status === 'partially_applied' && e.count === 1));
  await m.replayPendingOperations({ targetNode: 'central' });
  assert.deepEqual(c.nodes.odd.orders.get(7), c.nodes.central.orders.get(7));
  assert.deepEqual(c.nodes.odd.orders.get(7), order7({ userId: 20, deliveryRiderId: 9 }));
});

test('#38 partial replay retried after target commit but before settlement stays partial', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  c.nodes.odd.orders.set(7, order7({ userId: 20, deliveryRiderId: 9 }));
  await m.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7({ userId: 20, deliveryRiderId: 2 }), sourceNode: 'central', targetNode: 'odd' });
  await m.logMissedWrite({ op: 'update', id: 7, before: order7(), after: order7({ deliveryRiderId: 9 }), sourceNode: 'odd', targetNode: 'central' });
  const replay = (await m.replayPendingOperations({ targetNode: 'odd' })).results[0];
  assert.equal(replay.applied, 0);
  assert.equal(replay.partiallyApplied, 1);
  assert.deepEqual(replay.details[0].alreadyMatchingColumns, ['userId']);
  assert.deepEqual(replay.details[0].supersededColumns, ['deliveryRiderId']);
});

test('#38 failed settlement stops the batch and leaves work pending for retry', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  c.nodes.odd.orders.set(7, row(7, 1));
  await m.logMissedWrite({ op: 'update', id: 7, before: row(7, 1), after: row(7, 2), sourceNode: 'central', targetNode: 'odd' });
  await m.logMissedWrite({ op: 'update', id: 7, before: row(7, 2), after: row(7, 3), sourceNode: 'central', targetNode: 'odd' });
  const original = c.poolManager.acquireConnection;
  let fail = true;
  c.poolManager.acquireConnection = async (key) => {
    const conn = await original(key);
    const execute = conn.execute;
    conn.execute = async (sql, params) => {
      if (fail && key === 'central' && sql.startsWith('UPDATE RecoveryLog SET status')) {
        fail = false;
        throw Object.assign(new Error('settlement interrupted'), { code: 'ECONNRESET' });
      }
      return execute(sql, params);
    };
    return conn;
  };
  const failed = (await m.replayPendingOperations({ targetNode: 'odd' })).results[0];
  assert.equal(failed.status, 'stopped_on_error');
  assert.equal(failed.applied, 0);
  assert.equal(c.nodes.odd.orders.get(7).deliveryRiderId, 2);
  assert.equal(c.nodes.central.log.filter((e) => e.status === 'pending').length, 2);
  const retry = (await m.replayPendingOperations({ targetNode: 'odd' })).results[0];
  assert.equal(retry.alreadyApplied, 1);
  assert.equal(retry.applied, 1);
  assert.equal(c.nodes.odd.orders.get(7).deliveryRiderId, 3);
});

test('#16/#17 stagePendingInTx tracks in-flight propagation, excludes self in hasPendingFor, and handles concurrent replay settlement', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  const conn = await c.poolManager.acquireConnection('odd');
  const staged = await m.stagePendingInTx(conn, {
    op: 'update',
    id: 7,
    before: row(7, 1),
    after: row(7, 2),
    assignedColumns: ['deliveryRiderId'],
    sourceNode: 'odd',
    targetNode: 'central',
    reason: 'in_flight',
  });
  assert.equal(staged.logNode, 'odd');
  assert.equal(await m.hasPendingFor('central', 7, { exclude: staged }), false);
  assert.equal(await m.hasPendingFor('central', 7), true);
  assert.deepEqual((await m.catchUpStatus(['central'])).catchingUp, ['central']);

  // Simulate replay reading in_flight while live write still holds global lock and deletes it before releasing.
  const settled = await m.settleStagedPending(staged);
  assert.equal(settled, true);
  assert.equal(c.nodes.odd.log.length, 0);
  assert.deepEqual(await m.catchUpStatus(['central']), { catchingUp: [], unverified: [] });
});

test('#16/#17 recordIfMissed returning { logged: false } marks target unverified until reset', async () => {
  const c = createFakeCluster();
  c.nodes.odd.up = false;
  c.nodes.central.up = false;
  const m = makeManager(c);
  const rec = await m.recordIfMissed({
    mutation: { op: 'update', id: 7, before: row(7, 1), after: row(7, 2), sourceNode: 'odd' },
    failover: false,
    replication: { status: 'failed', code: 'DB_UNAVAILABLE' },
  });
  assert.equal(rec.logged, false);
  assert.equal(rec.targetNode, 'central');
  c.nodes.odd.up = true;
  c.nodes.central.up = true;
  assert.deepEqual(await m.catchUpStatus(['central']), { catchingUp: [], unverified: ['central'] });
});

test('#17 replay preserves newer non-assigned values and keeps unexplained non-assigned drift unverified', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  c.nodes.central.orders.set(7, order7({ userId: 22, deliveryRiderId: 100 }));
  c.nodes.odd.orders.set(7, order7({ userId: 22, deliveryRiderId: 999 }));
  await m.logMissedWrite({
    op: 'update',
    id: 7,
    before: order7({ userId: 10, deliveryRiderId: 100 }),
    after: order7({ userId: 22, deliveryRiderId: 100 }),
    assignedColumns: ['userId'],
    sourceNode: 'central',
    targetNode: 'odd',
    reason: 'replication_diverged',
  });
  const replay = (await m.replayPendingOperations({ targetNode: 'odd' })).results[0];
  assert.equal(replay.applied, 0);
  assert.equal(replay.alreadyApplied, 0);
  assert.equal(replay.partiallyApplied, 1);
  assert.deepEqual(replay.details[0].unresolvedColumns, ['deliveryRiderId']);
  assert.equal(c.nodes.odd.orders.get(7).deliveryRiderId, 999, 'newer/drifted target column must not be overwritten');
  assert.equal(c.nodes.central.log[0].status, 'skipped_stale');
  assert.deepEqual(await m.catchUpStatus(['central', 'odd']), { catchingUp: [], unverified: ['central', 'odd'] });
});

test('#17 replay checks live source row under locks so normally replicated peer writes resolve cleanly to current', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  // W1 logged on central (deliveryRiderId=200), then W2 on odd assigned deliveryDate='2026-12-10' and replicated normally.
  c.nodes.central.orders.set(7, { ...order7({ deliveryRiderId: 200 }), deliveryDate: '2026-12-10' });
  c.nodes.odd.orders.set(7, { ...order7({ deliveryRiderId: 1 }), deliveryDate: '2026-12-10' });
  await m.logMissedWrite({
    op: 'update',
    id: 7,
    before: order7(),
    after: order7({ deliveryRiderId: 200 }),
    assignedColumns: ['deliveryRiderId'],
    sourceNode: 'central',
    targetNode: 'odd',
  });

  const replay = (await m.replayPendingOperations({ targetNode: 'odd' })).results[0];
  assert.equal(replay.applied, 1);
  assert.equal(replay.partiallyApplied, 0);
  assert.equal(replay.skippedStale, 0);
  assert.deepEqual(c.nodes.odd.orders.get(7), c.nodes.central.orders.get(7));
  assert.deepEqual(await m.catchUpStatus(['central', 'odd']), { catchingUp: [], unverified: [] });
});

test('#17 pendingColumnsFor tracks opposite-direction catch-up columns and catchUpStatus does not block on outbox writes', async () => {
  const c = createFakeCluster();
  const m = makeManager(c);
  await m.logMissedWrite({
    op: 'update',
    id: 7,
    before: order7(),
    after: order7({ deliveryRiderId: 999 }),
    assignedColumns: ['deliveryRiderId'],
    sourceNode: 'odd',
    targetNode: 'central',
  });
  const cols = await m.pendingColumnsFor('central', 7);
  assert.deepEqual([...cols], ['deliveryRiderId']);

  // Simulated outbox failure on recordIfMissed marks unverified in-memory and never attempts INSERT writes on catchUpStatus.
  let insertAttemptsOnCatchUp = 0;
  const origExec = c.poolManager.execute;
  c.nodes.odd.up = false;
  c.nodes.central.up = false;
  const failed = await m.recordIfMissed({
    mutation: {
      op: 'update',
      id: 7,
      before: order7(),
      after: order7({ userId: 44 }),
      assignedColumns: ['userId'],
      sourceNode: 'odd',
    },
    failover: false,
    replication: { status: 'failed', code: 'DB_UNAVAILABLE' },
  });
  assert.equal(failed.logged, false);
  c.nodes.odd.up = true;
  c.nodes.central.up = true;
  c.poolManager.execute = async (key, sql, params) => {
    if (/^\s*INSERT\s+INTO/i.test(sql)) insertAttemptsOnCatchUp += 1;
    return origExec(key, sql, params);
  };
  assert.deepEqual(await m.catchUpStatus(['central']), { catchingUp: ['central'], unverified: [] });
  assert.equal(insertAttemptsOnCatchUp, 0, 'read-path catchUpStatus must stay read-only');
});

test('recovery CLI harnesses validate target, outage mode, fragment selection, and remote guards', () => {
  const centralCli = require('../scripts/recovery/central-outage');
  const fragmentCli = require('../scripts/recovery/fragment-outage');
  const cloudCli = require('../scripts/recovery/cloud-recovery');

  assert.deepEqual(centralCli.parseOptions(['--runs', '3', '--target', 'cloud', '--allow-remote', '--outage', 'manual']), {
    runs: 3,
    target: 'cloud',
    allowRemote: true,
    outage: 'manual',
  });
  assert.throws(() => centralCli.parseOptions(['--runs', '0']), /--runs/);

  assert.deepEqual(fragmentCli.parseOptions(['--runs', '4', '--target', 'local', '--fragment', 'alternate']), {
    runs: 4,
    target: 'local',
    allowRemote: false,
    outage: 'docker',
    fragment: 'alternate',
  });
  assert.throws(() => fragmentCli.parseOptions(['--fragment', 'central']), /--fragment/);

  assert.throws(() => cloudCli.parseOptions([]), /--allow-remote/);
  assert.throws(() => cloudCli.parseOptions(['--allow-remote']), /--ssh-host/);
  assert.deepEqual(
    cloudCli.parseOptions(['--allow-remote', '--ssh-host', '192.0.2.10', '--runs-12', '3', '--runs-34', '4']),
    {
      sshHost: '192.0.2.10',
      sshUser: 'root',
      runs12: 3,
      runs34: 4,
    }
  );
});

test('recovery cleanup hardening: refuses unresolved/failed/unrestored/unreachable runs, scopes to runTag+ids, and preserves failed evidence', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { cleanupVerifiedRun, inspectRunSettlement } = require('../scripts/recovery/cleanup');

  function makeMockPool({ initialLogs = {}, initialOrders = {}, unreachable = [], throwDeleteOn = null } = {}) {
    const logs = { central: [...(initialLogs.central || [])], odd: [...(initialLogs.odd || [])], even: [...(initialLogs.even || [])] };
    const orders = { central: [...(initialOrders.central || [])], odd: [...(initialOrders.odd || [])], even: [...(initialOrders.even || [])] };
    const calls = [];
    const exec = async (nodeKey, sql, params = []) => {
      calls.push({ nodeKey, sql: sql.replace(/\s+/g, ' ').trim(), params });
      if (unreachable.includes(nodeKey)) {
        const e = new Error(`${nodeKey} unreachable`);
        e.code = 'ECONNREFUSED';
        throw e;
      }
      if (throwDeleteOn === nodeKey && /^DELETE/i.test(sql)) {
        throw new Error(`DELETE_FAILED_${nodeKey}`);
      }
      if (sql.includes('FROM RecoveryLog') && /^SELECT COUNT/i.test(sql.trim())) {
        const m = sql.match(/order_id IN \(([^)]+)\)/);
        const idSet = new Set(m[1].split(',').map(Number));
        return [[{ n: logs[nodeKey].filter((r) => idSet.has(r.order_id)).length }]];
      }
      if (sql.includes('FROM RecoveryLog') && /^SELECT/i.test(sql.trim())) {
        const m = sql.match(/order_id IN \(([^)]+)\)/);
        const idSet = new Set(m[1].split(',').map(Number));
        return [logs[nodeKey].filter((r) => idSet.has(r.order_id))];
      }
      if (/^DELETE FROM RecoveryLog/i.test(sql.trim())) {
        const m = sql.match(/order_id IN \(([^)]+)\)/);
        const idSet = new Set(m[1].split(',').map(Number));
        logs[nodeKey] = logs[nodeKey].filter((r) => !idSet.has(r.order_id));
        return [{ affectedRows: 1 }];
      }
      if (/^DELETE FROM Orders WHERE id IN/i.test(sql.trim())) {
        const m = sql.match(/id IN \(([^)]+)\)/);
        const idSet = new Set(m[1].split(',').map(Number));
        const prefix = String(params[0]).replace(/%$/, '');
        orders[nodeKey] = orders[nodeKey].filter((o) => !(idSet.has(o.id) && o.orderNumber.startsWith(prefix)));
        return [{ affectedRows: 1 }];
      }
      if (/^SELECT id, orderNumber FROM Orders WHERE id IN/i.test(sql.trim())) {
        const m = sql.match(/id IN \(([^)]+)\)/);
        const idSet = new Set(m[1].split(',').map(Number));
        return [orders[nodeKey].filter((o) => idSet.has(o.id))];
      }
      if (/^SELECT COUNT\(\*\) AS n FROM Orders/i.test(sql.trim())) {
        const m = sql.match(/id IN \(([^)]+)\)/);
        const idSet = new Set(m[1].split(',').map(Number));
        const prefix = String(params[0]).replace(/%$/, '');
        return [[{ n: orders[nodeKey].filter((o) => idSet.has(o.id) || o.orderNumber.startsWith(prefix)).length }]];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    };
    return { query: exec, execute: exec, logs, orders, calls };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mco2-rec-cleanup-'));
  try {
    // 1. Unresolved 'pending' entry prevents deletion and preserves evidence even if reconciled=true
    const pendingPool = makeMockPool({
      initialLogs: {
        odd: [{ seq: 10, op: 'update', order_id: 5001, source_node: 'odd', target_node: 'central', reason: 'outage', status: 'pending', attempts: 1 }],
      },
      initialOrders: {
        central: [{ id: 5001, orderNumber: 'MCO2-FR12-RUN1-0' }, { id: 4999, orderNumber: 'MCO2-FR12-OTHER-0' }],
        odd: [{ id: 5001, orderNumber: 'MCO2-FR12-RUN1-0' }],
      },
    });
    const pendingRes = await cleanupVerifiedRun({
      poolManager: pendingPool,
      ids: [5001],
      runTag: 'MCO2-FR12-RUN1-',
      reconciled: true,
      restorationOk: true,
      preserveDir: tmpDir,
    });
    assert.equal(pendingRes.ok, false);
    assert.equal(pendingRes.cleaned, false);
    assert.equal(pendingRes.preserved, true);
    assert.match(pendingRes.reason, /unresolved RecoveryLog/);
    assert.equal(pendingPool.logs.odd.length, 1, 'pending RecoveryLog entry must remain untouched');
    assert.equal(pendingPool.orders.central.length, 2, 'fixtures must remain intact on unresolved run');
    assert.equal(fs.existsSync(pendingRes.preservedPath), true, 'failed diagnostic file saved before exit');

    // 2. skipped_stale entry blocks cleanup
    const stalePool = makeMockPool({
      initialLogs: {
        central: [{ seq: 20, op: 'update', order_id: 5002, source_node: 'central', target_node: 'even', reason: 'outage', status: 'skipped_stale' }],
      },
    });
    const staleSettlement = await inspectRunSettlement(stalePool, [5002]);
    assert.equal(staleSettlement.allSettled, false);
    const staleRes = await cleanupVerifiedRun({
      poolManager: stalePool,
      ids: [5002],
      runTag: 'MCO2-FR34-RUN2-',
      reconciled: true,
      restorationOk: true,
      preserveDir: tmpDir,
    });
    assert.equal(staleRes.ok, false);
    assert.equal(stalePool.logs.central.length, 1);

    // 3. Failed experiment (reconciled=false) or failed restoration (restorationOk=false) cannot pass or delete
    const failedPool = makeMockPool({
      initialLogs: { central: [{ seq: 30, op: 'insert', order_id: 5003, source_node: 'central', target_node: 'odd', status: 'applied' }] },
      initialOrders: { central: [{ id: 5003, orderNumber: 'MCO2-I23-RUN3-0' }] },
    });
    const failedReconcile = await cleanupVerifiedRun({
      poolManager: failedPool,
      ids: [5003],
      runTag: 'MCO2-I23-RUN3-',
      reconciled: false,
      restorationOk: true,
      preserveDir: tmpDir,
    });
    assert.equal(failedReconcile.ok, false);
    assert.equal(failedReconcile.cleaned, false);
    assert.equal(failedPool.orders.central.length, 1);

    const failedRestore = await cleanupVerifiedRun({
      poolManager: failedPool,
      ids: [5003],
      runTag: 'MCO2-I23-RUN3-',
      reconciled: true,
      restorationOk: false,
      preserveDir: tmpDir,
    });
    assert.equal(failedRestore.ok, false);
    assert.match(failedRestore.reason, /restoration failed/);

    // 4. Unreachable node fails closed
    const unreachPool = makeMockPool({ unreachable: ['even'] });
    const unreachRes = await cleanupVerifiedRun({
      poolManager: unreachPool,
      ids: [5004],
      runTag: 'MCO2-I23-RUN4-',
      reconciled: true,
      restorationOk: true,
      preserveDir: tmpDir,
    });
    assert.equal(unreachRes.ok, false);
    assert.match(unreachRes.reason, /unreachable recovery log node\(s\): even/);

    // 5. SQL error during DELETE forces ok=false (cannot PASS) and preserves failure evidence
    const errPool = makeMockPool({
      initialLogs: { odd: [{ seq: 40, op: 'update', order_id: 5005, after_json: JSON.stringify({ orderNumber: 'MCO2-I23-RUN5-0' }), source_node: 'odd', target_node: 'central', status: 'applied' }] },
      throwDeleteOn: 'central',
    });
    const errRes = await cleanupVerifiedRun({
      poolManager: errPool,
      ids: [5005],
      runTag: 'MCO2-I23-RUN5-',
      reconciled: true,
      restorationOk: true,
      preserveDir: tmpDir,
    });
    assert.equal(errRes.ok, false);
    assert.match(errRes.reason, /cleanup execution error/);
    assert.equal(fs.existsSync(errRes.preservedPath), true);

    // 5b. Ownership mismatch on RecoveryLog or surviving Orders blocks deletion
    const foreignLogPool = makeMockPool({
      initialLogs: {
        odd: [{ seq: 45, op: 'update', order_id: 5006, after_json: JSON.stringify({ orderNumber: 'CANONICAL-FOREIGN-1' }), source_node: 'odd', target_node: 'central', status: 'applied' }],
      },
      initialOrders: {
        central: [{ id: 5006, orderNumber: 'MCO2-I23-RUN6-0' }],
      },
    });
    const foreignLogRes = await cleanupVerifiedRun({
      poolManager: foreignLogPool,
      ids: [5006],
      runTag: 'MCO2-I23-RUN6-',
      reconciled: true,
      restorationOk: true,
      preserveDir: tmpDir,
    });
    assert.equal(foreignLogRes.ok, false);
    assert.match(foreignLogRes.reason, /ownership mismatch/);
    assert.equal(foreignLogPool.logs.odd.length, 1, 'foreign RecoveryLog entry must not be deleted');

    const foreignOrderPool = makeMockPool({
      initialLogs: {
        odd: [{ seq: 46, op: 'update', order_id: 5007, after_json: JSON.stringify({ orderNumber: 'MCO2-I23-RUN7-0' }), source_node: 'odd', target_node: 'central', status: 'applied' }],
      },
      initialOrders: {
        central: [{ id: 5007, orderNumber: 'haJZMwssvX' }],
      },
    });
    const foreignOrderRes = await cleanupVerifiedRun({
      poolManager: foreignOrderPool,
      ids: [5007],
      runTag: 'MCO2-I23-RUN7-',
      reconciled: true,
      restorationOk: true,
      preserveDir: tmpDir,
    });
    assert.equal(foreignOrderRes.ok, false);
    assert.match(foreignOrderRes.reason, /ownership mismatch/);
    assert.equal(foreignOrderPool.orders.central.length, 1);

    // 6. Settled + reconciled + restored run deletes ONLY this run's ids + runTag and leaves other runs untouched
    const cleanPool = makeMockPool({
      initialLogs: {
        odd: [
          { seq: 50, op: 'update', order_id: 6001, after_json: JSON.stringify({ orderNumber: 'MCO2-I23-R9-0' }), source_node: 'odd', target_node: 'central', status: 'applied' },
          { seq: 51, op: 'update', order_id: 9999, after_json: JSON.stringify({ orderNumber: 'MCO2-I23-OTHER-0' }), source_node: 'odd', target_node: 'central', status: 'pending' },
        ],
      },
      initialOrders: {
        central: [{ id: 6001, orderNumber: 'MCO2-I23-R9-0' }, { id: 9999, orderNumber: 'MCO2-I23-OTHER-0' }],
        odd: [{ id: 6001, orderNumber: 'MCO2-I23-R9-0' }, { id: 9999, orderNumber: 'MCO2-I23-OTHER-0' }],
      },
    });
    const okRes = await cleanupVerifiedRun({
      poolManager: cleanPool,
      ids: [6001],
      runTag: 'MCO2-I23-R9-',
      reconciled: true,
      restorationOk: true,
      preserveDir: tmpDir,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.cleaned, true);
    assert.equal(cleanPool.logs.odd.length, 1);
    assert.equal(cleanPool.logs.odd[0].order_id, 9999, 'unrelated run log untouched');
    assert.equal(cleanPool.orders.central.length, 1);
    assert.equal(cleanPool.orders.central[0].id, 9999, 'unrelated run fixture untouched');
    assert.ok(cleanPool.calls.some((c) => c.sql.startsWith('DELETE FROM Orders WHERE id IN (6001) AND orderNumber LIKE ?') && c.params[0] === 'MCO2-I23-R9-%'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('supplemental audit verifies 14 cloud case records and 32 missed writes and rejects tampered records', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { auditCloudRecoveryRecords } = require('../scripts/recovery/audit-cloud-records');

  const ok = auditCloudRecoveryRecords();
  assert.equal(ok.allChecksPass, true);
  assert.equal(ok.pairCount, 7);
  assert.equal(ok.caseRecordCount, 14);
  assert.equal(ok.missedWriteMatchedCount, 32);
  assert.equal(ok.interruptedExperimentsVerified, 3);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mco2-rec-audit-'));
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../validation/cloud/issue23/recovery_cloud_records.json'), 'utf8')
    );
    raw.records[0].extra.afterAllRows.odd[String(raw.records[0].extra.ids.oddId)].deliveryRiderId = 12345;
    const tamperedPath = path.join(tmpDir, 'tampered.json');
    fs.writeFileSync(tamperedPath, JSON.stringify(raw));
    const bad = auditCloudRecoveryRecords({ recordsPath: tamperedPath });
    assert.equal(bad.allChecksPass, false);
    assert.ok(bad.failures.some((f) => /five-field or placement mismatch/.test(f)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cloud-recovery exception after earlier passing check cannot authorize cleanup and preserves failed-run diagnostics before propagation', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { runFr1Fr2Run, finalizeCloudRunCleanup } = require('../scripts/recovery/cloud-recovery');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mco2-cloud-exc-'));
  try {
    // 1. Direct finalizeCloudRunCleanup rejects when reconciliationCompleted !== true even if all checks so far passed
    const helperCalls = [];
    const incompleteClean = finalizeCloudRunCleanup({
      opts: {},
      runId: 'FR12-INCOMPLETE',
      tag: 'MCO2-I23-FR12-R9-',
      ids: [9001],
      checks: [{ name: 'pre-outage baseline', expected: 'ok', actual: 'ok', pass: true }],
      reconciliationCompleted: false,
      unexpectedError: null,
      restorationOk: true,
      extra: {},
      trace: ['started'],
      check: () => {},
      log: () => {},
      preserveDir: tmpDir,
      remoteHelperFn: (_opts, payload) => {
        helperCalls.push(payload);
        return { ok: false, cleaned: false, preserved: true, reason: 'reconciliation checks did not pass' };
      },
    });
    assert.equal(helperCalls[0].reconciled, false, 'incomplete experiment must pass reconciled=false');
    assert.equal(incompleteClean.ok, false);
    assert.equal(incompleteClean.cleaned, false);
    assert.ok(fs.existsSync(path.resolve(__dirname, '..', incompleteClean.preservedPath)));

    // 2. Full runFr1Fr2Run: baseline check PASSES, then outage/HTTP step throws unexpectedly
    const cleanupPayloads = [];
    let createdSeq = 9100;
    const fakeRow = (id, tagPrefix) => ({
      id,
      orderNumber: `${tagPrefix}0`,
      userId: 100,
      deliveryDate: '2026-12-10',
      deliveryRiderId: 10,
    });
    const mysqlCalls = [];

    await assert.rejects(
      () =>
        runFr1Fr2Run(1, {
          deps: {
            preserveDir: tmpDir,
            createParityOrderViaApp: async (tagPrefix, wantFrag, ids) => {
              createdSeq += 1;
              const id = wantFrag === 'odd' ? (createdSeq % 2 === 1 ? createdSeq : (createdSeq += 1)) : (createdSeq % 2 === 0 ? createdSeq : (createdSeq += 1));
              ids.push(id);
              return { status: 201, body: { order: fakeRow(id, tagPrefix), placement: { fragmentNode: wantFrag } } };
            },
            remoteHelper: (_opts, payload) => {
              if (payload.cmd === 'snapshot') {
                const rows = { central: {}, odd: {}, even: {} };
                for (const id of payload.ids) {
                  const row = fakeRow(id, 'MCO2-I23-');
                  rows.central[id] = row;
                  rows[id % 2 === 1 ? 'odd' : 'even'][id] = row;
                }
                return { rows, logs: [] };
              }
              if (payload.cmd === 'cleanup_verified') {
                cleanupPayloads.push(payload);
                return { ok: false, cleaned: false, preserved: true, reason: 'reconciliation checks did not pass' };
              }
              throw new Error(`Unexpected remote cmd: ${payload.cmd}`);
            },
            mysqlControl: (_opts, nodeKey, action) => {
              mysqlCalls.push(`${nodeKey}:${action}`);
              return action === 'stop' ? 'inactive' : 'active';
            },
            httpJson: async () => {
              throw new Error('SIMULATED_NETWORK_MID_RUN_FAILURE');
            },
          },
        }),
      (err) => {
        assert.match(err.message, /SIMULATED_NETWORK_MID_RUN_FAILURE/);
        assert.ok(err.failedRecord, 'failedRecord diagnostics attached before propagation');
        assert.equal(err.failedRecord.passed, false);
        assert.equal(err.failedRecord.checks[0].pass, true, 'earlier baseline check had passed');
        assert.ok(
          err.failedRecord.checks.some((c) => !c.pass && /SIMULATED_NETWORK_MID_RUN_FAILURE/.test(c.actual)),
          'unexpected error recorded as FAIL'
        );
        assert.ok(err.failedRecord.extra.preservedSnapshot, 'diagnostic snapshot path recorded before propagation');
        assert.equal(
          fs.existsSync(path.resolve(__dirname, '..', err.failedRecord.extra.preservedSnapshot)),
          true,
          'failed diagnostic file persisted on disk'
        );
        return true;
      }
    );

    assert.equal(cleanupPayloads.length, 1);
    assert.equal(cleanupPayloads[0].reconciled, false, 'cleanup must never be authorized when mid-run exception aborts');
    assert.deepEqual(mysqlCalls, ['central:stop', 'central:start'], 'emergency MySQL restart still ran in finally');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
