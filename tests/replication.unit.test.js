'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createReplicationManager,
  resolveTargetNode,
  changedColumns,
} = require('../src/replication');
const { createReadRouter, compareRows, buildFilter } = require('../src/access');
const { DatabaseError } = require('../src/db');

const config = { nodeId: 'central', transactions: { lockTimeoutS: 5, isolationLevel: 'READ COMMITTED' } };

/**
 * Minimal in-memory Orders table per node, understanding only the statements the
 * replication manager and read router issue. `down` makes a node unreachable.
 */
function createFakeNodes(seed = {}, { down = new Set() } = {}) {
  const data = { central: new Map(), odd: new Map(), even: new Map() };
  for (const [node, rows] of Object.entries(seed)) {
    for (const row of rows) data[node].set(row.id, { ...row });
  }
  const statements = [];

  function connection(node) {
    let pending = null;
    const table = () => pending || data[node];
    return {
      async query(sql) {
        if (sql === 'START TRANSACTION' || sql.startsWith('SET ')) return [[]];
        throw new Error(`unexpected query ${sql}`);
      },
      async beginTransaction() {
        pending = new Map([...data[node]].map(([k, v]) => [k, { ...v }]));
      },
      async commit() {
        data[node] = pending;
        pending = null;
      },
      async rollback() {
        pending = null;
      },
      async execute(sql, params) {
        statements.push({ node, sql, params });
        if (sql.startsWith('SELECT') && sql.includes('WHERE id = ?')) {
          const row = table().get(params[0]);
          return [row ? [{ ...row }] : []];
        }
        if (sql.startsWith('SELECT')) {
          return [[...table().values()].map((r) => ({ ...r }))];
        }
        if (sql.startsWith('INSERT')) {
          const [id, orderNumber, userId, deliveryDate, deliveryRiderId] = params;
          if (table().has(id)) {
            const err = new Error('dup');
            err.code = 'ER_DUP_ENTRY';
            throw err;
          }
          table().set(id, { id, orderNumber, userId, deliveryDate, deliveryRiderId });
          return [{ affectedRows: 1 }];
        }
        if (sql.startsWith('UPDATE')) {
          const columns = [...sql.matchAll(/`(\w+)` = \?/g)].map((m) => m[1]);
          const id = params[params.length - 1];
          const row = table().get(id);
          columns.forEach((c, i) => {
            row[c] = params[i];
          });
          return [{ affectedRows: 1 }];
        }
        if (sql.startsWith('DELETE')) {
          const existed = table().delete(params[0]);
          return [{ affectedRows: existed ? 1 : 0 }];
        }
        throw new Error(`unexpected execute ${sql}`);
      },
      release() {},
      destroy() {},
    };
  }

  return {
    data,
    statements,
    poolManager: {
      async acquireConnection(node) {
        if (down.has(node)) {
          const err = new Error('refused');
          err.code = 'ECONNREFUSED';
          throw err;
        }
        return connection(node);
      },
    },
  };
}

const row = (id, over = {}) => ({
  id,
  orderNumber: `ORD-${id}`,
  userId: 10,
  deliveryDate: '2026-12-01',
  deliveryRiderId: 100,
  ...over,
});

test('target node: central -> parity fragment, fragment -> central, wrong fragment rejected', () => {
  assert.equal(resolveTargetNode(7, 'central'), 'odd');
  assert.equal(resolveTargetNode(8, 'central'), 'even');
  assert.equal(resolveTargetNode(7, 'odd'), 'central');
  assert.equal(resolveTargetNode(8, 'even'), 'central');
  assert.throws(() => resolveTargetNode(7, 'even'), { code: 'REPLICATION_WRONG_FRAGMENT' });
});

test('changedColumns: only columns whose value changed', () => {
  assert.deepEqual(changedColumns(row(1), row(1, { userId: 11 })), ['userId']);
  assert.deepEqual(changedColumns(row(1), row(1)), []);
});

test('insert: central -> fragment upserts the full row; a redelivery is a no-op', async () => {
  const nodes = createFakeNodes({ central: [row(9)] });
  const rm = createReplicationManager({ config, poolManager: nodes.poolManager });
  const mutation = { op: 'insert', id: 9, before: null, after: row(9), sourceNode: 'central' };

  const first = await rm.replicateMutation(mutation);
  assert.equal(first.status, 'applied');
  assert.equal(first.targetNode, 'odd');
  assert.equal(first.action, 'inserted');
  assert.deepEqual(nodes.data.odd.get(9), row(9));

  const again = await rm.replicateMutation(mutation);
  assert.equal(again.action, 'already-applied');
  assert.deepEqual(nodes.data.odd.get(9), row(9));
});

