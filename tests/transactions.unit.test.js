'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createTransactionCoordinator,
  lockNamesFor,
  resolveWriteNode,
  MAX_ATTEMPTS,
} = require('../src/transactions');
const { getRecordPlacement } = require('../src/db');
const { HttpError, mapToHttpError } = require('../src/http/errors');

/**
 * In-memory three-node cluster that mimics the subset of mysql2 connection
 * behaviour the coordinator uses. Every statement is recorded in `events`
 * so tests can assert ordering (lock -> tx -> commit -> replicate -> unlock).
 */
function createFakeCluster({ rows = [], inject = {}, allocatorNextId } = {}) {
  const data = {
    central: new Map(),
    odd: new Map(),
    even: new Map(),
  };
  for (const row of rows) {
    data.central.set(row.id, { ...row });
    data[row.id % 2 === 1 ? 'odd' : 'even'].set(row.id, { ...row });
  }
  // OrderIdAllocator exists on central only, seeded like sql/04 (MAX(id)+1) unless
  // a test overrides it. `null` simulates a Node 1 that was never migrated.
  const allocator = {
    central:
      allocatorNextId !== undefined
        ? allocatorNextId
        : rows.reduce((max, r) => Math.max(max, r.id), 0) + 1,
  };
  const events = [];
  const heldLocks = new Set();
  const fragmentLocks = { odd: new Set(), even: new Set() };
  const openConnections = { central: 0, odd: 0, even: 0 };
  const maxOpenConnections = { central: 0, odd: 0, even: 0 };
  let connSeq = 0;

  function makeConnection(node) {
    connSeq += 1;
    const connId = connSeq;
    let pending = null; // uncommitted copy of this node's rows
    let pendingNextId; // uncommitted allocator value (central only)
    let open = true;
    openConnections[node] += 1;
    maxOpenConnections[node] = Math.max(maxOpenConnections[node], openConnections[node]);
    const close = () => {
      if (open) {
        open = false;
        openConnections[node] -= 1;
      }
    };

    const table = () => pending || data[node];

    function fail(stage, sql, params) {
      const hook = inject[stage];
      if (typeof hook === 'function') {
        const err = hook({ node, sql, params, events });
        if (err) {
          throw err;
        }
      }
    }

    function handle(sql, params = []) {
      // `inject.statement` simulates a node dying mid-write: any statement on it fails.
      const down = inject.statement ? inject.statement({ node, sql, params }) : null;
      if (down) {
        throw down;
      }
      // Central locks keep the bare `lock:`/`unlock:` events and `heldLocks`;
      // fragment locks are node-prefixed (`odd:lock:...`) and tracked per node.
      if (sql.startsWith('SELECT GET_LOCK')) {
        const central = node === 'central';
        events.push(central ? `lock:${params[0]}` : `${node}:lock:${params[0]}`);
        fail('getLock', sql, params);
        const result = central ? inject.lockResult : inject.fragmentLockResult;
        const granted = result ? result(params[0]) : 1;
        if (granted === 1) (central ? heldLocks : fragmentLocks[node]).add(params[0]);
        return [[{ granted }]];
      }
      if (sql.startsWith('SELECT RELEASE_LOCK')) {
        const central = node === 'central';
        events.push(central ? `unlock:${params[0]}` : `${node}:unlock:${params[0]}`);
        (central ? heldLocks : fragmentLocks[node]).delete(params[0]);
        return [[{ released: 1 }]];
      }
      if (sql.startsWith('SET TRANSACTION ISOLATION LEVEL')) {
        events.push(`${node}:iso:${sql.replace('SET TRANSACTION ISOLATION LEVEL ', '')}`);
        return [[]];
      }
      if (sql.startsWith('SET SESSION innodb_lock_wait_timeout')) {
        return [[]];
      }
      if (sql.startsWith('SELECT `id`')) {
        events.push(`${node}:select${sql.endsWith('FOR UPDATE') ? ':forUpdate' : ''}`);
        const row = table().get(params[0]);
        return [row ? [{ ...row }] : []];
      }
      if (sql.startsWith('SELECT id FROM Orders WHERE orderNumber')) {
        const [orderNumber, excludeId] = params;
        const hit = [...table().values()].find(
          (r) =>
            r.orderNumber.toLowerCase() === String(orderNumber).toLowerCase() && r.id !== excludeId
        );
        return [hit ? [{ id: hit.id }] : []];
      }
      if (sql.startsWith('SELECT nextId FROM OrderIdAllocator')) {
        events.push(`${node}:alloc:read`);
        const current = pending ? pendingNextId : allocator[node];
        if (node !== 'central' || current === null || current === undefined) {
          throw dbError('ER_NO_SUCH_TABLE', "Table 'OrderIdAllocator' doesn't exist");
        }
        return [[{ nextId: current }]];
      }
      if (sql.startsWith('UPDATE OrderIdAllocator SET nextId')) {
        fail('write', sql, params);
        events.push(`${node}:alloc:set:${params[0]}`);
        pendingNextId = params[0];
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('SELECT id FROM Orders ORDER BY id DESC')) {
        const ids = [...table().keys()];
        return [ids.length ? [{ id: Math.max(...ids) }] : []];
      }
      if (sql.startsWith('INSERT INTO Orders')) {
        fail('write', sql, params);
        events.push(`${node}:insert:${params[0]}`);
        const [id, orderNumber, userId, deliveryDate, deliveryRiderId] = params;
        table().set(id, { id, orderNumber, userId, deliveryDate, deliveryRiderId });
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('UPDATE Orders SET')) {
        fail('write', sql, params);
        const id = params.at(-1);
        events.push(`${node}:update:${id}`);
        const columns = [...sql.matchAll(/`(\w+)` = \?/g)].map((m) => m[1]);
        const row = { ...table().get(id) };
        columns.forEach((c, i) => {
          row[c] = params[i];
        });
        table().set(id, row);
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('DELETE FROM Orders')) {
        fail('write', sql, params);
        events.push(`${node}:delete:${params[0]}`);
        table().delete(params[0]);
        return [{ affectedRows: 1 }];
      }
      throw new Error(`Unexpected SQL in fake cluster: ${sql}`);
    }

    return {
      connId,
      async query(sql, params) {
        return handle(typeof sql === 'string' ? sql : sql.sql, params);
      },
      async execute(sql, params) {
        return handle(typeof sql === 'string' ? sql : sql.sql, params);
      },
      async beginTransaction() {
        events.push(`${node}:begin`);
        pending = new Map([...data[node]].map(([k, v]) => [k, { ...v }]));
        pendingNextId = allocator[node];
      },
      async commit() {
        fail('commit', 'COMMIT', []);
        events.push(`${node}:commit`);
        data[node] = pending;
        if (pendingNextId !== undefined) allocator[node] = pendingNextId;
        pending = null;
      },
      async rollback() {
        events.push(`${node}:rollback`);
        pending = null;
        pendingNextId = undefined;
      },
      release() {
        events.push(`${node}:release`);
        close();
      },
      destroy() {
        events.push(`${node}:destroy`);
        close();
        if (node === 'central') heldLocks.clear();
        else fragmentLocks[node].clear();
      },
    };
  }

  const poolManager = {
    nodeIds: ['central', 'odd', 'even'],
    async acquireConnection(node) {
      if (inject.acquire) {
        const err = inject.acquire(node);
        if (err) throw err;
      }
      return makeConnection(node);
    },
    secrets: () => ['unit-secret-pw'],
  };

  return { poolManager, data, allocator, events, heldLocks, fragmentLocks, openConnections, maxOpenConnections };
}

function makeConfig(overrides = {}) {
  return {
    env: 'test',
    nodeId: 'central',
    transactions: { isolationLevel: 'READ COMMITTED', lockTimeoutS: 5 },
    ...overrides,
  };
}

function makeReplication(cluster, behaviour = {}) {
  const calls = [];
  return {
    calls,
    status: behaviour.status || 'active',
    async replicateMutation(mutation) {
      calls.push({ mutation, locksHeld: [...cluster.heldLocks] });
      cluster.events.push(`replicate:${mutation.op}:${mutation.id}:${mutation.sourceNode}`);
      if (behaviour.throws) {
        throw behaviour.throws;
      }
      return { targetNode: mutation.sourceNode === 'central' ? 'odd' : 'central' };
    },
  };
}

function dbError(code, message = 'simulated') {
  const err = new Error(`${message} unit-secret-pw`);
  err.code = code;
  return err;
}

