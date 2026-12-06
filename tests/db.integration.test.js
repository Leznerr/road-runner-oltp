'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { isLoopbackHost, loadConfig } = require('../src/config');
const { createHealthService } = require('../src/db/health');
const { createTransactionCoordinator } = require('../src/transactions');
const {
  DatabaseError,
  createPoolManager,
  withTransactionOnManager,
} = require('../src/db');

const EXPECTED_LOCAL_TARGETS = {
  central: { database: 'roadrunner_central', port: 3311 },
  odd: { database: 'roadrunner_shard_odd', port: 3312 },
  even: { database: 'roadrunner_shard_even', port: 3313 },
};

const TLS_REJECT_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_UNTRUSTED',
]);

let manager;
let config;

function assertAuthorizedLocalIntegrationEnv(cfg) {
  if (cfg.env === 'production') {
    throw new Error('Refusing to run mutating integration tests when NODE_ENV=production.');
  }
  if (cfg.pool.connectionLimit < 4) {
    throw new Error(
      `Integration tests require DB_POOL_LIMIT >= 4 for concurrent lock tests (got ${cfg.pool.connectionLimit}).`
    );
  }
  for (const [nodeKey, expected] of Object.entries(EXPECTED_LOCAL_TARGETS)) {
    const dbCfg = cfg.databases[nodeKey];
    if (!isLoopbackHost(dbCfg.host)) {
      throw new Error(
        `Refusing integration test against non-loopback host for "${nodeKey}". Target local Docker Compose instances only.`
      );
    }
    if (dbCfg.port !== expected.port) {
      throw new Error(
        `Refusing integration test against unexpected port for "${nodeKey}": expected ${expected.port}, got ${dbCfg.port}.`
      );
    }
    if (dbCfg.database !== expected.database) {
      throw new Error(
        `Unexpected database name for "${nodeKey}": expected "${expected.database}", got "${dbCfg.database}".`
      );
    }
  }
}

test('integration guard: rejects production env, remote hosts, wrong Compose ports, wrong DB names, and low pool limits', () => {
  const cloneWithPatch = (patch) => ({
    ...config,
    ...patch,
    pool: { ...config.pool, ...(patch.pool || {}) },
    databases: {
      ...config.databases,
      ...(patch.databases || {}),
    },
  });

  assert.throws(
    () => assertAuthorizedLocalIntegrationEnv(cloneWithPatch({ env: 'production' })),
    /NODE_ENV=production/
  );
  assert.throws(
    () => assertAuthorizedLocalIntegrationEnv(cloneWithPatch({ pool: { connectionLimit: 3 } })),
    /DB_POOL_LIMIT >= 4/
  );
  assert.throws(
    () =>
      assertAuthorizedLocalIntegrationEnv(
        cloneWithPatch({
          databases: { central: { ...config.databases.central, host: 'stadvdb-s01-02-server0' } },
        })
      ),
    /non-loopback host/
  );
  assert.throws(
    () =>
      assertAuthorizedLocalIntegrationEnv(
        cloneWithPatch({
          databases: { odd: { ...config.databases.odd, port: 3306 } },
        })
      ),
    /unexpected port.*3312/
  );
  assert.throws(
    () =>
      assertAuthorizedLocalIntegrationEnv(
        cloneWithPatch({
          databases: { even: { ...config.databases.even, database: 'wrong_db' } },
        })
      ),
    /Unexpected database name/
  );
});

test.before(() => {
  const envFile = process.env.APP_ENV_FILE || path.resolve(process.cwd(), '.env.app');
  if (!fs.existsSync(envFile)) {
    throw new Error(
      'Integration tests require an authorized local .env.app file configured for Docker Compose MySQL ports 3311..3313.'
    );
  }
  config = loadConfig();
  assertAuthorizedLocalIntegrationEnv(config);
  manager = createPoolManager(config);
});

test.after(async () => {
  if (manager && !manager.isClosed()) {
    await manager.close();
  }
});

test('integration: health service verifies authenticated connectivity through the three local pools', async () => {
  const observation = await createHealthService({ config, poolManager: manager }).check();
  assert.equal(observation.status, 'healthy');
  assert.deepEqual(observation.nodes.map(({ id, status }) => [id, status]), [
    ['central', 'reachable'], ['odd', 'reachable'], ['even', 'reachable'],
  ]);
});

test('integration: authenticates all three pools, verifies DB identities, counts, ID ranges, and DATE strings', async () => {
  const expected = [
    { key: 'central', db: 'roadrunner_central', count: 20000, minId: 1, maxId: 20000 },
    { key: 'odd', db: 'roadrunner_shard_odd', count: 10000, minId: 1, maxId: 19999 },
    { key: 'even', db: 'roadrunner_shard_even', count: 10000, minId: 2, maxId: 20000 },
  ];

  for (const item of expected) {
    const [dbRows] = await manager.execute(item.key, 'SELECT DATABASE() AS dbName');
    assert.equal(dbRows[0].dbName, item.db);

    const [statsRows] = await manager.execute(
      item.key,
      'SELECT COUNT(*) AS total, MIN(id) AS minId, MAX(id) AS maxId FROM Orders'
    );
    assert.equal(Number(statsRows[0].total), item.count);
    assert.equal(Number(statsRows[0].minId), item.minId);
    assert.equal(Number(statsRows[0].maxId), item.maxId);

    const targetId = item.minId;
    const [orderRows] = await manager.execute(
      item.key,
      'SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM Orders WHERE id = ?',
      [targetId]
    );
    assert.equal(orderRows.length, 1);
    assert.equal(orderRows[0].id, targetId);
    assert.equal(typeof orderRows[0].deliveryDate, 'string');
    assert.match(orderRows[0].deliveryDate, /^\d{4}-\d{2}-\d{2}$/);
  }
});