test('update: fragment -> central applies only the changed columns', async () => {
  const nodes = createFakeNodes({ central: [row(4)], even: [row(4, { deliveryRiderId: 200 })] });
  const rm = createReplicationManager({ config, poolManager: nodes.poolManager });
  const out = await rm.replicateMutation({
    op: 'update',
    id: 4,
    before: row(4),
    after: row(4, { deliveryRiderId: 200 }),
    sourceNode: 'even',
  });
  assert.equal(out.targetNode, 'central');
  assert.equal(out.action, 'updated');
  assert.deepEqual(out.columns, ['deliveryRiderId']);
  assert.deepEqual(nodes.data.central.get(4), row(4, { deliveryRiderId: 200 }));
  const update = nodes.statements.find((s) => s.sql.startsWith('UPDATE'));
  assert.match(update.sql, /SET `deliveryRiderId` = \? WHERE id = \?/);
});

test('update from a stale source never rolls back a newer value on the target', async () => {
  // Central already has userId 55 (a write the odd copy missed). The odd copy,
  // still at userId 10, now changes only deliveryRiderId.
  const nodes = createFakeNodes({ central: [row(5, { userId: 55 })] });
  const rm = createReplicationManager({ config, poolManager: nodes.poolManager });
  const out = await rm.replicateMutation({
    op: 'update',
    id: 5,
    before: row(5),
    after: row(5, { deliveryRiderId: 300 }),
    sourceNode: 'odd',
  });
  assert.deepEqual(nodes.data.central.get(5), row(5, { userId: 55, deliveryRiderId: 300 }));
  assert.deepEqual(out.columns, ['deliveryRiderId']);
  assert.deepEqual(out.divergedColumns, ['userId']);
});

test('#15 assignedColumns repairs diverged target even when source already held the value', async () => {
  const nodes = createFakeNodes({ odd: [row(5, { deliveryRiderId: 9 })] });
  const rm = createReplicationManager({ config, poolManager: nodes.poolManager });
  const out = await rm.replicateMutation({
    op: 'update',
    id: 5,
    before: row(5, { deliveryRiderId: 1 }),
    after: row(5, { deliveryRiderId: 1 }),
    assignedColumns: ['deliveryRiderId'],
    sourceNode: 'central',
  });
  assert.equal(out.action, 'updated');
  assert.deepEqual(out.columns, ['deliveryRiderId']);
  assert.deepEqual(out.divergedColumns, []);
  assert.equal(nodes.data.odd.get(5).deliveryRiderId, 1);
});

test('#15 replication rejects instead of claiming already-applied when copies remain diverged', async () => {
  const nodes = createFakeNodes({ odd: [row(5, { deliveryRiderId: 9 })] });
  const rm = createReplicationManager({ config, poolManager: nodes.poolManager });
  await assert.rejects(
    rm.replicateMutation({
      op: 'update',
      id: 5,
      before: row(5, { deliveryRiderId: 1 }),
      after: row(5, { deliveryRiderId: 1 }),
      sourceNode: 'central',
    }),
    { code: 'REPLICATION_DIVERGED' }
  );
  assert.equal(nodes.data.odd.get(5).deliveryRiderId, 9);
});

test('update of a row the target is missing never re-inserts it (id contract, #31)', async () => {
  const nodes = createFakeNodes({});
  const rm = createReplicationManager({ config, poolManager: nodes.poolManager });
  await assert.rejects(
    rm.replicateMutation({
      op: 'update',
      id: 6,
      before: row(6),
      after: row(6, { userId: 12 }),
      sourceNode: 'central',
    }),
    { code: 'REPLICATION_TARGET_MISSING' }
  );
  assert.equal(nodes.data.even.has(6), false);
});

test('delete: removes the target row; deleting a missing row is success', async () => {
  const nodes = createFakeNodes({ odd: [row(3)] });
  const rm = createReplicationManager({ config, poolManager: nodes.poolManager });
  const mutation = { op: 'delete', id: 3, before: row(3), after: null, sourceNode: 'central' };
  assert.equal((await rm.replicateMutation(mutation)).action, 'deleted');
  assert.equal(nodes.data.odd.has(3), false);
  assert.equal((await rm.replicateMutation(mutation)).action, 'already-applied');
});

test('failures throw (commit stays on the source) and are logged; invalid mutations rejected', async () => {
  const nodes = createFakeNodes({}, { down: new Set(['odd']) });
  const rm = createReplicationManager({ config, poolManager: nodes.poolManager });
  await assert.rejects(
    rm.replicateMutation({ op: 'insert', id: 11, before: null, after: row(11), sourceNode: 'central' }),
    (err) => err instanceof DatabaseError && err.code === 'ECONNREFUSED'
  );
  await assert.rejects(
    rm.replicateMutation({ op: 'update', id: 11, before: null, after: row(11), sourceNode: 'central' }),
    { code: 'REPLICATION_INVALID' }
  );
  await assert.rejects(
    rm.replicateMutation({ op: 'insert', id: 11, before: null, after: row(12), sourceNode: 'central' }),
    { code: 'REPLICATION_INVALID' }
  );
  const events = rm.recentEvents(); // newest first
  assert.equal(events.length, 3);
  const [latest, , first] = events;
  assert.equal(first.status, 'failed');
  assert.equal(first.code, 'ECONNREFUSED');
  assert.equal(first.targetNode, 'odd');
  assert.equal(latest.code, 'REPLICATION_INVALID');
});