const ROW_7 = Object.freeze({
  id: 7,
  orderNumber: 'ORD-7',
  userId: 10,
  deliveryDate: '2026-01-07',
  deliveryRiderId: 70,
});
const ROW_8 = Object.freeze({
  id: 8,
  orderNumber: 'ORD-8',
  userId: 11,
  deliveryDate: '2026-01-08',
  deliveryRiderId: 80,
});

test('resolveWriteNode: creates and orderNumber changes go to central; others write the local copy when held', () => {
  const odd = getRecordPlacement(7);
  const even = getRecordPlacement(8);

  for (const serving of ['central', 'odd', 'even']) {
    assert.equal(resolveWriteNode(serving, null, 'create', { orderNumber: 'X' }), 'central');
    assert.equal(resolveWriteNode(serving, odd, 'update', { orderNumber: 'X' }), 'central');
  }

  const matrix = [
    // [servingNode, placement, expected write node]
    ['central', odd, 'central'],
    ['central', even, 'central'],
    ['odd', odd, 'odd'],
    ['odd', even, 'central'],
    ['even', even, 'even'],
    ['even', odd, 'central'],
  ];
  for (const [serving, placement, expected] of matrix) {
    assert.equal(resolveWriteNode(serving, placement, 'update', { userId: 1 }), expected);
    assert.equal(resolveWriteNode(serving, placement, 'delete'), expected);
  }

  assert.throws(() => resolveWriteNode('nowhere', odd, 'update'), TypeError);
  assert.throws(() => resolveWriteNode('odd', odd, 'merge'), TypeError);
});

test('lockNamesFor: sorted global order, <= 64 chars, case-insensitive orderNumber hashing', () => {
  const longNumber = 'N'.repeat(50);
  const create = lockNamesFor('create', null, { orderNumber: longNumber });
  assert.equal(create[0], 'rr:alloc');
  assert.match(create[1], /^rr:on:[0-9a-f]{40}$/);
  assert.deepEqual([...create], [...create].sort());

  const update = lockNamesFor('update', 2147483647, { orderNumber: longNumber, userId: 1 });
  assert.deepEqual([...update], [...update].sort());
  assert.ok(update.includes('rr:order:2147483647'));
  for (const name of [...create, ...update]) {
    assert.ok(name.length <= 64, `${name} exceeds MySQL lock-name limit`);
  }

  assert.deepEqual(lockNamesFor('update', 5, { userId: 1 }), ['rr:order:5']);
  assert.deepEqual(lockNamesFor('delete', 5), ['rr:order:5']);
  assert.deepEqual(
    lockNamesFor('create', null, { orderNumber: 'abc' }),
    lockNamesFor('create', null, { orderNumber: 'ABC' })
  );
  assert.throws(() => lockNamesFor('update', 0, {}), /Invalid orderId/);
});

test('updateOrder: strict 2PL over the lock set — central then fragment lock, tx on the fragment lock session, replicate under both, unlock in reverse', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7] });
  const replication = makeReplication(cluster);
  const coordinator = createTransactionCoordinator({
    config: makeConfig({ nodeId: 'odd' }),
    poolManager: cluster.poolManager,
    replicationManager: replication,
  });

  const result = await coordinator.updateOrder(7, { deliveryRiderId: 99 });

  assert.deepEqual(cluster.events, [
    'lock:rr:order:7',
    'odd:lock:rr:order:7',
    'odd:iso:READ COMMITTED',
    'odd:begin',
    'odd:select:forUpdate',
    'odd:update:7',
    'odd:select',
    'odd:commit',
    'replicate:update:7:odd',
    'odd:unlock:rr:order:7',
    'odd:release',
    'unlock:rr:order:7',
    'central:release',
  ]);
  assert.equal(cluster.maxOpenConnections.odd, 1, 'fragment lock and transaction share one fragment session');
  assert.deepEqual(result.meta.coordination, { mode: 'normal', lockNodes: ['central', 'odd'] });
  assert.equal(result.order.deliveryRiderId, 99);
  assert.equal(result.before.deliveryRiderId, 70);
  assert.equal(result.meta.writeNode, 'odd');
  assert.equal(result.meta.isolationLevel, 'READ COMMITTED');
  assert.equal(result.meta.attempts, 1);
  assert.ok(result.meta.lockWaitMs >= 0 && result.meta.txMs >= 0);
  assert.deepEqual(result.replication, { status: 'applied', targetNode: 'central' });

  assert.equal(replication.calls.length, 1);
  const [{ mutation, locksHeld }] = replication.calls;
  assert.deepEqual(locksHeld, ['rr:order:7'], 'replication must run while the global lock is held');
  assert.equal(mutation.op, 'update');
  assert.equal(mutation.sourceNode, 'odd');
  assert.deepEqual(mutation.before, ROW_7);
  assert.equal(mutation.after.deliveryRiderId, 99);
  assert.deepEqual(mutation.assignedColumns, ['deliveryRiderId']);
  assert.ok(!Number.isNaN(Date.parse(mutation.committedAt)));

  // The local fragment changed; the central copy is left for replication (Role C).
  assert.equal(cluster.data.odd.get(7).deliveryRiderId, 99);
  assert.equal(cluster.data.central.get(7).deliveryRiderId, 70);
  assert.equal(cluster.heldLocks.size, 0);
});

test('updateOrder: per-call isolation level override is validated and applied', async () => {
  const cluster = createFakeCluster({ rows: [ROW_8] });
  const coordinator = createTransactionCoordinator({
    config: makeConfig(),
    poolManager: cluster.poolManager,
  });

  const result = await coordinator.updateOrder(8, { userId: 5 }, { isolationLevel: 'serializable' });
  assert.equal(result.meta.isolationLevel, 'SERIALIZABLE');
  assert.ok(cluster.events.includes('central:iso:SERIALIZABLE'));

  await assert.rejects(
    coordinator.updateOrder(8, { userId: 5 }, { isolationLevel: 'SNAPSHOT' }),
    (err) => err.code === 'INVALID_ISOLATION_LEVEL'
  );
});

test('global lock: timeout -> 409 LOCK_TIMEOUT and NULL -> 503, without starting a local transaction', async () => {
  for (const [lockResult, status, code] of [
    [0, 409, 'LOCK_TIMEOUT'],
    [null, 503, 'DB_UNAVAILABLE'],
  ]) {
    const cluster = createFakeCluster({ rows: [ROW_7], inject: { lockResult: () => lockResult } });
    const coordinator = createTransactionCoordinator({
      config: makeConfig(),
      poolManager: cluster.poolManager,
    });
    await assert.rejects(coordinator.updateOrder(7, { userId: 1 }), (err) => {
      assert.ok(err instanceof HttpError);
      assert.equal(err.status, status);
      assert.equal(err.code, code);
      return true;
    });
    assert.equal(cluster.events.some((e) => e.endsWith(':begin')), false);
    assert.equal(cluster.events.some((e) => e.startsWith('unlock:')), false);
  }
});

test('global lock: every lock node unreachable maps to 503 without leaking secrets', async () => {
  const cluster = createFakeCluster({
    rows: [ROW_7],
    inject: { acquire: () => dbError('ECONNREFUSED', 'connect failed') },
  });
  const coordinator = createTransactionCoordinator({
    config: makeConfig(),
    poolManager: cluster.poolManager,
  });
  const err = await coordinator.deleteOrder(7).catch((e) => e);
  const mapped = mapToHttpError(err);
  assert.equal(mapped.status, 503);
  assert.equal(mapped.code, 'DB_UNAVAILABLE');
  assert.equal(JSON.stringify(mapped.toResponseBody()).includes('unit-secret-pw'), false);
});

test('global locks are released in reverse order even when the local transaction fails', async () => {
  const cluster = createFakeCluster({
    rows: [ROW_7],
    inject: { write: () => dbError('ER_BAD_NULL_ERROR', 'write failed') },
  });
  const replication = makeReplication(cluster);
  const coordinator = createTransactionCoordinator({
    config: makeConfig(),
    poolManager: cluster.poolManager,
    replicationManager: replication,
  });

  const err = await coordinator.updateOrder(7, { orderNumber: 'NEW-7' }).catch((e) => e);
  assert.equal(err.outcome, 'ROLLED_BACK');
  assert.equal(mapToHttpError(err).status, 500);

  const lockEvents = cluster.events.filter((e) => e.startsWith('lock:') || e.startsWith('unlock:'));
  const acquired = lockEvents.filter((e) => e.startsWith('lock:')).map((e) => e.slice(5));
  const released = lockEvents.filter((e) => e.startsWith('unlock:')).map((e) => e.slice(7));
  assert.deepEqual(acquired, [...acquired].sort());
  assert.deepEqual(released, [...acquired].reverse());
  assert.equal(cluster.heldLocks.size, 0);
  assert.equal(replication.calls.length, 0, 'a rolled-back write must not be replicated');
  assert.equal(cluster.data.central.get(7).orderNumber, 'ORD-7');
});