test('integration: disables multi-statement SQL execution, reuses connections, and recovers cleanly from query timeout', async () => {
  await assert.rejects(
    () => manager.query('central', 'SELECT 1; SELECT 2;'),
    (err) => err instanceof DatabaseError && err.code === 'ER_PARSE_ERROR'
  );

  const connA = await manager.acquireConnection('central');
  const [rowsA] = await connA.query('SELECT CONNECTION_ID() AS cid');
  connA.release();

  const connB = await manager.acquireConnection('central');
  const [rowsB] = await connB.query('SELECT CONNECTION_ID() AS cid');
  connB.release();

  assert.equal(rowsA[0].cid, rowsB[0].cid);

  // Bounded client-side query timeout destroys the timed-out connection and preserves pool health
  await assert.rejects(
    () => manager.query('central', 'SELECT SLEEP(1)', [], { timeoutMs: 150 }),
    (err) =>
      err instanceof DatabaseError &&
      err.code === 'PROTOCOL_SEQUENCE_TIMEOUT' &&
      err.isTimeout === true
  );

  const [afterRows] = await manager.execute('central', 'SELECT 1 AS ok');
  assert.equal(afterRows[0].ok, 1);
});

test('integration: pinned connection enforces all 4 isolation levels in live InnoDB without session leakage', async () => {
  const isoTable = `_rr_test_iso_${process.pid}_${Date.now()}`;
  let tableCreated = false;

  await manager.query(
    'central',
    `CREATE TABLE ${isoTable} (id INT PRIMARY KEY, val VARCHAR(30) NOT NULL) ENGINE=InnoDB`
  );
  tableCreated = true;

  try {
    await manager.execute('central', `INSERT INTO ${isoTable} (id, val) VALUES (1, 'v0')`);

    // Verify all queries inside withTransactionOnManager share one pinned CONNECTION_ID()
    await withTransactionOnManager(manager, 'central', 'REPEATABLE READ', async (conn) => {
      const [first] = await conn.query('SELECT CONNECTION_ID() AS cid');
      const [second] = await conn.query('SELECT CONNECTION_ID() AS cid');
      assert.equal(first[0].cid, second[0].cid);
    });

    // 1. READ UNCOMMITTED: observes uncommitted write (dirty read) from a separate connection
    const writer1 = await manager.acquireConnection('central');
    let writer1RolledBack = false;
    try {
      await writer1.beginTransaction();
      await writer1.execute(`UPDATE ${isoTable} SET val = 'dirty' WHERE id = 1`);

      const dirtyVal = await withTransactionOnManager(
        manager,
        'central',
        'READ UNCOMMITTED',
        async (conn) => {
          const [rows] = await conn.execute(`SELECT val FROM ${isoTable} WHERE id = 1`);
          return rows[0].val;
        }
      );
      assert.equal(dirtyVal, 'dirty');
      await writer1.rollback();
      writer1RolledBack = true;
    } finally {
      if (!writer1RolledBack) {
        await writer1.rollback().catch(() => {});
        writer1.destroy();
      } else {
        writer1.release();
      }
    }

    // 2. READ COMMITTED: observes commits made mid-transaction by another connection
    await withTransactionOnManager(manager, 'central', 'READ COMMITTED', async (conn) => {
      const [before] = await conn.execute(`SELECT val FROM ${isoTable} WHERE id = 1`);
      assert.equal(before[0].val, 'v0');

      await manager.execute('central', `UPDATE ${isoTable} SET val = 'v1' WHERE id = 1`);

      const [after] = await conn.execute(`SELECT val FROM ${isoTable} WHERE id = 1`);
      assert.equal(after[0].val, 'v1');
    });

    // 3. REPEATABLE READ: preserves initial snapshot despite concurrent commit
    await withTransactionOnManager(manager, 'central', 'REPEATABLE READ', async (conn) => {
      const [before] = await conn.execute(`SELECT val FROM ${isoTable} WHERE id = 1`);
      assert.equal(before[0].val, 'v1');

      await manager.execute('central', `UPDATE ${isoTable} SET val = 'v2' WHERE id = 1`);

      const [after] = await conn.execute(`SELECT val FROM ${isoTable} WHERE id = 1`);
      assert.equal(after[0].val, 'v1');
    });

    // 4. SERIALIZABLE: plain SELECT acquires shared lock, blocking concurrent UPDATE until timeout
    await withTransactionOnManager(manager, 'central', 'SERIALIZABLE', async (conn) => {
      const [rows] = await conn.execute(`SELECT val FROM ${isoTable} WHERE id = 1`);
      assert.equal(rows[0].val, 'v2');

      const writer4 = await manager.acquireConnection('central');
      try {
        await writer4.query('SET SESSION innodb_lock_wait_timeout = 1');
        await writer4.beginTransaction();
        await assert.rejects(
          () => writer4.execute(`UPDATE ${isoTable} SET val = 'v3' WHERE id = 1`),
          (err) => err && err.code === 'ER_LOCK_WAIT_TIMEOUT'
        );
      } finally {
        await writer4.rollback().catch(() => {});
        writer4.destroy();
      }
    });

    // Verify subsequent pooled operation stays at server default REPEATABLE-READ (no session leakage)
    const [afterRows] = await manager.execute(
      'central',
      'SELECT @@transaction_isolation AS iso'
    );
    assert.equal(afterRows[0].iso, 'REPEATABLE-READ');
  } finally {
    if (tableCreated) {
      await manager.query('central', `DROP TABLE ${isoTable}`);
    }
  }
});