test('read router: by id reads central, falls back to the parity fragment when central is down', async () => {
  const seed = { central: [row(7)], odd: [row(7)] };
  const up = createFakeNodes(seed);
  const reads = createReadRouter({ config, poolManager: up.poolManager });
  assert.deepEqual(await reads.getOrder(7), { order: row(7), source: 'central' });
  assert.deepEqual(await reads.getOrder(9), { order: null, source: 'central' });

  const centralDown = createFakeNodes(seed, { down: new Set(['central']) });
  const fallback = createReadRouter({ config, poolManager: centralDown.poolManager });
  assert.deepEqual(await fallback.getOrder(7), { order: row(7), source: 'odd' });

  const bothDown = createFakeNodes(seed, { down: new Set(['central', 'odd']) });
  await assert.rejects(createReadRouter({ config, poolManager: bothDown.poolManager }).getOrder(7), {
    code: 'ECONNREFUSED',
  });
});

test('read router: search falls back to merging both fragments in the requested order', async () => {
  const all = [1, 2, 3, 4, 5, 6].map((id) => row(id, { userId: 100 - id }));
  const seed = { central: all, odd: all.filter((r) => r.id % 2), even: all.filter((r) => !(r.id % 2)) };
  const query = { page: 2, limit: 2, sortBy: 'userId', sortDir: 'ASC' };

  // The fake ignores SQL ORDER/LIMIT, so feed the merge path directly.
  const nodes = createFakeNodes(seed, { down: new Set(['central']) });
  const result = await createReadRouter({ config, poolManager: nodes.poolManager }).listOrders(query);
  assert.equal(result.source, 'fragments');
  assert.deepEqual(result.missing, []);
  // userId ascending is id descending: 6,5 | 4,3 | 2,1 -> page 2 = 4,3
  assert.deepEqual(result.orders.map((r) => r.id), [4, 3]);

  const evenDown = createFakeNodes(seed, { down: new Set(['central', 'even']) });
  const partial = await createReadRouter({ config, poolManager: evenDown.poolManager }).listOrders({
    ...query,
    page: 1,
  });
  assert.deepEqual(partial.missing, ['even']);
  assert.deepEqual(partial.orders.map((r) => r.id), [5, 3]);
});

test('read router: reports freshness from the recovery backlog only when a catch-up check is wired', async () => {
  const all = [1, 2, 3, 4].map((id) => row(id));
  const seed = { central: all, odd: all.filter((r) => r.id % 2), even: all.filter((r) => !(r.id % 2)) };
  const query = { page: 1, limit: 10, sortBy: 'id', sortDir: 'ASC' };
  const calls = [];
  const catchUp = (status) => async (targets, options = {}) => {
    calls.push({ targets, skip: options.skip || [] });
    return status(targets);
  };

  const up = createFakeNodes(seed);
  const current = createReadRouter({ config, poolManager: up.poolManager, catchUp: catchUp(() => ({ catchingUp: [], unverified: [] })) });
  assert.equal((await current.listOrders(query)).freshness, 'current');
  assert.deepEqual(calls.pop(), { targets: ['central'], skip: [] });

  const lagging = createReadRouter({ config, poolManager: up.poolManager, catchUp: catchUp((t) => ({ catchingUp: t, unverified: [] })) });
  assert.equal((await lagging.listOrders(query)).freshness, 'catching-up');
  assert.equal((await lagging.getOrder(3)).freshness, 'catching-up');

  const evenDown = createFakeNodes(seed, { down: new Set(['central', 'even']) });
  const degraded = createReadRouter({ config, poolManager: evenDown.poolManager, catchUp: catchUp((t) => ({ catchingUp: [], unverified: t })) });
  const partial = await degraded.listOrders(query);
  assert.equal(partial.freshness, 'unverified');
  assert.deepEqual(calls.pop(), { targets: ['odd'], skip: ['central', 'even'] });
  await degraded.getOrder(3);
  assert.deepEqual(calls.pop(), { targets: ['odd'], skip: ['central'] });

  const broken = createReadRouter({ config, poolManager: up.poolManager, catchUp: async () => { throw new Error('log down'); } });
  assert.equal((await broken.listOrders(query)).freshness, 'unverified', 'a failed check never claims the data is current');

  const unwired = createReadRouter({ config, poolManager: up.poolManager });
  assert.equal('freshness' in (await unwired.listOrders(query)), false);
});

test('read router helpers: deterministic comparator and parameterized filters', () => {
  const cmp = compareRows('orderNumber', 'ASC');
  assert.ok(cmp(row(1, { orderNumber: 'a' }), row(2, { orderNumber: 'B' })) < 0);
  assert.ok(cmp(row(1, { orderNumber: 'x' }), row(2, { orderNumber: 'X' })) < 0, 'ties broken by id');
  assert.ok(compareRows('id', 'DESC')(row(1), row(2)) > 0);

  const { where, params } = buildFilter({ orderNumber: '50%_off', userId: 3, dateFrom: '2026-01-01' });
  assert.equal(where, ' WHERE `orderNumber` LIKE ? AND `userId` = ? AND `deliveryDate` >= ?');
  assert.deepEqual(params, ['50\\%\\_off%', 3, '2026-01-01']);
});