test('missing rows return 404 without writing or replicating', async () => {
  const cluster = createFakeCluster({ rows: [] });
  const replication = makeReplication(cluster);
  const coordinator = createTransactionCoordinator({
    config: makeConfig(),
    poolManager: cluster.poolManager,
    replicationManager: replication,
  });

  for (const op of [() => coordinator.updateOrder(7, { userId: 1 }), () => coordinator.deleteOrder(7)]) {
    await assert.rejects(op(), (err) => err instanceof HttpError && err.status === 404);
  }
  assert.equal(cluster.events.some((e) => /:(update|delete):/.test(e)), false);
  assert.equal(replication.calls.length, 0);
  assert.equal(cluster.heldLocks.size, 0);
});

test('retry policy: rolled-back deadlocks are retried with bounded attempts', async () => {
  let failures = 1;
  const cluster = createFakeCluster({
    rows: [ROW_8],
    inject: {
      write: () => (failures-- > 0 ? dbError('ER_LOCK_DEADLOCK', 'Deadlock found') : null),
    },
  });
  const coordinator = createTransactionCoordinator({
    config: makeConfig(),
    poolManager: cluster.poolManager,
  });

  const result = await coordinator.updateOrder(8, { userId: 3 });
  assert.equal(result.meta.attempts, 2);
  assert.equal(cluster.events.filter((e) => e === 'central:begin').length, 2);
  assert.equal(cluster.events.filter((e) => e === 'central:rollback').length, 1);
  assert.equal(cluster.data.central.get(8).userId, 3);

  // Persistent lock-wait timeouts stop after MAX_ATTEMPTS and surface as 409.
  const stuck = createFakeCluster({
    rows: [ROW_8],
    inject: { write: () => dbError('ER_LOCK_WAIT_TIMEOUT', 'Lock wait timeout') },
  });
  const stuckCoordinator = createTransactionCoordinator({
    config: makeConfig(),
    poolManager: stuck.poolManager,
  });
  const err = await stuckCoordinator.updateOrder(8, { userId: 3 }).catch((e) => e);
  assert.equal(err.code, 'ER_LOCK_WAIT_TIMEOUT');
  assert.equal(err.outcome, 'ROLLED_BACK');
  assert.equal(stuck.events.filter((e) => e === 'central:begin').length, MAX_ATTEMPTS);
  const mapped = mapToHttpError(err);
  assert.equal(mapped.status, 409);
  assert.equal(mapped.code, 'CONFLICT');
  assert.equal(stuck.heldLocks.size, 0);
});

test('retry policy: an uncertain commit is never retried and never replicated', async () => {
  const cluster = createFakeCluster({
    rows: [ROW_8],
    inject: { commit: () => dbError('PROTOCOL_CONNECTION_LOST', 'connection lost') },
  });
  const replication = makeReplication(cluster);
  const coordinator = createTransactionCoordinator({
    config: makeConfig(),
    poolManager: cluster.poolManager,
    replicationManager: replication,
  });

  const err = await coordinator.updateOrder(8, { userId: 3 }).catch((e) => e);
  assert.equal(err.outcome, 'UNCERTAIN_COMMIT');
  assert.equal(cluster.events.filter((e) => e === 'central:begin').length, 1);
  assert.equal(replication.calls.length, 0);
  assert.equal(mapToHttpError(err).code, 'UNCERTAIN_COMMIT');
  assert.equal(cluster.heldLocks.size, 0);
});

test('replication outcome: provisional -> pending, failure keeps the commit and reports a safe code', async () => {
  const provisional = createFakeCluster({ rows: [ROW_7] });
  const pending = await createTransactionCoordinator({
    config: makeConfig(),
    poolManager: provisional.poolManager,
    replicationManager: { status: 'provisional', replicateMutation: () => assert.fail('must not call') },
  }).updateOrder(7, { userId: 2 });
  assert.deepEqual(pending.replication, { status: 'pending' });

  const noManager = createFakeCluster({ rows: [ROW_7] });
  const none = await createTransactionCoordinator({
    config: makeConfig(),
    poolManager: noManager.poolManager,
  }).deleteOrder(7);
  assert.deepEqual(none.replication, { status: 'pending' });

  for (const [thrown, expectedCode] of [
    [Object.assign(new Error('peer down'), { code: 'ECONNREFUSED' }), 'ECONNREFUSED'],
    [Object.assign(new Error('x'), { code: 'bad code; DROP TABLE' }), 'REPLICATION_FAILED'],
    [new Error('no code'), 'REPLICATION_FAILED'],
  ]) {
    const cluster = createFakeCluster({ rows: [ROW_7] });
    const result = await createTransactionCoordinator({
      config: makeConfig(),
      poolManager: cluster.poolManager,
      replicationManager: makeReplication(cluster, { throws: thrown }),
    }).updateOrder(7, { userId: 4 });
    assert.deepEqual(result.replication, { status: 'failed', code: expectedCode });
    assert.equal(result.order.userId, 4, 'the committed write must still be reported');
    assert.equal(cluster.data.central.get(7).userId, 4);
    assert.equal(cluster.heldLocks.size, 0);
  }
});

test('createOrder: allocates MAX(id)+1 on central under rr:alloc + orderNumber locks', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7, ROW_8] });
  const replication = makeReplication(cluster);
  const coordinator = createTransactionCoordinator({
    config: makeConfig({ nodeId: 'even' }),
    poolManager: cluster.poolManager,
    replicationManager: replication,
  });

  const fields = { orderNumber: 'NEW-1', userId: 1, deliveryDate: '2026-12-15', deliveryRiderId: 2 };
  const result = await coordinator.createOrder(fields);

  assert.equal(result.order.id, 9);
  assert.equal(result.meta.writeNode, 'central');
  assert.equal(result.placement.fragmentNode, 'odd');
  assert.deepEqual(cluster.data.central.get(9), { id: 9, ...fields });
  assert.equal(cluster.data.odd.has(9), false, 'fragment copy is Role C\'s replication job');

  const locks = cluster.events.filter((e) => e.startsWith('lock:'));
  assert.equal(locks.length, 2);
  assert.equal(locks[0], 'lock:rr:alloc');
  assert.match(locks[1], /^lock:rr:on:/);
  assert.equal(replication.calls[0].mutation.op, 'insert');
  assert.equal(replication.calls[0].mutation.before, null);
  assert.equal(replication.calls[0].locksHeld.length, 2);
});

test('createOrder and orderNumber updates: duplicates -> 409 CONFLICT with nothing written', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7, ROW_8] });
  const replication = makeReplication(cluster);
  const coordinator = createTransactionCoordinator({
    config: makeConfig({ nodeId: 'odd' }),
    poolManager: cluster.poolManager,
    replicationManager: replication,
  });

  await assert.rejects(
    coordinator.createOrder({
      orderNumber: 'ord-7',
      userId: 1,
      deliveryDate: '2026-12-15',
      deliveryRiderId: 2,
    }),
    (err) => err instanceof HttpError && err.status === 409 && err.code === 'CONFLICT'
  );
  await assert.rejects(
    coordinator.updateOrder(7, { orderNumber: 'ORD-8' }),
    (err) => err instanceof HttpError && err.status === 409
  );

  // Renaming to its own current orderNumber is not a conflict, and goes through central.
  const same = await coordinator.updateOrder(7, { orderNumber: 'ORD-7' });
  assert.equal(same.meta.writeNode, 'central');

  assert.equal(cluster.events.some((e) => e.includes(':insert:')), false);
  assert.equal(cluster.data.central.size, 2);
  assert.equal(replication.calls.length, 1);
  assert.equal(cluster.heldLocks.size, 0);
});

test('createOrder: an empty table starts global IDs at 1', async () => {
  const cluster = createFakeCluster({ rows: [] });
  const result = await createTransactionCoordinator({
    config: makeConfig(),
    poolManager: cluster.poolManager,
  }).createOrder({ orderNumber: 'FIRST', userId: 1, deliveryDate: '2026-01-01', deliveryRiderId: 1 });
  assert.equal(result.order.id, 1);
});