test('integration: isolated fixture table verifies live InnoDB commit and rollback without touching Orders', async () => {
  const fixtureTable = `_rr_test_tx_${process.pid}_${Date.now()}`;
  let tableCreated = false;

  await manager.query(
    'central',
    `CREATE TABLE ${fixtureTable} (id INT PRIMARY KEY, label VARCHAR(50) NOT NULL) ENGINE=InnoDB`
  );
  tableCreated = true;

  try {
    await withTransactionOnManager(manager, 'central', 'REPEATABLE READ', async (conn) => {
      await conn.execute(`INSERT INTO ${fixtureTable} (id, label) VALUES (?, ?)`, [
        1,
        'committed-row',
      ]);
    });

    const [committed] = await manager.execute(
      'central',
      `SELECT label FROM ${fixtureTable} WHERE id = ?`,
      [1]
    );
    assert.equal(committed.length, 1);
    assert.equal(committed[0].label, 'committed-row');

    await assert.rejects(
      () =>
        withTransactionOnManager(manager, 'central', 'READ COMMITTED', async (conn) => {
          await conn.execute(`INSERT INTO ${fixtureTable} (id, label) VALUES (?, ?)`, [
            2,
            'rolled-back-row',
          ]);
          throw new Error('intentional rollback trigger');
        }),
      (err) => err instanceof DatabaseError && err.rollbackConfirmed === true
    );

    const [rolledBack] = await manager.execute(
      'central',
      `SELECT label FROM ${fixtureTable} WHERE id = ?`,
      [2]
    );
    assert.equal(rolledBack.length, 0);
  } finally {
    if (tableCreated) {
      await manager.query('central', `DROP TABLE ${fixtureTable}`);
    }
  }
});

const ITEST_PREFIX = 'MCO2-ITEST-';

