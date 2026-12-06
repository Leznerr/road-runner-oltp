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

test('#15/#16/#17 live in-tx staged propagation keeps freshness catching-up until replicate finishes', async () => {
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

test('#16 live transactional outbox durability: rollback, post-commit interruption, app restart, settlement failure, and queued replay', async () => {
  const created = await coordinator.createOrder({
    orderNumber: `${PREFIX}${tag}-durability`,
    userId: 10,
    deliveryDate: '2026-12-01',
    deliveryRiderId: 1,
  });
  const { id } = created.order;
  const { fragmentNode } = getRecordPlacement(id);
  const quiet = { log() {}, error() {} };

  const countLogs = async () => {
    let total = 0;
    for (const node of ['central', 'odd', 'even']) {
      const [rows] = await poolManager.query(node, 'SELECT COUNT(*) AS n FROM RecoveryLog WHERE order_id = ?', [id]);
      total += Number(rows[0].n);
    }
    return total;
  };

  try {
    // 1. Transaction rollback leaves Orders unchanged and stages zero RecoveryLog entries.
    const realRec = createRecoveryManager({ config: { ...config, nodeId: fragmentNode }, poolManager, logger: quiet });
    const rollCoord = createTransactionCoordinator({
      config: { ...config, nodeId: fragmentNode },
      poolManager,
      replicationManager: replication,
      recoveryManager: realRec,
    });
    await assert.rejects(
      rollCoord.updateOrder(id, { deliveryRiderId: 111 }, {
        servingNode: fragmentNode,
        hooks: { afterWrite: async () => { throw new Error('INJECTED_ROLLBACK'); } },
      })
    );
    assert.equal(await countLogs(), 0);
    assert.equal((await copiesOf(id))[fragmentNode].deliveryRiderId, 1);

    // 2. Post-commit interruption before propagate finishes leaves raw in_flight; a restarted instance replays it cleanly.
    const crashErr = new Error('SIMULATED_POST_COMMIT_CRASH');
    const preCrashCoord = createTransactionCoordinator({
      config: { ...config, nodeId: fragmentNode },
      poolManager,
      replicationManager: { status: 'active', async replicateMutation() { throw crashErr; } },
      recoveryManager: {
        ...realRec,
        async updateStagedReason() { throw crashErr; },
      },
    });
    await assert.rejects(
      preCrashCoord.updateOrder(id, { deliveryRiderId: 222 }, { servingNode: fragmentNode }),
      (err) => err === crashErr
    );
    const [rawRows] = await poolManager.query(fragmentNode, 'SELECT status, reason FROM RecoveryLog WHERE order_id = ?', [id]);
    assert.deepEqual(rawRows.map((r) => [r.status, r.reason]), [['pending', 'in_flight']]);
    assert.equal((await copiesOf(id)).central.deliveryRiderId, 1);

    const restartedRec = createRecoveryManager({ config, poolManager, logger: quiet });
    const restartedCoord = createTransactionCoordinator({
      config,
      poolManager,
      replicationManager: replication,
      recoveryManager: restartedRec,
    });
    restartedRec.attachCoordinator(restartedCoord);
    const restartedReader = createReadRouter({ config, poolManager, catchUp: restartedRec.catchUpStatus });

    assert.equal((await restartedReader.getOrder(id)).freshness, 'catching-up');
    const restartReplay = await restartedRec.replayPendingOperations({ targetNode: 'central' });
    assert.equal(restartReplay.results[0].applied, 1);
    assert.equal((await copiesOf(id)).central.deliveryRiderId, 222);
    assert.equal((await restartedReader.getOrder(id)).freshness, 'current');

    // 3. Outbox settlement failure keeps pending entry durable, queues subsequent writes behind it, and reconciles on replay.
    const failSettleRec = {
      ...realRec,
      async settleStagedPending() { return false; },
    };
    const settleCoord = createTransactionCoordinator({
      config: { ...config, nodeId: fragmentNode },
      poolManager,
      replicationManager: replication,
      recoveryManager: failSettleRec,
    });
    const unsettled = await settleCoord.updateOrder(id, { deliveryRiderId: 333 }, { servingNode: fragmentNode });
    assert.equal(unsettled.replication.status, 'applied');
    assert.equal(unsettled.recovery.logged, true);
    assert.equal(unsettled.recovery.settled, false);

    const queued = await restartedCoord.updateOrder(id, { userId: 44 }, { servingNode: fragmentNode });
    assert.deepEqual(queued.replication, { status: 'pending', code: 'QUEUED_BEHIND_PENDING' });
    assert.equal(queued.recovery.logged, true);
    assert.equal((await restartedReader.getOrder(id)).freshness, 'catching-up');

    const finalReplay = await restartedRec.replayPendingOperations({ targetNode: 'central' });
    assert.equal(finalReplay.results[0].status, 'completed');
    assert.equal(finalReplay.results[0].alreadyApplied, 1);
    assert.equal(finalReplay.results[0].applied, 1);

    const converged = await copiesOf(id);
    assert.deepEqual(converged.central, converged[fragmentNode]);
    assert.equal(converged.central.userId, 44);
    assert.equal(converged.central.deliveryRiderId, 333);
    assert.equal((await restartedReader.getOrder(id)).freshness, 'current');

    // 4. Mid-transaction session loss / uncertain outcome never writes RecoveryLog or counts toward applied recovery.
    const countAppliedInStatus = async () => {
      const status = await restartedRec.getStatus();
      return status.logs.reduce(
        (sum, log) => sum + (log.counts || []).filter((c) => c.status === 'applied').reduce((a, c) => a + c.count, 0),
        0
      );
    };
    const appliedBeforeKill = await countAppliedInStatus();
    const lockName = `rr:order:${id}`;
    await assert.rejects(
      restartedCoord.updateOrder(id, { deliveryRiderId: 777 }, {
        servingNode: fragmentNode,
        hooks: {
          afterWrite: async () => {
            const [[holder]] = await poolManager.execute(fragmentNode, 'SELECT IS_USED_LOCK(?) AS holder', [lockName]);
            await poolManager.query(fragmentNode, `KILL ${Number(holder.holder)}`);
          },
        },
      })
    );
    assert.equal((await copiesOf(id))[fragmentNode].deliveryRiderId, 333);
    assert.equal((await copiesOf(id)).central.deliveryRiderId, 333);
    assert.equal(await countAppliedInStatus(), appliedBeforeKill);

    // 5. Unresolved stale conflicts are recorded as skipped_stale and never counted as applied recovery.
    await poolManager.execute('central', 'UPDATE Orders SET deliveryRiderId = 999 WHERE id = ?', [id]);
    const unresolved = await restartedRec.logMissedWrite({
      op: 'update',
      id,
      before: { ...converged.central },
      after: { ...converged.central, deliveryRiderId: 555, assignedColumns: ['deliveryRiderId'] },
      sourceNode: fragmentNode,
      targetNode: 'central',
    });
    const conflictReplay = await restartedRec.replayPendingOperations({ targetNode: 'central' });
    assert.equal(conflictReplay.results[0].applied, 0);
    assert.equal(conflictReplay.results[0].skippedStale, 1);
    assert.equal(await countAppliedInStatus(), appliedBeforeKill);
    const afterConflictStatus = await restartedRec.getStatus();
    assert.equal(
      afterConflictStatus.logs.find((l) => l.logNode === unresolved.logNode).counts.some((c) => c.status === 'skipped_stale'),
      true
    );
    assert.equal((await restartedReader.getOrder(id)).freshness, 'unverified');
  } finally {
    for (const node of ['central', 'odd', 'even']) {
      await poolManager.execute(node, 'DELETE FROM RecoveryLog WHERE order_id = ?', [id]).catch(() => {});
    }
  }
});

test('#17 live partial and REPLICATION_DIVERGED writes preserve target values and keep freshness unverified across restarts', async () => {
  const recovery = createRecoveryManager({ config, poolManager, logger: { log() {}, error() {} } });
  const fresh = createReadRouter({ config, poolManager, catchUp: recovery.catchUpStatus });
  const coord = createTransactionCoordinator({ config, poolManager, replicationManager: replication, recoveryManager: recovery });
  recovery.attachCoordinator(coord);

  const createdA = await coordinator.createOrder({
    orderNumber: `${PREFIX}${tag}-pdivA`,
    userId: 10,
    deliveryDate: '2026-12-01',
    deliveryRiderId: 100,
  });
  const createdB = await coordinator.createOrder({
    orderNumber: `${PREFIX}${tag}-pdivB`,
    userId: 10,
    deliveryDate: '2026-12-01',
    deliveryRiderId: 100,
  });
  const idA = createdA.order.id;
  const idB = createdB.order.id;
  const fragA = getRecordPlacement(idA).fragmentNode;
  const fragB = getRecordPlacement(idB).fragmentNode;

  try {
    // Deficiency 1 (central -> fragment): partial update with drifted non-assigned column (deliveryRiderId = 999).
    await poolManager.execute(fragA, 'UPDATE Orders SET deliveryRiderId = 999 WHERE id = ?', [idA]);
    const resA = await coord.updateOrder(idA, { userId: 22 }, { servingNode: 'central' });
    assert.equal(resA.replication.status, 'failed');
    assert.equal(resA.replication.code, 'REPLICATION_DIVERGED');
    assert.deepEqual(resA.replication.divergedColumns, ['deliveryRiderId']);
    assert.equal(resA.recovery.logged, true);
    assert.deepEqual((await recovery.catchUpStatus([fragA])).catchingUp, [fragA]);

    // Deficiency 2: replay classifies partial divergence as skipped_stale / partially_applied, never applied or current.
    const replayA = (await recovery.replayPendingOperations({ targetNode: fragA })).results[0];
    assert.equal(replayA.applied, 0);
    assert.equal(replayA.alreadyApplied, 0);
    assert.equal(replayA.partiallyApplied, 1);
    assert.equal((await copiesOf(idA))[fragA].deliveryRiderId, 999, 'target column must not be overwritten');
    assert.deepEqual((await recovery.catchUpStatus([fragA])).unverified, [fragA]);

    // Restarted peer RecoveryManager instance also reports unverified on both direct catchUpStatus and readRouter.
    const restartedRecovery = createRecoveryManager({ config: { ...config, nodeId: fragA }, poolManager, logger: { log() {}, error() {} } });
    const restartedReader = createReadRouter({ config: { ...config, nodeId: fragA }, poolManager, catchUp: restartedRecovery.catchUpStatus });
    assert.deepEqual((await restartedRecovery.catchUpStatus(['central', fragA])).unverified, ['central', fragA]);
    assert.equal((await restartedReader.getOrder(idA)).freshness, 'unverified');

    // Bidirectional check (fragment -> central): REPLICATION_DIVERGED when assigned column already matched on central.
    await poolManager.execute('central', 'UPDATE Orders SET userId = 22, deliveryRiderId = 888 WHERE id = ?', [idB]);
    const resB = await coord.updateOrder(idB, { userId: 22 }, { servingNode: fragB });
    assert.equal(resB.replication.status, 'failed');
    assert.equal(resB.replication.code, 'REPLICATION_DIVERGED');
    assert.equal((await fresh.getOrder(idB)).freshness, 'catching-up');
    const replayB = (await recovery.replayPendingOperations({ targetNode: 'central' })).results[0];
    assert.equal(replayB.applied, 0);
    assert.equal(replayB.alreadyApplied, 0);
    assert.equal(replayB.partiallyApplied, 1);
    assert.equal((await copiesOf(idB)).central.deliveryRiderId, 888);
    assert.equal((await restartedReader.getOrder(idB)).freshness, 'unverified');
  } finally {
    for (const id of [idA, idB]) {
      for (const node of ['central', 'odd', 'even']) {
        await poolManager.execute(node, 'DELETE FROM RecoveryLog WHERE order_id = ?', [id]).catch(() => {});
      }
    }
  }
});

test('#17 live opposite-direction pending catch-up and normal peer writes converge cleanly without false unverified', async () => {
  const recovery = createRecoveryManager({ config, poolManager, logger: { log() {}, error() {} } });
  const fresh = createReadRouter({ config, poolManager, catchUp: recovery.catchUpStatus });
  const coord = createTransactionCoordinator({ config, poolManager, replicationManager: replication, recoveryManager: recovery });
  recovery.attachCoordinator(coord);

  const created1 = await coordinator.createOrder({
    orderNumber: `${PREFIX}${tag}-rev3`,
    userId: 10,
    deliveryDate: '2026-12-01',
    deliveryRiderId: 100,
  });
  const created2 = await coordinator.createOrder({
    orderNumber: `${PREFIX}${tag}-rev4`,
    userId: 10,
    deliveryDate: '2026-12-01',
    deliveryRiderId: 100,
  });
  const id1 = created1.order.id;
  const id2 = created2.order.id;
  const frag1 = getRecordPlacement(id1).fragmentNode;
  const frag2 = getRecordPlacement(id2).fragmentNode;

  try {
    // Sunny Finding 3: W1 (central -> frag1, deliveryRiderId=200) fails & logs; then W2 updates deliveryDate='2026-12-10'
    // cleanly across both copies without logging; replaying W1 checks live sourceRow and settles cleanly as applied / current.
    const failOnceCoord = createTransactionCoordinator({
      config,
      poolManager,
      replicationManager: {
        status: 'active',
        async replicateMutation() {
          throw Object.assign(new Error('frag unreachable'), { code: 'ECONNREFUSED' });
        },
      },
      recoveryManager: recovery,
    });
    const w1 = await failOnceCoord.updateOrder(id1, { deliveryRiderId: 200 }, { servingNode: 'central' });
    assert.equal(w1.replication.status, 'failed');
    for (const node of ['central', frag1]) {
      await poolManager.execute(node, "UPDATE Orders SET deliveryDate = '2026-12-10' WHERE id = ?", [id1]);
    }

    const replay1 = (await recovery.replayPendingOperations({ targetNode: frag1 })).results[0];
    assert.equal(replay1.applied, 1);
    assert.equal(replay1.partiallyApplied, 0);
    assert.equal(replay1.skippedStale, 0);
    const copies1 = await copiesOf(id1);
    assert.deepEqual(copies1.central, copies1[frag1]);
    assert.equal(copies1[frag1].deliveryDate, '2026-12-10');
    assert.equal((await fresh.getOrder(id1)).freshness, 'current');
    assert.deepEqual((await recovery.catchUpStatus(['central', frag1])).unverified, []);

    // Sunny Finding 4: W1 (frag2 -> central, deliveryRiderId=999) is pending in RecoveryLog;
    // when another coordinator path commits W2 (central -> frag2, userId=22) directly against live MySQL,
    // pendingColumnsFor explains deliveryRiderId so W2 reports applied (not REPLICATION_DIVERGED),
    // preserves frag2.deliveryRiderId=999, central stays catching-up until W1 replays, then both converge cleanly.
    const w1Pending = await failOnceCoord.updateOrder(id2, { deliveryRiderId: 999 }, { servingNode: frag2 });
    assert.equal(w1Pending.replication.status, 'failed');
    assert.equal((await fresh.getOrder(id2)).freshness, 'catching-up');

    const unqueuedCentralCoord = createTransactionCoordinator({
      config,
      poolManager,
      replicationManager: replication,
      recoveryManager: {
        ...recovery,
        async hasPendingFor() {
          return false;
        },
      },
    });
    const w2Central = await unqueuedCentralCoord.updateOrder(id2, { userId: 22 }, { servingNode: 'central' });
    assert.equal(w2Central.replication.status, 'applied');
    assert.equal(w2Central.recovery, undefined);
    assert.equal((await copiesOf(id2))[frag2].deliveryRiderId, 999);
    assert.equal((await copiesOf(id2))[frag2].userId, 22);
    assert.equal((await fresh.getOrder(id2)).freshness, 'catching-up');

    const replay2 = (await recovery.replayPendingOperations({ targetNode: 'central' })).results[0];
    assert.equal(replay2.applied, 1);
    assert.equal(replay2.partiallyApplied, 0);
    const replay2Again = (await recovery.replayPendingOperations({ targetNode: 'central' })).results[0];
    assert.equal(replay2Again.applied, 0);
    assert.equal(replay2Again.alreadyHandled, 0);
    const copies2 = await copiesOf(id2);
    assert.deepEqual(copies2.central, copies2[frag2]);
    assert.equal(copies2.central.userId, 22);
    assert.equal(copies2.central.deliveryRiderId, 999);
    const restartedPeer = createRecoveryManager({ config: { ...config, nodeId: frag2 }, poolManager, logger: { log() {}, error() {} } });
    assert.deepEqual(await restartedPeer.catchUpStatus(['central', frag2]), { catchingUp: [], unverified: [] });
  } finally {
    for (const id of [id1, id2]) {
      for (const node of ['central', 'odd', 'even']) {
        await poolManager.execute(node, 'DELETE FROM RecoveryLog WHERE order_id = ?', [id]).catch(() => {});
      }
    }
  }
});

test('#17 live transactional outbox staging failure rolls back Orders write so non-staged gaps never commit', async () => {
  const failingRecovery = {
    ...createRecoveryManager({ config, poolManager, logger: { log() {}, error() {} } }),
    async stagePendingInTx() {
      throw Object.assign(new Error('OUTBOX_STAGE_DENIED'), { code: 'ER_TABLEACCESS_DENIED_ERROR' });
    },
  };
  const guardedCoord = createTransactionCoordinator({
    config,
    poolManager,
    replicationManager: replication,
    recoveryManager: failingRecovery,
  });
  const created = await coordinator.createOrder({
    orderNumber: `${PREFIX}${tag}-outbox-rollback`,
    userId: 10,
    deliveryDate: '2026-12-01',
    deliveryRiderId: 100,
  });
  const { id } = created.order;

  await assert.rejects(
    guardedCoord.updateOrder(id, { deliveryRiderId: 555 }, { servingNode: 'central' }),
    { code: 'ER_TABLEACCESS_DENIED_ERROR' }
  );
  const copies = await copiesOf(id);
  assert.equal(copies.central.deliveryRiderId, 100, 'Orders write must roll back if outbox staging fails');
  assert.deepEqual(copies.central, copies[getRecordPlacement(id).fragmentNode]);
});