const NEW_ORDER = Object.freeze({ userId: 3, deliveryDate: '2026-12-20', deliveryRiderId: 4 });

/**
 * Applies a replication/recovery mutation the way docs/CONCURRENCY_DESIGN.md §3.4
 * requires of Roles C and D: keyed by id; insert upserts; update only touches an
 * existing row (never resurrects); deleting a missing row is a no-op.
 */
function applyDelayedMutation(cluster, nodeKey, mutation) {
  const table = cluster.data[nodeKey];
  if (mutation.op === 'delete') {
    table.delete(mutation.id);
  } else if (mutation.op === 'update') {
    if (table.has(mutation.id)) table.set(mutation.id, { ...mutation.after });
  } else {
    table.set(mutation.id, { ...mutation.after });
  }
}

test('order identity: deleting the highest id never lets the next create reuse it', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7, ROW_8] });
  const coordinator = createTransactionCoordinator({ config: makeConfig(), poolManager: cluster.poolManager });

  const first = await coordinator.createOrder({ orderNumber: 'ID-A', ...NEW_ORDER });
  assert.equal(first.order.id, 9);
  await coordinator.deleteOrder(9);
  assert.equal(cluster.data.central.has(9), false, 'id 9 was the highest and is now deleted');

  const second = await coordinator.createOrder({ orderNumber: 'ID-B', ...NEW_ORDER });
  assert.equal(second.order.id, 10, 'MAX(id)+1 would have reused 9; the high-water mark must not');
  assert.equal(second.placement.fragmentNode, 'even');
  assert.equal(cluster.allocator.central, 11);
});

test('order identity: a delayed delete/update for a deleted order cannot touch the new order', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7, ROW_8] });
  const replication = makeReplication(cluster);
  const coordinator = createTransactionCoordinator({
    config: makeConfig(),
    poolManager: cluster.poolManager,
    replicationManager: replication,
  });

  await coordinator.createOrder({ orderNumber: 'OLD-9', ...NEW_ORDER });
  await coordinator.updateOrder(9, { deliveryRiderId: 99 });
  await coordinator.deleteOrder(9);
  const fresh = await coordinator.createOrder({ orderNumber: 'NEW-10', ...NEW_ORDER });
  const freshRow = { ...cluster.data.central.get(fresh.order.id) };

  // Replay every captured event for the old order late, on both of its copies.
  const staleEvents = replication.calls.map((c) => c.mutation).filter((m) => m.id === 9);
  assert.deepEqual(staleEvents.map((m) => m.op), ['insert', 'update', 'delete']);
  for (const nodeKey of ['central', 'odd']) {
    for (const mutation of [staleEvents[2], staleEvents[1]]) {
      applyDelayedMutation(cluster, nodeKey, mutation);
    }
  }

  assert.notEqual(fresh.order.id, 9);
  assert.deepEqual(cluster.data.central.get(fresh.order.id), freshRow, 'new order is untouched');
  assert.equal(cluster.data.central.has(9), false, 'a late update must not resurrect the deleted order');
});

test('order identity: a high-water mark seeded behind MAX(id) self-corrects', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7, ROW_8], allocatorNextId: 3 });
  const result = await createTransactionCoordinator({
    config: makeConfig(),
    poolManager: cluster.poolManager,
  }).createOrder({ orderNumber: 'BEHIND', ...NEW_ORDER });
  assert.equal(result.order.id, 9);
  assert.equal(cluster.allocator.central, 10);
});

test('order identity: a rolled-back create consumes no id and leaves the mark unchanged', async () => {
  let failInsert = true;
  const cluster = createFakeCluster({
    rows: [ROW_7, ROW_8],
    inject: {
      write: ({ sql }) =>
        failInsert && sql.startsWith('INSERT INTO Orders') ? dbError('ER_DATA_TOO_LONG') : null,
    },
  });
  const coordinator = createTransactionCoordinator({ config: makeConfig(), poolManager: cluster.poolManager });

  await assert.rejects(coordinator.createOrder({ orderNumber: 'ROLLBACK', ...NEW_ORDER }));
  assert.ok(cluster.events.includes('central:alloc:set:10'), 'the mark was advanced inside the tx');
  assert.ok(cluster.events.includes('central:rollback'));
  assert.equal(cluster.allocator.central, 9, 'rollback restores the mark with the row');
  assert.equal(cluster.data.central.has(9), false);
  assert.equal(cluster.heldLocks.size, 0);

  failInsert = false;
  const retried = await coordinator.createOrder({ orderNumber: 'ROLLBACK', ...NEW_ORDER });
  assert.equal(retried.order.id, 9);
});

test('order identity: a duplicate orderNumber is rejected before the mark moves', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7, ROW_8] });
  const coordinator = createTransactionCoordinator({ config: makeConfig(), poolManager: cluster.poolManager });
  await assert.rejects(
    coordinator.createOrder({ orderNumber: 'ORD-8', ...NEW_ORDER }),
    (err) => err.status === 409 && err.code === 'CONFLICT'
  );
  assert.equal(cluster.events.some((e) => e.includes(':alloc:')), false);
  assert.equal(cluster.allocator.central, 9);
});

test('order identity: concurrent creates get unique ids on the right odd/even fragment', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7, ROW_8] });
  const coordinator = createTransactionCoordinator({ config: makeConfig(), poolManager: cluster.poolManager });
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) => coordinator.createOrder({ orderNumber: `C-${i}`, ...NEW_ORDER }))
  );
  const ids = results.map((r) => r.order.id).sort((a, b) => a - b);
  assert.deepEqual(ids, [9, 10, 11, 12, 13, 14]);
  for (const r of results) {
    assert.equal(r.placement.fragmentNode, r.order.id % 2 === 1 ? 'odd' : 'even');
    assert.deepEqual(cluster.data.central.get(r.order.id), { id: r.order.id, ...r.order });
  }
});

test('order identity: an unmigrated Node 1 fails creates with 503 ID_ALLOCATOR_MISSING, writing nothing', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7], allocatorNextId: null });
  await assert.rejects(
    createTransactionCoordinator({ config: makeConfig(), poolManager: cluster.poolManager }).createOrder({
      orderNumber: 'NOPE',
      ...NEW_ORDER,
    }),
    (err) => err.status === 503 && err.code === 'ID_ALLOCATOR_MISSING'
  );
  assert.equal(cluster.events.some((e) => e.includes(':insert:')), false);
  assert.equal(cluster.heldLocks.size, 0);
});

test('order identity: ids past the INT range fail with 503 ID_SPACE_EXHAUSTED', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7], allocatorNextId: 2147483648 });
  await assert.rejects(
    createTransactionCoordinator({ config: makeConfig(), poolManager: cluster.poolManager }).createOrder({
      orderNumber: 'FULL',
      ...NEW_ORDER,
    }),
    (err) => err.status === 503 && err.code === 'ID_SPACE_EXHAUSTED'
  );
});

test('updateOrder rejects an empty patch before acquiring any lock', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7] });
  const coordinator = createTransactionCoordinator({
    config: makeConfig(),
    poolManager: cluster.poolManager,
  });
  await assert.rejects(
    coordinator.updateOrder(7, {}),
    (err) => err instanceof HttpError && err.status === 400
  );
  await assert.rejects(
    coordinator.updateOrder(7, { id: 9 }),
    (err) => err instanceof HttpError && err.status === 400
  );
  assert.deepEqual(cluster.events, []);
});

test('afterWrite hook runs inside the open transaction in test, and is ignored in production', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7] });
  const seen = [];
  await createTransactionCoordinator({
    config: makeConfig(),
    poolManager: cluster.poolManager,
  }).updateOrder(7, { userId: 2 }, {
    hooks: {
      afterWrite: (ctx) => {
        seen.push(ctx);
        assert.equal(cluster.events.at(-1), 'central:select', 'hook must run before COMMIT');
      },
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].op, 'update');
  assert.equal(seen[0].after.userId, 2);

  const prodCluster = createFakeCluster({ rows: [ROW_7] });
  await createTransactionCoordinator({
    config: makeConfig({ env: 'production' }),
    poolManager: prodCluster.poolManager,
  }).updateOrder(7, { userId: 3 }, {
    hooks: { afterWrite: () => assert.fail('hooks must be disabled in production') },
  });
});