async function removeCoordinatorFixtures() {
  for (const nodeKey of ['central', 'odd', 'even']) {
    await manager.execute(nodeKey, 'DELETE FROM Orders WHERE orderNumber LIKE ?', [`${ITEST_PREFIX}%`]);
  }
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

test('integration (concurrency): global 2PL lock serializes concurrent writers to one order and restores the dataset', async () => {
  const coordinator = createTransactionCoordinator({ config, poolManager: manager });
  await removeCoordinatorFixtures();

  try {
    const created = await coordinator.createOrder({
      orderNumber: `${ITEST_PREFIX}${process.pid}`,
      userId: 1,
      deliveryDate: '2026-12-15',
      deliveryRiderId: 1,
    });
    const { id } = created.order;
    assert.ok(id > 20000, 'global ID allocation must continue above the seeded ids (never reuse)');
    assert.equal(created.meta.writeNode, 'central');
    assert.deepEqual(created.replication, { status: 'pending' });

    // T1 holds the global lock while its local transaction stays open for HOLD_MS.
    const HOLD_MS = 400;
    let t1Written;
    const t1HasWritten = new Promise((resolve) => {
      t1Written = resolve;
    });
    const t1 = coordinator.updateOrder(id, { deliveryRiderId: 111 }, {
      hooks: {
        afterWrite: async () => {
          t1Written();
          await delay(HOLD_MS);
        },
      },
    });
    await t1HasWritten;
    const t2 = coordinator.updateOrder(id, { deliveryRiderId: 222 });

    const [r1, r2] = await Promise.all([t1, t2]);
    assert.equal(r1.order.deliveryRiderId, 111);
    assert.equal(r2.before.deliveryRiderId, 111, 'T2 must observe T1\'s committed write (no lost update)');
    assert.equal(r2.order.deliveryRiderId, 222);
    assert.ok(
      r2.meta.lockWaitMs >= HOLD_MS * 0.75,
      `T2 should wait for T1's global lock (waited ${r2.meta.lockWaitMs} ms)`
    );

    // A writer that cannot get the lock within LOCK_TIMEOUT_S fails fast with 409 LOCK_TIMEOUT.
    const impatient = createTransactionCoordinator({
      config: { ...config, transactions: { ...config.transactions, lockTimeoutS: 1 } },
      poolManager: manager,
    });
    let holderWritten;
    const holderHasWritten = new Promise((resolve) => {
      holderWritten = resolve;
    });
    const holder = coordinator.updateOrder(id, { userId: 7 }, {
      hooks: {
        afterWrite: async () => {
          holderWritten();
          await delay(1600);
        },
      },
    });
    await holderHasWritten;
    await assert.rejects(
      impatient.updateOrder(id, { userId: 8 }),
      (err) => err.status === 409 && err.code === 'LOCK_TIMEOUT'
    );
    await holder;

    const deleted = await coordinator.deleteOrder(id);
    assert.equal(deleted.deleted.userId, 7);
    await assert.rejects(coordinator.deleteOrder(id), (err) => err.status === 404);
  } finally {
    await removeCoordinatorFixtures();
  }

  const [rows] = await manager.execute('central', 'SELECT COUNT(*) AS total, MAX(id) AS maxId FROM Orders');
  assert.equal(Number(rows[0].total), 20000);
  assert.equal(Number(rows[0].maxId), 20000);
  const [locks] = await manager.execute('central', "SELECT IS_USED_LOCK('rr:alloc') AS allocHolder");
  assert.equal(locks[0].allocHolder, null, 'no global lock may stay held after the test');
});

async function readAllocatorMark() {
  const [rows] = await manager.execute('central', "SELECT nextId FROM OrderIdAllocator WHERE name = 'Orders'");
  return Number(rows[0].nextId);
}

async function readCopy(nodeKey, id) {
  const [rows] = await manager.execute(
    nodeKey,
    'SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM Orders WHERE id = ?',
    [id]
  );
  return rows[0] ? { ...rows[0], id: Number(rows[0].id) } : null;
}

test('integration (identity): ids are unique across app instances and never reused after deleting the highest', async () => {
  const { createStandInReplicator } = require('../scripts/concurrency/replicator');
  // Two pool managers + two coordinators = two independent app processes that only
  // share Node 1 (GET_LOCK + the OrderIdAllocator row).
  const otherManager = createPoolManager(config);
  const replicatorA = createStandInReplicator({ poolManager: manager, lockTimeoutS: 5 });
  const replicatorB = createStandInReplicator({ poolManager: otherManager, lockTimeoutS: 5 });
  const appA = createTransactionCoordinator({ config, poolManager: manager, replicationManager: replicatorA });
  const appB = createTransactionCoordinator({ config, poolManager: otherManager, replicationManager: replicatorB });
  const tag = `${ITEST_PREFIX}ID-${process.pid}-`;
  const fields = (n) => ({ orderNumber: `${tag}${n}`, userId: 42, deliveryDate: '2026-12-24', deliveryRiderId: 7 });
  const evidence = [];

  await removeCoordinatorFixtures();
  try {
    const markBefore = await readAllocatorMark();
    evidence.push(`mark before: ${markBefore}`);

    // 1. Concurrent creates from two separate apps -> unique, contiguous ids.
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => (i % 2 === 0 ? appA : appB).createOrder(fields(`C${i}`)))
    );
    const ids = results.map((r) => r.order.id).sort((a, b) => a - b);
    evidence.push(`concurrent ids: ${ids.join(',')}`);
    assert.equal(new Set(ids).size, 8, 'every concurrent create must get a distinct id');
    assert.ok(ids[0] >= markBefore, 'ids come from the high-water mark');
    for (const r of results) {
      const { id } = r.order;
      const fragment = id % 2 === 1 ? 'odd' : 'even';
      const other = fragment === 'odd' ? 'even' : 'odd';
      assert.equal(r.placement.fragmentNode, fragment);
      assert.deepEqual(await readCopy('central', id), { id, ...fields(r.order.orderNumber.slice(tag.length)) });
      assert.deepEqual(await readCopy(fragment, id), await readCopy('central', id), 'fragment copy matches');
      assert.equal(await readCopy(other, id), null, 'row must not appear on the wrong fragment');
    }

    // 2. Duplicate orderNumber (case-insensitive) from the other app -> 409, mark unchanged.
    const markBeforeDup = await readAllocatorMark();
    await assert.rejects(
      appB.createOrder(fields('C0'.toLowerCase())),
      (err) => err.status === 409 && err.code === 'CONFLICT'
    );
    assert.equal(await readAllocatorMark(), markBeforeDup);
    evidence.push('duplicate orderNumber: 409 CONFLICT, mark unchanged');

    // 3. Delete the highest id, then create again: the deleted id is never reissued.
    const highest = ids.at(-1);
    const deleted = await appA.deleteOrder(highest);
    const staleDelete = { op: 'delete', id: highest, before: deleted.deleted, after: null, sourceNode: 'central' };
    const reborn = await appB.createOrder(fields('AFTER-DELETE'));
    evidence.push(`deleted highest ${highest}; next create got ${reborn.order.id}`);
    assert.ok(reborn.order.id > highest, `expected > ${highest}, got ${reborn.order.id}`);

    // 4. A delayed replication/recovery delete for the old order is replayed late.
    await replicatorA.replicateMutation(staleDelete);
    await replicatorA.replicateMutation({ ...staleDelete, sourceNode: deleted.placement.fragmentNode });
    const rebornCopy = await readCopy('central', reborn.order.id);
    assert.deepEqual(rebornCopy, { id: reborn.order.id, ...fields('AFTER-DELETE') });
    assert.deepEqual(await readCopy(reborn.placement.fragmentNode, reborn.order.id), rebornCopy);
    evidence.push(`stale delete for ${highest} replayed on both copies; order ${reborn.order.id} intact`);

    // 5. A create that rolls back after allocating leaves the mark untouched.
    const markBeforeRollback = await readAllocatorMark();
    await assert.rejects(
      appA.createOrder(fields('ROLLBACK'), {
        hooks: {
          afterWrite: async () => {
            throw new Error('forced failure after INSERT');
          },
        },
      })
    );
    assert.equal(await readAllocatorMark(), markBeforeRollback, 'rollback restores the mark');
    const [rolledBack] = await manager.execute('central', 'SELECT COUNT(*) AS n FROM Orders WHERE orderNumber = ?', [
      `${tag}ROLLBACK`,
    ]);
    assert.equal(Number(rolledBack[0].n), 0);
    evidence.push(`forced rollback: mark stayed ${markBeforeRollback}, no row written`);

    // 6. Retry after rollback succeeds with the id that was not consumed.
    const retried = await appA.createOrder(fields('ROLLBACK'));
    assert.equal(retried.order.id, markBeforeRollback);
    evidence.push(`retry after rollback got ${retried.order.id}; mark now ${await readAllocatorMark()}`);
  } finally {
    await removeCoordinatorFixtures();
    await otherManager.close();
    console.log(`[identity evidence] ${evidence.join(' | ')}`);
  }

  const [rows] = await manager.execute('central', 'SELECT COUNT(*) AS total, MAX(id) AS maxId FROM Orders');
  assert.equal(Number(rows[0].total), 20000);
  assert.equal(Number(rows[0].maxId), 20000);
  assert.ok((await readAllocatorMark()) > 20000, 'the mark stays above every id ever issued');
});

