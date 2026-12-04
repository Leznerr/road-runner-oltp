'use strict';

/**
 * Role C end-to-end checks against the three local Docker Compose nodes:
 * real coordinator + real replication + real read routing. Uses only
 * `MCO2-TEST-REPL-` orders and removes them afterwards.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { isLoopbackHost, loadConfig } = require('../src/config');
const { createPoolManager, getRecordPlacement } = require('../src/db');
const { createReplicationManager } = require('../src/replication');
const { createTransactionCoordinator } = require('../src/transactions');
const { createReadRouter } = require('../src/access');
const { createRecoveryManager } = require('../src/recovery');

const PREFIX = 'MCO2-TEST-REPL-';
const LOCAL_PORTS = { central: 3311, odd: 3312, even: 3313 };

let config;
let poolManager;
let replication;
let coordinator;
let reads;
const tag = Date.now().toString(36);

async function copiesOf(id) {
  const out = {};
  for (const node of getRecordPlacement(id).nodes) {
    const [rows] = await poolManager.execute(
      node,
      'SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM Orders WHERE id = ?',
      [id]
    );
    out[node] = rows[0] ? { ...rows[0] } : null;
  }
  return out;
}

async function cleanup() {
  for (const node of ['central', 'odd', 'even']) {
    await poolManager.execute(node, 'DELETE FROM Orders WHERE orderNumber LIKE ?', [`${PREFIX}%`]);
  }
}

test.before(async () => {
  config = loadConfig();
  if (config.env === 'production') throw new Error('Refusing to run with NODE_ENV=production');
  for (const [node, port] of Object.entries(LOCAL_PORTS)) {
    const db = config.databases[node];
    if (!isLoopbackHost(db.host) || db.port !== port) {
      throw new Error(`Replication integration tests run only against local Compose (${node})`);
    }
  }
  poolManager = createPoolManager(config);
  replication = createReplicationManager({ config, poolManager });
  coordinator = createTransactionCoordinator({ config, poolManager, replicationManager: replication });
  reads = createReadRouter({ config, poolManager });
  await cleanup();
});

test.after(async () => {
  if (poolManager) {
    await cleanup();
    await poolManager.close();
  }
});

test('both directions: insert central->fragment, update fragment->central, update central->fragment, delete', async () => {
  const created = await coordinator.createOrder({
    orderNumber: `${PREFIX}${tag}-a`,
    userId: 1,
    deliveryDate: '2026-12-01',
    deliveryRiderId: 100,
  });
  const { id } = created.order;
  const { fragmentNode } = getRecordPlacement(id);
  assert.equal(created.meta.writeNode, 'central');
  assert.deepEqual(created.replication, { status: 'applied', targetNode: fragmentNode, action: 'inserted' });
  let copies = await copiesOf(id);
  assert.deepEqual(copies.central, copies[fragmentNode]);

  // Served by the fragment that holds the row: commits there, replicates to central.
  const fromFragment = await coordinator.updateOrder(id, { deliveryRiderId: 222 }, { servingNode: fragmentNode });
  assert.equal(fromFragment.meta.writeNode, fragmentNode);
  assert.deepEqual(fromFragment.replication, { status: 'applied', targetNode: 'central', action: 'updated' });
  copies = await copiesOf(id);
  assert.equal(copies.central.deliveryRiderId, 222);
  assert.deepEqual(copies.central, copies[fragmentNode]);

  // Served by central: commits there, replicates to the fragment.
  const fromCentral = await coordinator.updateOrder(id, { userId: 7 }, { servingNode: 'central' });
  assert.equal(fromCentral.meta.writeNode, 'central');
  assert.equal(fromCentral.replication.targetNode, fragmentNode);
  copies = await copiesOf(id);
  assert.equal(copies[fragmentNode].userId, 7);
  assert.deepEqual(copies.central, copies[fragmentNode]);

  // Transparent read from any serving node returns the same row.
  const read = await reads.getOrder(id);
  assert.equal(read.source, 'central');
  assert.deepEqual({ ...read.order }, { ...copies.central });

  // Delete served by the other fragment (does not hold the row) -> central -> fragment.
  const other = fragmentNode === 'odd' ? 'even' : 'odd';
  const deleted = await coordinator.deleteOrder(id, { servingNode: other });
  assert.equal(deleted.meta.writeNode, 'central');
  assert.deepEqual(deleted.replication, { status: 'applied', targetNode: fragmentNode, action: 'deleted' });
  assert.deepEqual(await copiesOf(id), { central: null, [fragmentNode]: null });
});

test('a redelivered mutation is a no-op and a stale source cannot roll back newer columns', async () => {
  const { order } = await coordinator.createOrder({
    orderNumber: `${PREFIX}${tag}-b`,
    userId: 1,
    deliveryDate: '2026-12-01',
    deliveryRiderId: 100,
  });
  const { fragmentNode } = getRecordPlacement(order.id);

  const updated = await coordinator.updateOrder(order.id, { deliveryRiderId: 150 }, { servingNode: fragmentNode });
  const redelivered = await replication.replicateMutation({
    op: 'update',
    id: order.id,
    before: updated.before,
    after: updated.order,
    sourceNode: fragmentNode,
  });
  assert.equal(redelivered.action, 'already-applied');

  // Simulate a fragment that missed a central write (userId 99) and then replays
  // its own older change: central keeps userId 99.
  await poolManager.execute('central', 'UPDATE Orders SET userId = 99 WHERE id = ?', [order.id]);
  const stale = await replication.replicateMutation({
    op: 'update',
    id: order.id,
    before: { ...updated.order },
    after: { ...updated.order, deliveryRiderId: 175 },
    sourceNode: fragmentNode,
  });
  assert.deepEqual([...stale.columns], ['deliveryRiderId']);
  assert.deepEqual([...stale.divergedColumns], ['userId']);
  const copies = await copiesOf(order.id);
  assert.equal(copies.central.userId, 99);
  assert.equal(copies.central.deliveryRiderId, 175);
});

test('transparent search: central result equals the merged fragments result', async () => {
  // Same query with central forced unreachable.
  const centralDown = {
    ...poolManager,
    acquireConnection: (node, opts) => {
      if (node === 'central') {
        const err = new Error('central down (simulated)');
        err.code = 'ECONNREFUSED';
        return Promise.reject(err);
      }
      return poolManager.acquireConnection(node, opts);
    },
  };
  const fallback = createReadRouter({ config, poolManager: centralDown });
  for (const sortBy of ['id', 'orderNumber', 'userId', 'deliveryDate', 'deliveryRiderId']) {
    for (const sortDir of ['ASC', 'DESC']) {
      const query = { page: 40, limit: 25, sortBy, sortDir };
      const fromCentral = await reads.listOrders(query);
      const fromFragments = await fallback.listOrders(query);
      assert.equal(fromCentral.source, 'central');
      assert.equal(fromFragments.source, 'fragments');
      assert.deepEqual(fromFragments.missing, []);
      assert.deepEqual(
        fromFragments.orders.map((r) => r.id),
        fromCentral.orders.map((r) => r.id),
        `${sortBy} ${sortDir}`
      );
    }
  }
  const filtered = { page: 1, limit: 100, sortBy: 'id', sortDir: 'ASC', dateFrom: '2020-01-01', dateTo: '2020-12-31' };
  assert.deepEqual(
    (await fallback.listOrders(filtered)).orders.map((r) => r.id),
    (await reads.listOrders(filtered)).orders.map((r) => r.id)
  );
});

test('freshness: Node 1 is reported as catching up while it misses a write, and current after replay', async () => {
  const recovery = createRecoveryManager({ config, poolManager, logger: { log() {}, error() {} } });
  recovery.attachCoordinator(coordinator);
  const fresh = createReadRouter({ config, poolManager, catchUp: recovery.catchUpStatus });
  const created = await coordinator.createOrder({
    orderNumber: `${PREFIX}${tag}-fresh`,
    userId: 1,
    deliveryDate: '2026-12-01',
    deliveryRiderId: 100,
  });
  const { id } = created.order;
  const { fragmentNode } = getRecordPlacement(id);
  const byId = { page: 1, limit: 1, sortBy: 'id', sortDir: 'ASC', orderNumber: `${PREFIX}${tag}-fresh` };
  assert.equal((await fresh.listOrders(byId)).freshness, 'current', 'precondition: no backlog for Node 1');

  // A degraded write: committed on the fragment only, logged for Node 1.
  const after = { ...created.order, deliveryRiderId: 333 };
  await poolManager.execute(fragmentNode, 'UPDATE Orders SET deliveryRiderId = 333 WHERE id = ?', [id]);
  await recovery.logMissedWrite({ op: 'update', id, before: created.order, after, sourceNode: fragmentNode, targetNode: 'central' });

  const during = await fresh.listOrders(byId);
  assert.equal(during.source, 'central');
  assert.equal(during.orders[0].deliveryRiderId, 100, 'Node 1 still shows the old value');
  assert.equal(during.freshness, 'catching-up');
  assert.equal((await fresh.getOrder(id)).freshness, 'catching-up');

  await recovery.replayPendingOperations({ targetNode: 'central' });
  const recovered = await fresh.listOrders(byId);
  assert.equal(recovered.orders[0].deliveryRiderId, 333);
  assert.equal(recovered.freshness, 'current');
});

test('freshness: fragment reads during a Node 1 outage are unverified, and a missing fragment is named', async () => {
  const recovery = createRecoveryManager({ config, poolManager, logger: { log() {}, error() {} } });
  const down = (nodes) => ({
    ...poolManager,
    acquireConnection: (node, opts) => {
      if (nodes.includes(node)) {
        const err = new Error(`${node} down (simulated)`);
        err.code = 'ECONNREFUSED';
        return Promise.reject(err);
      }
      return poolManager.acquireConnection(node, opts);
    },
  });
  const query = { page: 1, limit: 25, sortBy: 'id', sortDir: 'ASC' };
  const bothFragments = createReadRouter({ config, poolManager: down(['central']), catchUp: recovery.catchUpStatus });
  const merged = await bothFragments.listOrders(query);
  assert.equal(merged.source, 'fragments');
  assert.deepEqual(merged.missing, []);
  assert.equal(merged.freshness, 'unverified', 'Node 1 holds the fragments\' backlog and cannot be read');

  const oneFragment = createReadRouter({ config, poolManager: down(['central', 'even']), catchUp: recovery.catchUpStatus });
  const partial = await oneFragment.listOrders(query);
  assert.deepEqual(partial.missing, ['even']);
  assert.equal(partial.freshness, 'unverified');
  assert.ok(partial.orders.every((r) => r.id % 2 === 1), 'only odd rows are shown');
});

test('freshness: unresolved recovery conflicts keep freshness unverified with zero pending logs', async () => {
  const recovery = createRecoveryManager({ config, poolManager, logger: { log() {}, error() {} } });
  recovery.attachCoordinator(coordinator);
  const fresh = createReadRouter({ config, poolManager, catchUp: recovery.catchUpStatus });
  const created = await coordinator.createOrder({
    orderNumber: `${PREFIX}${tag}-unresolved`,
    userId: 1,
    deliveryDate: '2026-12-01',
    deliveryRiderId: 100,
  });
  const { id } = created.order;
  const { fragmentNode } = getRecordPlacement(id);
  const byId = { page: 1, limit: 1, sortBy: 'id', sortDir: 'ASC', orderNumber: `${PREFIX}${tag}-unresolved` };
  assert.equal((await fresh.listOrders(byId)).freshness, 'current', 'precondition: clean backlog');

  // Target has an unexplained divergence with no matching rival write; replay settles as skipped_stale with unresolved columns.
  await poolManager.execute('central', 'UPDATE Orders SET deliveryRiderId = 999 WHERE id = ?', [id]);
  const logged = await recovery.logMissedWrite({
    op: 'update',
    id,
    before: created.order,
    after: { ...created.order, deliveryRiderId: 222, assignedColumns: ['deliveryRiderId'] },
    sourceNode: fragmentNode,
    targetNode: 'central',
  });
  try {
    const replay = await recovery.replayPendingOperations({ targetNode: 'central' });
    assert.equal(replay.results[0].skippedStale, 1);

    const after = await fresh.listOrders(byId);
    assert.equal(after.source, 'central');
    assert.equal(after.freshness, 'unverified');
    assert.equal((await fresh.getOrder(id)).freshness, 'unverified');
  } finally {
    await poolManager.execute(logged.logNode, 'DELETE FROM RecoveryLog WHERE seq = ?', [logged.seq]);
  }
});

test('#15 live assignedColumns repairs pre-diverged target when writing the value already held on source', async () => {
  const created = await coordinator.createOrder({
    orderNumber: `${PREFIX}${tag}-diverged`,
    userId: 1,
    deliveryDate: '2026-12-01',
    deliveryRiderId: 1,
  });
  const { id } = created.order;
  const { fragmentNode } = getRecordPlacement(id);

  await poolManager.execute(fragmentNode, 'UPDATE Orders SET deliveryRiderId = 9 WHERE id = ?', [id]);
  const updated = await coordinator.updateOrder(id, { deliveryRiderId: 1 }, { servingNode: 'central' });
  assert.equal(updated.replication.status, 'applied');
  assert.equal(updated.replication.action, 'updated');
  const copies = await copiesOf(id);
  assert.equal(copies.central.deliveryRiderId, 1);
  assert.equal(copies[fragmentNode].deliveryRiderId, 1);
});

test('#15/#16/#17 live in-tx staged propagation keeps freshness catching-up until replicate finishes and survives settlement error', async () => {
  const recovery = createRecoveryManager({ config, poolManager, logger: { log() {}, error() {} } });
  const fresh = createReadRouter({ config, poolManager, catchUp: recovery.catchUpStatus });

  let pauseSignal;
  let resumeSignal;
  const paused = new Promise((r) => { pauseSignal = r; });
  const gate = new Promise((r) => { resumeSignal = r; });

  const wrappedRepl = {
    status: 'active',
    async replicateMutation(m) {
      pauseSignal();
      await gate;
      return replication.replicateMutation(m);
    },
  };
  const stagedCoord = createTransactionCoordinator({
    config,
    poolManager,
    replicationManager: wrappedRepl,
    recoveryManager: recovery,
  });
  recovery.attachCoordinator(stagedCoord);

  const created = await coordinator.createOrder({
    orderNumber: `${PREFIX}${tag}-inflight`,
    userId: 1,
    deliveryDate: '2026-12-01',
    deliveryRiderId: 10,
  });
  const { id } = created.order;
  const { fragmentNode } = getRecordPlacement(id);

  try {
    const updatePromise = stagedCoord.updateOrder(id, { deliveryRiderId: 55 }, { servingNode: fragmentNode });
    await paused;

    // Local fragment committed, propagation to central is still in-flight: central read must NOT claim current.
    const duringRead = await fresh.getOrder(id);
    assert.equal(duringRead.source, 'central');
    assert.equal(duringRead.order.deliveryRiderId, 10);
    assert.equal(duringRead.freshness, 'catching-up');

    resumeSignal();
    const res = await updatePromise;
    assert.equal(res.replication.status, 'applied');

    const afterRead = await fresh.getOrder(id);
    assert.equal(afterRead.order.deliveryRiderId, 55);
    assert.equal(afterRead.freshness, 'current');
  } finally {
    for (const node of ['central', 'odd', 'even']) {
      await poolManager.execute(node, 'DELETE FROM RecoveryLog WHERE order_id = ?', [id]).catch(() => {});
    }
  }
});