test('readOrder: plain read on the requested copy at the requested isolation level', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7] });
  const coordinator = createTransactionCoordinator({
    config: makeConfig(),
    poolManager: cluster.poolManager,
  });

  assert.deepEqual(await coordinator.readOrder(7), ROW_7);
  assert.ok(cluster.events.includes('odd:iso:READ COMMITTED'), 'defaults to the fragment copy');

  const fromCentral = await coordinator.readOrder(7, {
    nodeKey: 'central',
    isolationLevel: 'READ UNCOMMITTED',
  });
  assert.deepEqual(fromCentral, ROW_7);
  assert.ok(cluster.events.includes('central:iso:READ UNCOMMITTED'));
  assert.equal(cluster.events.some((e) => e.startsWith('lock:')), false, 'reads take no global lock');
  assert.equal(await coordinator.readOrder(9, { nodeKey: 'central' }), null);
});

test('connection economy: a central write runs its transaction on the lock session (one central connection)', async () => {
  const cluster = createFakeCluster({ rows: [ROW_8] });
  const coordinator = createTransactionCoordinator({
    config: makeConfig(),
    poolManager: cluster.poolManager,
  });

  const result = await coordinator.updateOrder(8, { userId: 9 });
  assert.equal(result.meta.writeNode, 'central');
  assert.equal(cluster.maxOpenConnections.central, 1, 'lock and transaction must share one Node 1 session');
  assert.deepEqual(cluster.events, [
    'lock:rr:order:8',
    'even:lock:rr:order:8',
    'central:iso:READ COMMITTED',
    'central:begin',
    'central:select:forUpdate',
    'central:update:8',
    'central:select',
    'central:commit',
    'even:unlock:rr:order:8',
    'even:release',
    'unlock:rr:order:8',
    'central:release',
  ]);
  assert.equal(cluster.openConnections.central, 0);
});

test('connection economy: a fragment write uses one central lock session and one fragment session (lock + tx)', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7] });
  await createTransactionCoordinator({
    config: makeConfig({ nodeId: 'odd' }),
    poolManager: cluster.poolManager,
  }).updateOrder(7, { userId: 9 });
  assert.equal(cluster.maxOpenConnections.central, 1);
  assert.equal(cluster.maxOpenConnections.odd, 1);
  assert.ok(cluster.events.includes('odd:begin'));
  assert.equal(cluster.events.includes('central:begin'), false);
});

test('local lock queue: concurrent writers to one order wait in memory, not on Node 1 connections', async () => {
  const cluster = createFakeCluster({ rows: [ROW_8] });
  const coordinator = createTransactionCoordinator({
    config: makeConfig(),
    poolManager: cluster.poolManager,
  });

  let releaseFirst;
  const firstHolding = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let firstWritten;
  const firstHasWritten = new Promise((resolve) => {
    firstWritten = resolve;
  });
  const first = coordinator.updateOrder(8, { userId: 1 }, {
    hooks: {
      afterWrite: async () => {
        firstWritten();
        await firstHolding;
      },
    },
  });
  await firstHasWritten;
  const waiters = [2, 3, 4, 5].map((userId) => coordinator.updateOrder(8, { userId }));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(cluster.events.filter((e) => e.startsWith('lock:')).length, 1, 'only the holder calls GET_LOCK');
  assert.equal(cluster.openConnections.central, 1, 'queued writers hold no Node 1 connection');

  releaseFirst();
  const results = await Promise.all([first, ...waiters]);
  assert.deepEqual(results.map((r) => r.before.userId), [11, 1, 2, 3, 4], 'writers apply in FIFO order');
  assert.equal(cluster.maxOpenConnections.central, 1);
  assert.equal(cluster.data.central.get(8).userId, 5);
  assert.equal(cluster.heldLocks.size, 0);
});

test('local lock queue: the timeout budget yields 409 LOCK_TIMEOUT and later writers recover', async () => {
  const cluster = createFakeCluster({ rows: [ROW_8] });
  const coordinator = createTransactionCoordinator({
    config: makeConfig({ transactions: { isolationLevel: 'READ COMMITTED', lockTimeoutS: 1 } }),
    poolManager: cluster.poolManager,
  });

  let releaseFirst;
  const firstHolding = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let firstWritten;
  const firstHasWritten = new Promise((resolve) => {
    firstWritten = resolve;
  });
  const first = coordinator.updateOrder(8, { userId: 1 }, {
    hooks: {
      afterWrite: async () => {
        firstWritten();
        await firstHolding;
      },
    },
  });
  await firstHasWritten;

  const startedAt = Date.now();
  await assert.rejects(
    coordinator.updateOrder(8, { userId: 2 }),
    (err) => err instanceof HttpError && err.status === 409 && err.code === 'LOCK_TIMEOUT'
  );
  const waited = Date.now() - startedAt;
  assert.ok(waited >= 900 && waited < 2000, `timed out after ${waited} ms`);
  assert.equal(cluster.openConnections.central, 1, 'the timed-out writer never took a connection');

  releaseFirst();
  await first;
  const later = await coordinator.updateOrder(8, { userId: 3 });
  assert.equal(later.before.userId, 1);
  assert.equal(cluster.heldLocks.size, 0);
});

test('lock session: an uncertain commit destroys the shared session so its locks are dropped', async () => {
  const cluster = createFakeCluster({
    rows: [ROW_8],
    inject: { commit: () => dbError('PROTOCOL_CONNECTION_LOST', 'connection lost') },
  });
  const coordinator = createTransactionCoordinator({
    config: makeConfig(),
    poolManager: cluster.poolManager,
  });

  const err = await coordinator.updateOrder(8, { userId: 3 }).catch((e) => e);
  assert.equal(err.outcome, 'UNCERTAIN_COMMIT');
  assert.ok(cluster.events.includes('central:destroy'));
  assert.equal(cluster.events.includes('central:release'), false);
  assert.equal(cluster.events.some((e) => e.startsWith('unlock:')), false, 'no RELEASE_LOCK on a broken session');
  assert.equal(cluster.heldLocks.size, 0);
  assert.equal(cluster.openConnections.central, 0);

  // The next writer is not blocked by the failed one.
  const next = createFakeCluster({ rows: [ROW_8] });
  const ok = await createTransactionCoordinator({ config: makeConfig(), poolManager: next.poolManager })
    .updateOrder(8, { userId: 4 });
  assert.equal(ok.order.userId, 4);
});

test('admission gate: lock sessions are capped at half the central pool so replication always gets a connection', async () => {
  const rows = [2, 4, 6, 8, 10].map((id) => ({ ...ROW_8, id, orderNumber: `ORD-${id}` }));
  const cluster = createFakeCluster({ rows });
  const coordinator = createTransactionCoordinator({
    config: makeConfig({ pool: { connectionLimit: 4 } }),
    poolManager: cluster.poolManager,
  });

  let releaseAll;
  const holding = new Promise((resolve) => {
    releaseAll = resolve;
  });
  let writtenCount = 0;
  let twoWritten;
  const twoHaveWritten = new Promise((resolve) => {
    twoWritten = resolve;
  });
  const writes = rows.map((row) =>
    coordinator.updateOrder(row.id, { userId: 99 }, {
      hooks: {
        afterWrite: async () => {
          writtenCount += 1;
          if (writtenCount === 2) twoWritten();
          await holding;
        },
      },
    })
  );

  await twoHaveWritten;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writtenCount, 2, 'only two writers (half of a 4-connection pool) may hold lock sessions');
  assert.equal(cluster.openConnections.central, 2);

  releaseAll();
  const results = await Promise.all(writes);
  assert.equal(results.length, 5);
  assert.equal(cluster.maxOpenConnections.central, 2);
  assert.equal(cluster.openConnections.central, 0);
  assert.equal(cluster.heldLocks.size, 0);
});