test('integration (pool): acquisition is bounded when every connection is busy, and the pool recovers', async () => {
  const small = createPoolManager({ ...config, pool: { ...config.pool, connectionLimit: 2 } });
  try {
    const held = [await small.acquireConnection('central'), await small.acquireConnection('central')];

    const startedAt = Date.now();
    await assert.rejects(
      small.acquireConnection('central', { timeoutMs: 300 }),
      (err) => err instanceof DatabaseError && err.code === 'POOL_ACQUIRE_TIMEOUT' && err.isTimeout
    );
    const waited = Date.now() - startedAt;
    assert.ok(waited >= 280 && waited < 2000, `acquire gave up after ${waited} ms`);

    // Freeing a connection lets the abandoned waiter take it and hand it straight back.
    held[0].release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    held[1].release();

    // Both slots are usable again: no connection leaked to the timed-out caller.
    const again = [
      await small.acquireConnection('central', { timeoutMs: 1000 }),
      await small.acquireConnection('central', { timeoutMs: 1000 }),
    ];
    const [rows] = await again[0].query('SELECT 1 AS ok');
    assert.equal(rows[0].ok, 1);
    again.forEach((conn) => conn.release());
  } finally {
    await small.close();
  }
});

test('integration (TLS driver-level): rejects untrusted CA and verifies trusted container CA over mysql2', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-live-tls-'));
  const wrongCaPath = path.join(tmpDir, 'wrong-ca.pem');
  const realCaPath = path.join(tmpDir, 'node1-ca.pem');

  let wrongTlsManager;
  let validTlsManager;

  try {
    // Extract the public CA certificate from node1-central (trusted root) and from
    // node2-odd (independent root) to test real X.509 CA verification and rejection.
    const containerCa = execFileSync(
      'docker',
      ['compose', 'exec', '-T', 'node1-central', 'cat', '/var/lib/mysql/ca.pem'],
      { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' }
    );
    fs.writeFileSync(realCaPath, containerCa, 'utf8');

    const node2Ca = execFileSync(
      'docker',
      ['compose', 'exec', '-T', 'node2-odd', 'cat', '/var/lib/mysql/ca.pem'],
      { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' }
    );
    fs.writeFileSync(wrongCaPath, node2Ca, 'utf8');

    const wrongCfg = {
      ...config,
      databases: {
        ...config.databases,
        central: {
          ...config.databases.central,
          tlsMode: 'verify_ca',
          sslCa: wrongCaPath,
        },
      },
    };
    wrongTlsManager = createPoolManager(wrongCfg);
    await assert.rejects(
      () => wrongTlsManager.execute('central', 'SELECT 1'),
      (err) =>
        err instanceof DatabaseError &&
        err.isConnectionError === false &&
        (TLS_REJECT_CODES.has(err.code) || /certificate|self[- ]signed|unable to verify/i.test(err.message))
    );

    const validCfg = {
      ...config,
      databases: {
        ...config.databases,
        central: {
          ...config.databases.central,
          tlsMode: 'verify_ca',
          sslCa: realCaPath,
        },
      },
    };
    validTlsManager = createPoolManager(validCfg);
    const [sslRows] = await validTlsManager.execute(
      'central',
      "SHOW SESSION STATUS LIKE 'Ssl_cipher'"
    );
    assert.equal(sslRows.length, 1);
    assert.ok(sslRows[0].Value && sslRows[0].Value.length > 0);
  } finally {
    if (wrongTlsManager) await wrongTlsManager.close();
    if (validTlsManager) await validTlsManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('integration: graceful pool shutdown rejects subsequent operations', async () => {
  const tempManager = createPoolManager(config);
  const [rows] = await tempManager.execute('even', 'SELECT 1 AS ok');
  assert.equal(rows[0].ok, 1);

  await tempManager.close();
  assert.equal(tempManager.isClosed(), true);

  await assert.rejects(
    () => tempManager.execute('even', 'SELECT 1 AS ok'),
    (err) => err instanceof DatabaseError && err.code === 'POOL_CLOSED'
  );
});

// ---------------------------------------------------------------------------
// Central outage and lock-session loss (docs/CONCURRENCY_DESIGN.md §3.8).
// "Central down" for an app instance = its Node 1 pool points at a closed local
// port, so it gets a real ECONNREFUSED while the other instances (and this test's
// own `manager`) still see the real Node 1. Each instance is wired like the app:
// real replication + real recovery manager attached to its coordinator.
// ---------------------------------------------------------------------------

const CLOSED_PORT = 3399;
const OUTAGE_PREFIX = `${ITEST_PREFIX}OUT-`;
const quiet = { log() {}, error() {} };

function createAppInstance({ centralDown = false } = {}) {
  const { createReplicationManager } = require('../src/replication');
  const { createRecoveryManager } = require('../src/recovery');
  const cfg = centralDown
    ? { ...config, databases: { ...config.databases, central: { ...config.databases.central, port: CLOSED_PORT } } }
    : config;
  const poolManager = createPoolManager(cfg);
  const replicationManager = createReplicationManager({ config: cfg, poolManager });
  const recovery = createRecoveryManager({ config: cfg, poolManager, logger: quiet });
  const coordinator = createTransactionCoordinator({ config: cfg, poolManager, replicationManager, recoveryManager: recovery });
  recovery.attachCoordinator(coordinator);
  return { coordinator, recovery, poolManager, close: () => poolManager.close() };
}

async function readCopies(id) {
  const fragment = id % 2 === 1 ? 'odd' : 'even';
  return { central: await readCopy('central', id), fragment: await readCopy(fragment, id), fragmentNode: fragment };
}

async function pendingLog(id) {
  const out = [];
  for (const nodeKey of ['central', 'odd', 'even']) {
    try {
      const [rows] = await manager.execute(
        nodeKey,
        "SELECT seq, op, target_node, reason, status FROM RecoveryLog WHERE order_id = ? ORDER BY seq",
        [id]
      );
      for (const r of rows) out.push({ logNode: nodeKey, ...r, seq: Number(r.seq) });
    } catch (err) {
      if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }
  }
  return out;
}

async function removeOutageFixtures(ids) {
  for (const nodeKey of ['central', 'odd', 'even']) {
    if (ids.length) {
      await manager
        .query(nodeKey, `DELETE FROM RecoveryLog WHERE order_id IN (${ids.map(Number).join(',')})`)
        .catch((err) => {
          if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
        });
    }
    await manager.execute(nodeKey, 'DELETE FROM Orders WHERE orderNumber LIKE ?', [`${OUTAGE_PREFIX}%`]);
  }
}

/** Connection id holding a user lock on a node (NULL when free). */
async function lockHolder(nodeKey, name) {
  const [rows] = await manager.execute(nodeKey, 'SELECT IS_USED_LOCK(?) AS holder', [name]);
  return rows[0].holder === null ? null : Number(rows[0].holder);
}

async function killConnection(nodeKey, connectionId) {
  assert.ok(Number.isSafeInteger(connectionId) && connectionId > 0);
  await manager.query(nodeKey, `KILL ${connectionId}`);
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const [rows] = await manager.execute(
      nodeKey,
      'SELECT COUNT(*) AS alive FROM information_schema.PROCESSLIST WHERE ID = ?',
      [connectionId]
    );
    if (Number(rows[0].alive) === 0) return;
    await delay(10);
  }
  throw new Error(`Killed connection ${connectionId} on ${nodeKey} remained in PROCESSLIST after 2000ms`);
}

test('integration (central outage): degraded writers serialize on the fragment lock across app instances; FR-1 logs, FR-2 replay reconciles', async () => {
  const healthy = createAppInstance();
  const downA = createAppInstance({ centralDown: true });
  const downB = createAppInstance({ centralDown: true });
  const evidence = [];
  const ids = [];
  try {
    const seed = await healthy.coordinator.createOrder({
      orderNumber: `${OUTAGE_PREFIX}${process.pid}-A`, userId: 1, deliveryDate: '2026-12-01', deliveryRiderId: 1,
    });
    const { id } = seed.order;
    ids.push(id);
    const fragmentNode = seed.placement.fragmentNode;
    assert.equal(seed.replication.status, 'applied');
    evidence.push(`fixture ${id} on central+${fragmentNode}`);

    // 1. Creates and orderNumber changes need central -> 503, nothing written.
    for (const attempt of [
      () => downA.coordinator.createOrder({ orderNumber: `${OUTAGE_PREFIX}${process.pid}-NEW`, userId: 1, deliveryDate: '2026-12-01', deliveryRiderId: 1 }),
      () => downA.coordinator.updateOrder(id, { orderNumber: `${OUTAGE_PREFIX}${process.pid}-REN` }),
    ]) {
      await assert.rejects(attempt(), (err) => err.status === 503 && err.code === 'CENTRAL_UNAVAILABLE');
    }
    assert.equal((await readCopies(id)).fragment.orderNumber, `${OUTAGE_PREFIX}${process.pid}-A`);
    evidence.push('create + orderNumber change while central down: 503 CENTRAL_UNAVAILABLE, nothing written');

    // 2. FR-1: two degraded instances update the same order; B must wait for A's fragment lock.
    const HOLD_MS = 400;
    let aWritten;
    const aHasWritten = new Promise((resolve) => { aWritten = resolve; });
    const a = downA.coordinator.updateOrder(id, { deliveryRiderId: 111 }, {
      hooks: { afterWrite: async () => { aWritten(); await delay(HOLD_MS); } },
    });
    await aHasWritten;
    const b = downB.coordinator.updateOrder(id, { userId: 222 });
    const [ra, rb] = await Promise.all([a, b]);

    for (const r of [ra, rb]) {
      assert.deepEqual(r.meta.coordination, { mode: 'degraded', lockNodes: [fragmentNode] });
      assert.equal(r.meta.writeNode, fragmentNode);
      assert.equal(r.recovery.logged, true);
      assert.equal(r.recovery.targetNode, 'central');
    }
    // A really attempted the write into central and it failed (FR-1).
    assert.equal(ra.replication.status, 'failed', 'propagation to central fails while it is down');
    // B found A's entry still pending for central, so it was queued behind it.
    assert.deepEqual(rb.replication, { status: 'pending', code: 'QUEUED_BEHIND_PENDING' });
    assert.equal(rb.before.deliveryRiderId, 111, 'B saw A\'s committed write: no lost update');
    assert.ok(rb.meta.lockWaitMs >= HOLD_MS * 0.75, `B waited on the fragment lock (${rb.meta.lockWaitMs} ms)`);
    let copies = await readCopies(id);
    assert.equal(copies.fragment.deliveryRiderId, 111);
    assert.equal(copies.fragment.userId, 222);
    assert.equal(copies.central.deliveryRiderId, 1, 'central missed both writes');
    assert.equal(copies.central.userId, 1);
    let log = await pendingLog(id);
    assert.deepEqual(log.map((e) => [e.logNode, e.op, e.target_node, e.reason, e.status]), [
      [fragmentNode, 'update', 'central', 'central_unreachable_degraded', 'pending'],
      [fragmentNode, 'update', 'central', 'queued_behind_pending', 'pending'],
    ]);
    evidence.push(`FR-1: degraded A(rider 111, replication ${ra.replication.status}) then B(user 222, ${rb.replication.code}) on ${fragmentNode}; B waited ${rb.meta.lockWaitMs} ms; central unchanged; 2 pending log entries`);

    // 3. A healthy instance and a degraded one write the same order: still serialized
    //    (they share the fragment lock). The healthy write queues behind the backlog.
    let hWritten;
    const hHasWritten = new Promise((resolve) => { hWritten = resolve; });
    const h = healthy.coordinator.updateOrder(id, { deliveryRiderId: 333 }, {
      hooks: { afterWrite: async () => { hWritten(); await delay(HOLD_MS); } },
    });
    await hHasWritten;
    const d = downA.coordinator.updateOrder(id, { userId: 444 });
    const [rh, rd] = await Promise.all([h, d]);
    assert.deepEqual(rh.meta.coordination, { mode: 'normal', lockNodes: ['central', fragmentNode] });
    assert.equal(rh.meta.writeNode, fragmentNode, 'central is behind, so the healthy write goes to the current copy');
    assert.equal(rh.meta.reroutedFrom, 'central');
    assert.deepEqual(rh.replication, { status: 'pending', code: 'QUEUED_BEHIND_PENDING' }, 'not replicated past the backlog');
    assert.equal(rd.before.deliveryRiderId, 333, 'the degraded writer saw the healthy write');
    assert.ok(rd.meta.lockWaitMs >= HOLD_MS * 0.75, `degraded writer waited on the shared fragment lock (${rd.meta.lockWaitMs} ms)`);
    evidence.push(`mixed healthy+degraded on ${id}: serialized (degraded waited ${rd.meta.lockWaitMs} ms); healthy write rerouted central->${rh.meta.writeNode}, QUEUED_BEHIND_PENDING`);

    // 4. Reads of the order still work from the degraded instance (healthy copy).
    const { createReadRouter } = require('../src/access');
    const downConfig = { ...config, databases: { ...config.databases, central: { ...config.databases.central, port: CLOSED_PORT } } };
    const reader = createReadRouter({ config: downConfig, poolManager: downA.poolManager });
    const read = await reader.getOrder(id);
    assert.equal(JSON.stringify(read).includes('444'), true, 'degraded instance reads the current fragment copy');
    evidence.push('read of the order while central down: served from the fragment copy');

    // 5. FR-2: central is reachable for the healthy instance; replay catches it up in log order.
    log = await pendingLog(id);
    assert.equal(log.filter((e) => e.status === 'pending').length, 4);
    const replay = await healthy.recovery.replayPendingOperations({ targetNode: 'central' });
    const summary = replay.results[0];
    assert.equal(summary.status, 'completed');
    assert.equal(summary.applied, 4, 'every missed write is applied in log order');
    assert.equal(summary.skippedStale, 0, 'none is skipped as stale (no copy was written while behind)');
    copies = await readCopies(id);
    assert.deepEqual(copies.central, copies.fragment, 'independent check: central equals the fragment after replay');
    assert.equal(copies.central.deliveryRiderId, 333);
    assert.equal(copies.central.userId, 444);
    assert.equal(await healthy.recovery.hasPendingFor('central', id), false);
    evidence.push(`FR-2: replay applied=${summary.applied} stale=${summary.skippedStale}; central == ${fragmentNode} (rider 333, user 444)`);

    // 6. A degraded delete is logged and replayed too.
    const del = await downB.coordinator.deleteOrder(id);
    assert.equal(del.meta.coordination.mode, 'degraded');
    assert.equal((await readCopies(id)).fragment, null);
    assert.notEqual((await readCopies(id)).central, null);
    await healthy.recovery.replayPendingOperations({ targetNode: 'central' });
    copies = await readCopies(id);
    assert.equal(copies.central, null);
    assert.equal(copies.fragment, null);
    evidence.push('degraded delete: logged, then replayed; gone from both copies');
  } finally {
    await removeOutageFixtures(ids);
    await Promise.all([healthy.close(), downA.close(), downB.close()]);
    console.log(`[outage evidence] ${evidence.join(' | ')}`);
  }
});

test('integration (lock loss): killed lock sessions never yield a false success or an unsafe retry', async () => {
  const app = createAppInstance();
  const other = createAppInstance();
  const evidence = [];
  const ids = [];
  try {
    const seed = await app.coordinator.createOrder({
      orderNumber: `${OUTAGE_PREFIX}${process.pid}-K`, userId: 1, deliveryDate: '2026-12-02', deliveryRiderId: 1,
    });
    const { id } = seed.order;
    ids.push(id);
    const fragmentNode = seed.placement.fragmentNode;
    const lockName = `rr:order:${id}`;

    // 1. Central lock session killed mid fragment write: the fragment lock still
    //    covers the write, and a second writer is still serialized behind it.
    const HOLD_MS = 400;
    let written;
    const hasWritten = new Promise((resolve) => { written = resolve; });
    const first = app.coordinator.updateOrder(id, { deliveryRiderId: 501 }, {
      servingNode: fragmentNode,
      hooks: {
        afterWrite: async () => {
          const centralHolder = await lockHolder('central', lockName);
          await killConnection('central', centralHolder);
          written();
          await delay(HOLD_MS);
        },
      },
    });
    await hasWritten;
    assert.equal(await lockHolder('central', lockName), null, 'the central lock is gone');
    const second = other.coordinator.updateOrder(id, { userId: 502 }, { servingNode: fragmentNode });
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.order.deliveryRiderId, 501);
    assert.equal(r2.before.deliveryRiderId, 501, 'second writer saw the first: still serialized');
    assert.ok(r2.meta.lockWaitMs >= HOLD_MS * 0.5, `second writer waited on the fragment lock (${r2.meta.lockWaitMs} ms)`);
    assert.ok(['applied', 'failed'].includes(r1.replication.status));
    if (r1.replication.status === 'failed') assert.equal(r1.recovery.logged, true, 'a failed propagation is logged, never reported applied');
    evidence.push(`central session killed mid-write: commit kept under fragment lock; second writer waited ${r2.meta.lockWaitMs} ms; replication=${r1.replication.status}`);

    // 2. The fragment session (which holds the lock AND runs the tx) killed mid-tx:
    //    the write fails, nothing commits, nothing is propagated, logged or retried.
    const beforeKill = await readCopies(id);
    const logBefore = (await pendingLog(id)).length;
    const err = await app.coordinator.updateOrder(id, { deliveryRiderId: 777 }, {
      servingNode: fragmentNode,
      hooks: {
        afterWrite: async () => {
          await killConnection(fragmentNode, await lockHolder(fragmentNode, lockName));
        },
      },
    }).catch((e) => e);
    assert.ok(err instanceof Error, 'the write must fail');
    const afterKill = await readCopies(id);
    assert.deepEqual(afterKill, beforeKill, 'neither copy changed');
    assert.equal((await pendingLog(id)).length, logBefore, 'nothing logged as committed');
    evidence.push(`fragment lock session killed mid-tx: error ${err.code || err.name}${err.outcome ? '/' + err.outcome : ''}; copies unchanged; no log entry`);

    // 3. A create whose central session is killed mid-tx: error, no row, no ID consumed.
    const [markRows] = await manager.execute('central', "SELECT nextId FROM OrderIdAllocator WHERE name = 'Orders'");
    const markBefore = Number(markRows[0].nextId);
    const createErr = await app.coordinator.createOrder({
      orderNumber: `${OUTAGE_PREFIX}${process.pid}-KC`, userId: 1, deliveryDate: '2026-12-02', deliveryRiderId: 1,
    }, {
      hooks: { afterWrite: async () => killConnection('central', await lockHolder('central', 'rr:alloc')) },
    }).catch((e) => e);
    assert.ok(createErr instanceof Error);
    const [created] = await manager.execute('central', 'SELECT COUNT(*) AS n FROM Orders WHERE orderNumber = ?', [`${OUTAGE_PREFIX}${process.pid}-KC`]);
    assert.equal(Number(created[0].n), 0);
    const [markAfter] = await manager.execute('central', "SELECT nextId FROM OrderIdAllocator WHERE name = 'Orders'");
    assert.equal(Number(markAfter[0].nextId), markBefore, 'the killed transaction rolled back the ID mark');
    evidence.push(`create with central session killed mid-tx: error ${createErr.code || createErr.name}; no row; ID mark unchanged (${markBefore})`);

    // Every lock is free afterwards.
    assert.equal(await lockHolder('central', lockName), null);
    assert.equal(await lockHolder(fragmentNode, lockName), null);
    assert.equal(await lockHolder('central', 'rr:alloc'), null);
  } finally {
    await removeOutageFixtures(ids);
    await Promise.all([app.close(), other.close()]);
    console.log(`[lock-loss evidence] ${evidence.join(' | ')}`);
  }
});