test('pool acquire deadline: the lock connection waits only for the remaining lock budget, then 503 and full recovery', async () => {
  const { DatabaseError } = require('../src/db');
  const cluster = createFakeCluster({ rows: [ROW_8] });
  const seenTimeouts = [];
  let failNext = true;
  const poolManager = {
    ...cluster.poolManager,
    async acquireConnection(node, options) {
      if (node === 'central') seenTimeouts.push(options && options.timeoutMs);
      if (node === 'central' && failNext) {
        failNext = false;
        throw new DatabaseError('[central] Timed out waiting 5000 ms for a free database connection', {
          nodeKey: 'central',
          code: 'POOL_ACQUIRE_TIMEOUT',
          isTimeout: true,
          isTransient: true,
        });
      }
      return cluster.poolManager.acquireConnection(node, options);
    },
  };
  const coordinator = createTransactionCoordinator({ config: makeConfig(), poolManager });

  const err = await coordinator.updateOrder(8, { userId: 2 }).catch((e) => e);
  assert.equal(err.code, 'POOL_ACQUIRE_TIMEOUT');
  const mapped = mapToHttpError(err);
  assert.equal(mapped.status, 503);
  assert.equal(mapped.code, 'DB_UNAVAILABLE');
  assert.ok(seenTimeouts[0] >= 1 && seenTimeouts[0] <= 5000, `lock acquire used ${seenTimeouts[0]} ms`);
  assert.equal(cluster.heldLocks.size, 0);

  // The in-memory queue and session slot were released: the next writer goes straight through.
  const ok = await coordinator.updateOrder(8, { userId: 3 });
  assert.equal(ok.order.userId, 3);
  assert.equal(cluster.openConnections.central, 0);
});

test('fragment failover: an unreachable fragment sends the write to Node 1 under the same global lock', async () => {
  const { sanitizeDatabaseError } = require('../src/db');
  const refused = (node) => sanitizeDatabaseError(dbError('ECONNREFUSED', 'connect refused'), node);
  const cluster = createFakeCluster({
    rows: [ROW_7],
    inject: { acquire: (node) => (node === 'odd' ? refused('odd') : null) },
  });
  const replication = makeReplication(cluster);
  const coordinator = createTransactionCoordinator({
    config: makeConfig({ nodeId: 'odd' }),
    poolManager: cluster.poolManager,
    replicationManager: replication,
  });

  const result = await coordinator.updateOrder(7, { userId: 42 });
  assert.equal(result.meta.writeNode, 'central');
  assert.equal(result.meta.failover, true);
  assert.equal(cluster.data.central.get(7).userId, 42);
  assert.equal(cluster.data.odd.get(7).userId, 10, 'the down fragment is left for replication/recovery');
  assert.equal(replication.calls[0].mutation.sourceNode, 'central');
  assert.deepEqual(replication.calls[0].locksHeld, ['rr:order:7']);
  assert.equal(cluster.heldLocks.size, 0);

  const deleted = await coordinator.deleteOrder(7);
  assert.equal(deleted.meta.failover, true);
  assert.equal(cluster.data.central.has(7), false);
});

test('fragment failover: never used when something may already have run on the fragment', async () => {
  // A failed write statement (after BEGIN) is rolled back on the fragment: no failover.
  const writeFails = createFakeCluster({
    rows: [ROW_7],
    inject: { write: ({ node }) => (node === 'odd' ? dbError('ER_BAD_NULL_ERROR', 'bad') : null) },
  });
  const err = await createTransactionCoordinator({
    config: makeConfig({ nodeId: 'odd' }),
    poolManager: writeFails.poolManager,
  }).updateOrder(7, { userId: 1 }).catch((e) => e);
  assert.equal(err.outcome, 'ROLLED_BACK');
  assert.equal(writeFails.events.includes('central:begin'), false);

  // An uncertain commit on the fragment must never be replayed elsewhere.
  const uncertain = createFakeCluster({
    rows: [ROW_7],
    inject: { commit: () => dbError('PROTOCOL_CONNECTION_LOST', 'lost') },
  });
  const err2 = await createTransactionCoordinator({
    config: makeConfig({ nodeId: 'odd' }),
    poolManager: uncertain.poolManager,
  }).updateOrder(7, { userId: 1 }).catch((e) => e);
  assert.equal(err2.outcome, 'UNCERTAIN_COMMIT');
  assert.equal(uncertain.events.includes('central:begin'), false);

  // A healthy fragment write reports no failover.
  const healthy = createFakeCluster({ rows: [ROW_7] });
  const ok = await createTransactionCoordinator({
    config: makeConfig({ nodeId: 'odd' }),
    poolManager: healthy.poolManager,
  }).updateOrder(7, { userId: 1 });
  assert.equal(ok.meta.writeNode, 'odd');
  assert.equal(ok.meta.failover, false);
});

// ---------------------------------------------------------------------------
// Central outage (docs/CONCURRENCY_DESIGN.md §3.8): lock set, degraded mode,
// lock-session loss and queue-behind.
// ---------------------------------------------------------------------------

function refusedOn(...nodes) {
  const { sanitizeDatabaseError } = require('../src/db');
  return (node) =>
    nodes.includes(node) ? sanitizeDatabaseError(dbError('ECONNREFUSED', 'connect refused'), node) : null;
}

/** Recovery stand-in that records what the coordinator asks it to log. */
function makeRecovery({ pending = false } = {}) {
  const logged = [];
  const pendingChecks = [];
  return {
    logged,
    pendingChecks,
    async hasPendingFor(targetNode, orderId) {
      pendingChecks.push({ targetNode, orderId });
      if (pending instanceof Error) throw pending;
      return typeof pending === 'function' ? pending(targetNode, orderId) : pending;
    },
    async recordIfMissed({ mutation, failover, replication, reason }) {
      const failed = replication && replication.status === 'failed';
      if (!failover && !failed && !reason) return null;
      const targetNode = mutation.sourceNode === 'central' ? (mutation.id % 2 ? 'odd' : 'even') : 'central';
      const entry = { op: mutation.op, id: mutation.id, sourceNode: mutation.sourceNode, targetNode, reason: reason || (failover ? 'fragment_unreachable_failover' : 'replication_failed') };
      logged.push(entry);
      return { logged: true, logNode: mutation.sourceNode, seq: logged.length, targetNode };
    },
  };
}

/** Replication stand-in that fails into central while `isCentralDown()` is true. */
function makeCentralAwareReplication(cluster, isCentralDown) {
  const calls = [];
  return {
    calls,
    status: 'active',
    async replicateMutation(mutation) {
      calls.push(mutation);
      cluster.events.push(`replicate:${mutation.op}:${mutation.id}:${mutation.sourceNode}`);
      const target = mutation.sourceNode === 'central' ? (mutation.id % 2 ? 'odd' : 'even') : 'central';
      if (target === 'central' && isCentralDown()) {
        throw Object.assign(new Error('central down'), { code: 'ECONNREFUSED' });
      }
      return { targetNode: target, action: 'updated' };
    },
  };
}

test('central outage: an update degrades to the fragment lock alone, commits on the fragment and is logged for central', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7], inject: { acquire: refusedOn('central') } });
  const replication = makeCentralAwareReplication(cluster, () => true);
  const recovery = makeRecovery();
  const coordinator = createTransactionCoordinator({
    config: makeConfig({ nodeId: 'central' }),
    poolManager: cluster.poolManager,
    replicationManager: replication,
    recoveryManager: recovery,
  });

  const result = await coordinator.updateOrder(7, { deliveryRiderId: 555 });

  assert.deepEqual(result.meta.coordination, { mode: 'degraded', lockNodes: ['odd'] });
  assert.equal(result.meta.writeNode, 'odd', 'degraded writes go to the fragment even when served by central');
  assert.equal(result.meta.failover, false);
  assert.equal(cluster.data.odd.get(7).deliveryRiderId, 555);
  assert.equal(cluster.data.central.get(7).deliveryRiderId, 70, 'central missed the write');
  assert.equal(result.replication.status, 'failed', 'propagation to central was attempted and failed');
  assert.deepEqual(recovery.logged, [
    { op: 'update', id: 7, sourceNode: 'odd', targetNode: 'central', reason: 'central_unreachable_degraded' },
  ]);
  assert.equal(result.recovery.logged, true);
  assert.equal(cluster.events.some((e) => e.startsWith('lock:')), false, 'no central lock was held');
  assert.ok(cluster.events.includes('odd:lock:rr:order:7'));
  assert.equal(cluster.fragmentLocks.odd.size, 0, 'the fragment lock is released');
  assert.equal(cluster.openConnections.odd, 0);
});

test('central outage: a delete also degrades and is logged; the fragment row is gone, central keeps it until replay', async () => {
  const cluster = createFakeCluster({ rows: [ROW_8], inject: { acquire: refusedOn('central') } });
  const recovery = makeRecovery();
  const coordinator = createTransactionCoordinator({
    config: makeConfig({ nodeId: 'even' }),
    poolManager: cluster.poolManager,
    replicationManager: makeCentralAwareReplication(cluster, () => true),
    recoveryManager: recovery,
  });

  const result = await coordinator.deleteOrder(8);
  assert.equal(result.meta.coordination.mode, 'degraded');
  assert.equal(cluster.data.even.has(8), false);
  assert.equal(cluster.data.central.has(8), true);
  assert.equal(recovery.logged[0].op, 'delete');
  assert.equal(recovery.logged[0].reason, 'central_unreachable_degraded');
});

test('central outage: creates and orderNumber changes get 503 CENTRAL_UNAVAILABLE and touch no node', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7], inject: { acquire: refusedOn('central') } });
  const coordinator = createTransactionCoordinator({ config: makeConfig({ nodeId: 'odd' }), poolManager: cluster.poolManager });

  for (const attempt of [
    () => coordinator.createOrder({ orderNumber: 'DOWN-1', userId: 1, deliveryDate: '2026-01-01', deliveryRiderId: 1 }),
    () => coordinator.updateOrder(7, { orderNumber: 'RENAMED' }),
  ]) {
    const err = await attempt().catch((e) => e);
    const mapped = mapToHttpError(err);
    assert.equal(mapped.status, 503);
    assert.equal(mapped.code, 'CENTRAL_UNAVAILABLE');
    assert.equal(JSON.stringify(mapped.toResponseBody()).includes('unit-secret-pw'), false);
  }
  assert.equal(cluster.events.some((e) => e.includes(':lock:') || e.includes(':begin')), false);
  assert.equal(cluster.data.odd.get(7).orderNumber, 'ORD-7');
});

test('central outage: only an unreachable central degrades; a busy pool or a lock timeout does not', async () => {
  const { DatabaseError } = require('../src/db');
  const busy = createFakeCluster({
    rows: [ROW_7],
    inject: {
      acquire: (node) =>
        node === 'central'
          ? new DatabaseError('pool busy', { nodeKey: 'central', code: 'POOL_ACQUIRE_TIMEOUT', isTimeout: true, isTransient: true })
          : null,
    },
  });
  const busyErr = await createTransactionCoordinator({ config: makeConfig({ nodeId: 'odd' }), poolManager: busy.poolManager })
    .updateOrder(7, { userId: 1 })
    .catch((e) => e);
  assert.equal(mapToHttpError(busyErr).status, 503);
  assert.equal(busy.events.some((e) => e.startsWith('odd:')), false, 'a busy central must not switch to degraded mode');

  const locked = createFakeCluster({ rows: [ROW_7], inject: { lockResult: () => 0 } });
  const lockedErr = await createTransactionCoordinator({
    config: makeConfig({ nodeId: 'odd', transactions: { isolationLevel: 'READ COMMITTED', lockTimeoutS: 1 } }),
    poolManager: locked.poolManager,
  })
    .updateOrder(7, { userId: 1 })
    .catch((e) => e);
  assert.equal(lockedErr.code, 'LOCK_TIMEOUT');
  assert.equal(locked.events.some((e) => e.startsWith('odd:')), false, 'a held central lock must not be bypassed');
});

test('lock set: a fragment lock timeout is a 409 too, and no transaction starts', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7], inject: { fragmentLockResult: () => 0 } });
  const err = await createTransactionCoordinator({ config: makeConfig({ nodeId: 'odd' }), poolManager: cluster.poolManager })
    .updateOrder(7, { userId: 1 })
    .catch((e) => e);
  assert.equal(err.code, 'LOCK_TIMEOUT');
  assert.equal(cluster.events.some((e) => e.endsWith(':begin')), false);
  assert.equal(cluster.heldLocks.size, 0);
  assert.equal(cluster.openConnections.central + cluster.openConnections.odd, 0);
});

test('lock loss: central dies mid fragment write -> the fragment lock still covers the commit, and the response reports the failed propagation', async () => {
  let centralDown = false;
  const cluster = createFakeCluster({
    rows: [ROW_7],
    inject: {
      statement: ({ node }) => (centralDown && node === 'central' ? dbError('PROTOCOL_CONNECTION_LOST', 'gone') : null),
      acquire: (node) => (centralDown && node === 'central' ? refusedOn('central')('central') : null),
    },
  });
  const recovery = makeRecovery();
  const coordinator = createTransactionCoordinator({
    config: makeConfig({ nodeId: 'odd' }),
    poolManager: cluster.poolManager,
    replicationManager: makeCentralAwareReplication(cluster, () => centralDown),
    recoveryManager: recovery,
  });

  const result = await coordinator.updateOrder(7, { userId: 77 }, {
    hooks: {
      afterWrite: async () => {
        centralDown = true; // after both locks are held, before the fragment COMMIT
      },
    },
  });

  assert.equal(cluster.data.odd.get(7).userId, 77, 'the fragment commit stands under its own lock');
  assert.equal(result.meta.coordination.mode, 'normal');
  assert.equal(result.replication.status, 'failed', 'no false "applied"');
  assert.equal(recovery.logged.length, 1);
  assert.equal(recovery.logged[0].targetNode, 'central');
  assert.ok(cluster.events.includes('central:destroy'), 'the broken central session is destroyed, not reused');
  assert.equal(cluster.fragmentLocks.odd.size, 0);
  assert.equal(cluster.openConnections.central + cluster.openConnections.odd, 0);
});

test('lock loss: the session that holds the lock and runs the tx dies -> error, no retry elsewhere, nothing propagated or logged', async () => {
  for (const [label, rows, acquire, lostNode] of [
    ['degraded fragment write', [ROW_7], refusedOn('central'), 'odd'],
    ['central write', [ROW_8], null, 'central'],
  ]) {
    const cluster = createFakeCluster({ rows, inject: acquire ? { acquire } : {} });
    // The lock-holding session's connection is lost at COMMIT: an uncertain outcome.
    cluster.poolManager.acquireConnection = ((orig) => async (node, o) => {
      const conn = await orig(node, o);
      if (node === lostNode) {
        const commit = conn.commit;
        conn.commit = async () => {
          await commit.call(conn).catch(() => {});
          throw dbError('PROTOCOL_CONNECTION_LOST', 'lost at commit');
        };
      }
      return conn;
    })(cluster.poolManager.acquireConnection);

    const replication = makeReplication(cluster);
    const recovery = makeRecovery();
    const coordinator = createTransactionCoordinator({
      config: makeConfig({ nodeId: lostNode === 'odd' ? 'odd' : 'central' }),
      poolManager: cluster.poolManager,
      replicationManager: replication,
      recoveryManager: recovery,
    });
    const id = rows[0].id;
    const err = await coordinator.updateOrder(id, { userId: 5 }).catch((e) => e);
    assert.equal(err.outcome, 'UNCERTAIN_COMMIT', `${label}: uncertain outcome is reported`);
    assert.equal(cluster.events.filter((e) => e.endsWith(':begin')).length, 1, `${label}: never retried on another node`);
    assert.equal(replication.calls.length, 0, `${label}: an uncertain write is not propagated`);
    assert.equal(recovery.logged.length, 0, `${label}: nor logged as committed`);
    assert.ok(cluster.events.includes(`${lostNode}:destroy`), `${label}: the lost session is destroyed`);
  }
});

test('queue behind: with older missed writes pending for the order, a new write is logged behind them, not replicated past them', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7] });
  const replication = makeReplication(cluster);
  const recovery = makeRecovery({ pending: (target, id) => target === 'central' && id === 7 });
  const coordinator = createTransactionCoordinator({
    config: makeConfig({ nodeId: 'odd' }),
    poolManager: cluster.poolManager,
    replicationManager: replication,
    recoveryManager: recovery,
  });

  const result = await coordinator.updateOrder(7, { userId: 21 });
  assert.deepEqual(result.replication, { status: 'pending', code: 'QUEUED_BEHIND_PENDING' });
  assert.equal(replication.calls.length, 0);
  assert.deepEqual(recovery.pendingChecks, [
    { targetNode: 'odd', orderId: 7 }, // routing: is the copy we write up to date?
    { targetNode: 'central', orderId: 7 }, // propagation: is the other copy behind?
  ]);
  assert.equal(result.meta.writeNode, 'odd');
  assert.equal(recovery.logged[0].reason, 'queued_behind_pending');
  assert.equal(result.recovery.logged, true);

  // If the log cannot be read, neither copy is known to be current: a retryable
  // 503, never a write that might skip past a backlog.
  const unsure = makeRecovery({ pending: new Error('outbox unreachable') });
  const err = await createTransactionCoordinator({
    config: makeConfig({ nodeId: 'odd' }),
    poolManager: cluster.poolManager,
    replicationManager: replication,
    recoveryManager: unsure,
  }).updateOrder(7, { userId: 22 }).catch((e) => e);
  assert.equal(err.status, 503);
  assert.equal(err.code, 'ORDER_CATCHING_UP');
  assert.equal(replication.calls.length, 0);
  assert.equal(cluster.data.odd.get(7).userId, 21, 'nothing written');
});

test('catch-up routing: a write planned for a copy that is behind goes to the up-to-date copy', async () => {
  // Central is behind for order 7 (FR-1 entries not replayed yet); the app is served by central.
  const cluster = createFakeCluster({ rows: [ROW_7] });
  const replication = makeReplication(cluster);
  const recovery = makeRecovery({ pending: (target) => target === 'central' });
  const coordinator = createTransactionCoordinator({
    config: makeConfig({ nodeId: 'central' }),
    poolManager: cluster.poolManager,
    replicationManager: replication,
    recoveryManager: recovery,
  });
  const result = await coordinator.updateOrder(7, { userId: 31 });
  assert.equal(result.meta.writeNode, 'odd', 'written on the current copy, not on central');
  assert.equal(result.meta.reroutedFrom, 'central');
  assert.equal(cluster.data.central.get(7).userId, 10, 'central untouched until replay');
  assert.equal(result.replication.code, 'QUEUED_BEHIND_PENDING');

  // An orderNumber change must use central, so it waits for catch-up instead.
  const err = await coordinator.updateOrder(7, { orderNumber: 'ORD-7B' }).catch((e) => e);
  assert.equal(err.code, 'ORDER_CATCHING_UP');
  assert.equal(cluster.data.central.get(7).orderNumber, 'ORD-7');

  // The reverse: a fragment that is behind (FR-3/FR-4) is not written; central is.
  const c2 = createFakeCluster({ rows: [ROW_7] });
  const r2 = await createTransactionCoordinator({
    config: makeConfig({ nodeId: 'odd' }),
    poolManager: c2.poolManager,
    replicationManager: makeReplication(c2),
    recoveryManager: makeRecovery({ pending: (target) => target === 'odd' }),
  }).updateOrder(7, { userId: 32 });
  assert.equal(r2.meta.writeNode, 'central');
  assert.equal(r2.meta.reroutedFrom, 'odd');
  assert.equal(r2.meta.failover, false);
  assert.equal(c2.data.odd.get(7).userId, 10);
});

test('queue behind: with nothing pending, writes replicate as before and nothing is logged', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7] });
  const replication = makeReplication(cluster);
  const recovery = makeRecovery();
  const result = await createTransactionCoordinator({
    config: makeConfig({ nodeId: 'odd' }),
    poolManager: cluster.poolManager,
    replicationManager: replication,
    recoveryManager: recovery,
  }).updateOrder(7, { userId: 23 });
  assert.equal(result.replication.status, 'applied');
  assert.equal(recovery.logged.length, 0);
  assert.equal(result.recovery, undefined);
});

test('withGlobalLocks: requireCentral (recovery replay) never runs in degraded mode', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7], inject: { acquire: refusedOn('central') } });
  const coordinator = createTransactionCoordinator({ config: makeConfig(), poolManager: cluster.poolManager });
  let ran = false;
  const err = await coordinator
    .withGlobalLocks(['rr:order:7'], async () => {
      ran = true;
    }, { requireCentral: true })
    .catch((e) => e);
  assert.equal(err.code, 'CENTRAL_UNAVAILABLE');
  assert.equal(ran, false);

  // Without requireCentral the same lock degrades to the fragment.
  const seen = await coordinator.withGlobalLocks(['rr:order:7'], async (ctx) => ctx.coordination);
  assert.deepEqual(seen, { mode: 'degraded', lockNodes: ['odd'] });
});

test('#16/#17 staged in-tx outbox survives post-commit replication and reason-update failure, rolls back on tx error', async () => {
  const cluster = createFakeCluster({ rows: [ROW_7] });
  const replication = makeReplication(cluster);
  const stagedRows = new Map();
  let nextSeq = 1;
  let failUpdateReason = false;
  let failSettle = false;
  const recovery = {
    async ensureTable() {},
    async stagePendingInTx(conn, entry) {
      // Simulate rollback awareness by recording into an array rolled back if conn rolls back, or track committed rows.
      const seq = nextSeq++;
      const rec = { seq, ...entry, status: 'pending' };
      stagedRows.set(seq, rec);
      const origRollback = conn.rollback.bind(conn);
      conn.rollback = async () => {
        stagedRows.delete(seq);
        return origRollback();
      };
      return { logged: true, logNode: entry.sourceNode, seq, targetNode: entry.targetNode };
    },
    async settleStagedPending(staged) {
      if (failSettle) return false;
      stagedRows.delete(staged.seq);
      return true;
    },
    async updateStagedReason(staged, reason) {
      if (failUpdateReason) return false;
      const rec = stagedRows.get(staged.seq);
      if (rec) rec.reason = reason;
      return true;
    },
    async hasPendingFor() {
      return false;
    },
    async recordIfMissed() {
      throw new Error('recordIfMissed fallback should not be needed when staged in tx');
    },
  };

  const coord = createTransactionCoordinator({
    config: makeConfig({ nodeId: 'odd' }),
    poolManager: cluster.poolManager,
    replicationManager: replication,
    recoveryManager: recovery,
  });

  // 1. Clean write stages and settles cleanly.
  const ok = await coord.updateOrder(7, { deliveryRiderId: 22 });
  assert.equal(ok.replication.status, 'applied');
  assert.equal(ok.recovery, undefined);
  assert.equal(stagedRows.size, 0);

  // 2. Rolled-back transaction removes staged entry too.
  await assert.rejects(
    coord.updateOrder(7, { deliveryRiderId: 23 }, { hooks: { afterWrite: async () => { throw new Error('boom'); } } })
  );
  assert.equal(stagedRows.size, 0);

  // 3. Post-commit replication failure + updateStagedReason failure STILL preserves durable pending entry.
  replication.replicateMutation = async () => { throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' }); };
  failUpdateReason = true;
  const missed = await coord.updateOrder(7, { deliveryRiderId: 24 });
  assert.equal(missed.replication.status, 'failed');
  assert.equal(missed.recovery.logged, true);
  assert.equal(stagedRows.size, 1);
  assert.equal([...stagedRows.values()][0].reason, 'in_flight');

  // 4. Clean replication with settle failure leaves recovery.settled = false and pending row intact.
  failUpdateReason = false;
  failSettle = true;
  replication.replicateMutation = async (m) => ({ targetNode: 'central', action: 'updated', columns: ['deliveryRiderId'], divergedColumns: [], id: m.id });
  const unsettled = await coord.updateOrder(7, { deliveryRiderId: 25 });
  assert.equal(unsettled.recovery.logged, true);
  assert.equal(unsettled.recovery.settled, false);
  assert.equal(stagedRows.size, 2);

  // 5. #17 partial replication with unexplained divergedColumns reports failed REPLICATION_DIVERGED and preserves staged outbox,
  //    while pending opposite-direction catch-up explains divergedColumns cleanly as applied.
  failSettle = false;
  let pendingCols = new Set();
  recovery.pendingColumnsFor = async () => pendingCols;
  replication.replicateMutation = async (m) => ({
    targetNode: 'central',
    action: 'updated',
    columns: ['deliveryRiderId'],
    divergedColumns: ['userId'],
    id: m.id,
  });
  const partialDiverged = await coord.updateOrder(7, { deliveryRiderId: 26 });
  assert.equal(partialDiverged.replication.status, 'failed');
  assert.equal(partialDiverged.replication.code, 'REPLICATION_DIVERGED');
  assert.deepEqual(partialDiverged.replication.divergedColumns, ['userId']);
  assert.equal(partialDiverged.recovery.logged, true);
  assert.equal(stagedRows.size, 3);
  assert.equal([...stagedRows.values()].at(-1).reason, 'replication_diverged');

  pendingCols = new Set(['userId']);
  const explainedByPending = await coord.updateOrder(7, { deliveryRiderId: 27 });
  assert.equal(explainedByPending.replication.status, 'applied');
  assert.equal(explainedByPending.recovery, undefined);
  assert.equal(stagedRows.size, 3);
});
