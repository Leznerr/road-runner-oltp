import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const REPO_ROOT = process.cwd();
const { loadConfig } = require(path.join(REPO_ROOT, 'src/config'));
const { createPoolManager } = require(path.join(REPO_ROOT, 'src/db'));
const { createReplicationManager } = require(path.join(REPO_ROOT, 'src/replication'));
const { createRecoveryManager } = require(path.join(REPO_ROOT, 'src/recovery'));
const { createTransactionCoordinator } = require(path.join(REPO_ROOT, 'src/transactions'));

const ROOT_PW = `Pr38VRoot#${crypto.randomBytes(6).toString('hex')}!1`;
const APP_PW = `Pr38VApp#${crypto.randomBytes(6).toString('hex')}!1`;
const DML_PW = `Pr38VDml#${crypto.randomBytes(6).toString('hex')}!1`;
const PREFIX = `rrpr38v-${process.pid}`;
const CONTAINERS = [
  { key: 'central', name: `${PREFIX}-central`, port: 13711, db: 'roadrunner_central' },
  { key: 'odd', name: `${PREFIX}-odd`, port: 13712, db: 'roadrunner_shard_odd' },
  { key: 'even', name: `${PREFIX}-even`, port: 13713, db: 'roadrunner_shard_even' },
];
const quiet = { log() {}, error() {} };

function docker(args, input = undefined) {
  const res = spawnSync('docker', args, { input, encoding: 'utf8', windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`docker ${args.join(' ')} failed: ${(res.stderr || res.stdout).trim()}`);
  }
  return res.stdout;
}

function waitForMysql(containerName) {
  for (let i = 0; i < 120; i += 1) {
    const res = spawnSync(
      'docker',
      ['exec', '-e', `MYSQL_PWD=${ROOT_PW}`, containerName, 'mysql', '-h127.0.0.1', '-uroot', '-e', 'SELECT 1'],
      { encoding: 'utf8', windowsHide: true }
    );
    if (res.status === 0) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
  throw new Error(`Timed out waiting for MySQL in ${containerName}`);
}

function buildConfig(nodeId) {
  return loadConfig({
    loadFile: false,
    env: {
      NODE_ENV: 'development',
      NODE_ID: nodeId,
      APP_HOST: '127.0.0.1',
      APP_PORT: '3099',
      DB_POOL_LIMIT: '8',
      DB_QUEUE_LIMIT: '50',
      DB_CONNECT_TIMEOUT_MS: '2000',
      DB_QUERY_TIMEOUT_MS: '5000',
      DB_ACQUIRE_TIMEOUT_MS: '3000',
      TX_ISOLATION_LEVEL: 'READ COMMITTED',
      LOCK_TIMEOUT_S: '5',
      DB_CENTRAL_HOST: '127.0.0.1',
      DB_CENTRAL_PORT: '13711',
      DB_CENTRAL_NAME: 'roadrunner_central',
      DB_CENTRAL_USER: nodeId === 'central' ? 'rr_app' : 'rr_peer_dml',
      DB_CENTRAL_PASSWORD: nodeId === 'central' ? APP_PW : DML_PW,
      DB_CENTRAL_TLS_MODE: 'disabled',
      DB_CENTRAL_SSL_CA: '',
      DB_ODD_HOST: '127.0.0.1',
      DB_ODD_PORT: '13712',
      DB_ODD_NAME: 'roadrunner_shard_odd',
      DB_ODD_USER: nodeId === 'odd' ? 'rr_app' : 'rr_peer_dml',
      DB_ODD_PASSWORD: nodeId === 'odd' ? APP_PW : DML_PW,
      DB_ODD_TLS_MODE: 'disabled',
      DB_ODD_SSL_CA: '',
      DB_EVEN_HOST: '127.0.0.1',
      DB_EVEN_PORT: '13713',
      DB_EVEN_NAME: 'roadrunner_shard_even',
      DB_EVEN_USER: nodeId === 'even' ? 'rr_app' : 'rr_peer_dml',
      DB_EVEN_PASSWORD: nodeId === 'even' ? APP_PW : DML_PW,
      DB_EVEN_TLS_MODE: 'disabled',
      DB_EVEN_SSL_CA: '',
    },
  });
}

async function readDirect(poolManager, nodeKey, id) {
  const [rows] = await poolManager.execute(
    nodeKey,
    'SELECT id, orderNumber, userId, DATE_FORMAT(deliveryDate, "%Y-%m-%d") AS deliveryDate, deliveryRiderId FROM Orders WHERE id = ?',
    [id]
  );
  return rows[0] ? { ...rows[0], id: Number(rows[0].id), userId: Number(rows[0].userId), deliveryRiderId: Number(rows[0].deliveryRiderId) } : null;
}

async function insertBoth(poolManager, row, nodes = ['central', 'odd']) {
  for (const nodeKey of nodes) {
    await poolManager.execute(
      nodeKey,
      'INSERT INTO Orders (id, orderNumber, userId, deliveryDate, deliveryRiderId) VALUES (?, ?, ?, ?, ?)',
      [row.id, row.orderNumber, row.userId, row.deliveryDate, row.deliveryRiderId]
    );
  }
}

async function main() {
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  const schemaSql = fs.readFileSync(path.join(REPO_ROOT, 'sql/01_schema.sql'), 'utf8');
  const recoverySql = fs.readFileSync(path.join(REPO_ROOT, 'sql/04_recovery_log.sql'), 'utf8');
  const allocatorSql = fs.readFileSync(path.join(REPO_ROOT, 'sql/05_order_id_allocator.sql'), 'utf8');

  for (const c of CONTAINERS) {
    docker(['run', '-d', '--name', c.name, '-p', `${c.port}:3306`, '-e', `MYSQL_ROOT_PASSWORD=${ROOT_PW}`, 'mysql:8.0.46', '--innodb-buffer-pool-size=64M']);
  }

  let poolA;
  let poolB;
  try {
    for (const c of CONTAINERS) {
      waitForMysql(c.name);
      const userSql = `
        CREATE DATABASE ${c.db} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
        CREATE USER 'rr_app'@'%' IDENTIFIED BY '${APP_PW}';
        GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, INDEX, ALTER ON ${c.db}.* TO 'rr_app'@'%';
        CREATE USER 'rr_peer_dml'@'%' IDENTIFIED BY '${DML_PW}';
        GRANT SELECT, INSERT, UPDATE, DELETE ON ${c.db}.* TO 'rr_peer_dml'@'%';
        FLUSH PRIVILEGES;
      `;
      docker(['exec', '-i', '-e', `MYSQL_PWD=${ROOT_PW}`, c.name, 'mysql', '-uroot'], userSql);
      docker(['exec', '-i', '-e', `MYSQL_PWD=${ROOT_PW}`, c.name, 'mysql', '-uroot', c.db], schemaSql);
      docker(['exec', '-i', '-e', `MYSQL_PWD=${ROOT_PW}`, c.name, 'mysql', '-uroot', c.db], recoverySql);
      if (c.key === 'central') {
        docker(['exec', '-i', '-e', `MYSQL_PWD=${ROOT_PW}`, c.name, 'mysql', '-uroot', c.db], allocatorSql);
      }
    }

    const cfgA = buildConfig('central');
    const cfgB = buildConfig('odd');
    poolA = createPoolManager(cfgA);
    poolB = createPoolManager(cfgB);

    const recA = createRecoveryManager({ config: cfgA, poolManager: poolA, logger: quiet });
    const coordA = createTransactionCoordinator({
      config: cfgA,
      poolManager: poolA,
      replicationManager: createReplicationManager({ config: cfgA, poolManager: poolA }),
      recoveryManager: recA,
    });
    recA.attachCoordinator(coordA);

    const recB = createRecoveryManager({ config: cfgB, poolManager: poolB, logger: quiet });
    const coordBReal = createTransactionCoordinator({
      config: cfgB,
      poolManager: poolB,
      replicationManager: createReplicationManager({ config: cfgB, poolManager: poolB }),
      recoveryManager: recB,
    });

    // === CHECK 1 & 2: Concurrent interrupted stale-batch replay (plus DML-only peer settlement on B) ===
    const o1 = { id: 1, orderNumber: 'PR38-CONC-1', userId: 10, deliveryDate: '2026-12-01', deliveryRiderId: 1 };
    await insertBoth(poolA, o1);
    await recA.logMissedWrite({
      op: 'update',
      id: 1,
      before: o1,
      after: { ...o1, deliveryRiderId: 2, assignedColumns: ['deliveryRiderId'] },
      sourceNode: 'central',
      targetNode: 'odd',
    });
    await recA.logMissedWrite({
      op: 'update',
      id: 1,
      before: { ...o1, deliveryRiderId: 2 },
      after: { ...o1, deliveryRiderId: 1, assignedColumns: ['deliveryRiderId'] },
      sourceNode: 'central',
      targetNode: 'odd',
    });

    let gateEntered;
    const bPaused = new Promise((r) => { gateEntered = r; });
    let releaseB;
    const waitB = new Promise((r) => { releaseB = r; });
    let bCalls = 0;
    recB.attachCoordinator({
      withGlobalLocks: async (names, fn, opts) => {
        bCalls += 1;
        if (bCalls === 1) {
          gateEntered();
          await waitB;
        } else if (bCalls === 2) {
          throw Object.assign(new Error('Interrupted before second entry'), { code: 'ECONNRESET' });
        }
        return coordBReal.withGlobalLocks(names, fn, opts);
      },
    });

    const bRun = recB.replayPendingOperations({ targetNode: 'odd' });
    await bPaused;

    const aReplay = await recA.replayPendingOperations({ targetNode: 'odd' });
    assert.equal(aReplay.results[0].applied, 2);
    assert.equal((await readDirect(poolA, 'central', 1)).deliveryRiderId, 1);
    assert.equal((await readDirect(poolA, 'odd', 1)).deliveryRiderId, 1);

    releaseB();
    const bReplay = await bRun;
    const cAfterB = await readDirect(poolA, 'central', 1);
    const oAfterB = await readDirect(poolA, 'odd', 1);
    const [o1Logs] = await poolA.execute('central', 'SELECT seq, status, attempts, last_error FROM RecoveryLog WHERE order_id = 1 ORDER BY seq');
    const followUp1 = await recA.replayPendingOperations({ targetNode: 'odd' });

    assert.equal(bReplay.results[0].applied, 0);
    assert.equal(bReplay.results[0].alreadyHandled, 1);
    assert.equal(bReplay.results[0].failed, 1);
    assert.equal(bReplay.results[0].status, 'stopped_on_error');
    assert.deepEqual(cAfterB, oAfterB);
    assert.equal(cAfterB.deliveryRiderId, 1);
    assert.deepEqual(o1Logs.map((r) => ({ status: r.status, attempts: Number(r.attempts) })), [
      { status: 'applied', attempts: 1 },
      { status: 'applied', attempts: 1 },
    ]);
    assert.equal(followUp1.results[0].applied, 0);
    assert.equal(followUp1.results[0].alreadyHandled, 0);

    // Restore default real coordinator on B
    recB.attachCoordinator(coordBReal);

    // === CHECK 3 & 5: Partial conflict + getStatus + persisted log accounting ===
    const o3 = { id: 3, orderNumber: 'PR38-PARTIAL-3', userId: 10, deliveryDate: '2026-12-01', deliveryRiderId: 1 };
    await insertBoth(poolA, o3);
    await poolA.execute('central', 'UPDATE Orders SET userId = 20, deliveryRiderId = 2 WHERE id = 3');
    await recA.logMissedWrite({
      op: 'update',
      id: 3,
      before: o3,
      after: { ...o3, userId: 20, deliveryRiderId: 2, assignedColumns: ['userId', 'deliveryRiderId'] },
      sourceNode: 'central',
      targetNode: 'odd',
    });
    await poolA.execute('odd', 'UPDATE Orders SET deliveryRiderId = 9 WHERE id = 3');
    await recB.logMissedWrite({
      op: 'update',
      id: 3,
      before: o3,
      after: { ...o3, deliveryRiderId: 9, assignedColumns: ['deliveryRiderId'] },
      sourceNode: 'odd',
      targetNode: 'central',
    });
    await poolA.execute('central', 'UPDATE RecoveryLog SET created_at = DATE_SUB(created_at, INTERVAL 2 SECOND) WHERE order_id = 3');

    const partialOddReplay = await recA.replayPendingOperations({ targetNode: 'odd' });
    const [o3Logs] = await poolA.execute('central', 'SELECT seq, status, attempts, last_error FROM RecoveryLog WHERE order_id = 3 ORDER BY seq');
    const partialStatus = await recA.getStatus();
    const centralLogView = partialStatus.logs.find((l) => l.logNode === 'central');
    const partialCountRow = centralLogView.counts.find((c) => c.targetNode === 'odd' && c.status === 'partially_applied');

    assert.equal(partialOddReplay.results[0].applied, 0);
    assert.equal(partialOddReplay.results[0].partiallyApplied, 1);
    assert.equal(partialOddReplay.results[0].details[0].outcome, 'partially_applied');
    assert.deepEqual(partialOddReplay.results[0].details[0].appliedColumns, ['userId']);
    assert.deepEqual(partialOddReplay.results[0].details[0].supersededColumns, ['deliveryRiderId']);
    assert.equal(o3Logs[0].status, 'skipped_stale');
    assert.ok(o3Logs[0].last_error.startsWith('PARTIAL_REPLAY:'));
    const parsedNote3 = JSON.parse(o3Logs[0].last_error.slice('PARTIAL_REPLAY:'.length));
    assert.deepEqual(parsedNote3.applied, ['userId']);
    assert.deepEqual(parsedNote3.superseded, ['deliveryRiderId']);
    assert.equal(partialCountRow?.count, 1);

    const partialCentralReplay = await recA.replayPendingOperations({ targetNode: 'central' });
    assert.equal(partialCentralReplay.results[0].applied, 1);
    const c3Final = await readDirect(poolA, 'central', 3);
    const o3Final = await readDirect(poolA, 'odd', 3);
    assert.deepEqual(c3Final, o3Final);
    assert.equal(c3Final.userId, 20);
    assert.equal(c3Final.deliveryRiderId, 9);

    // === CHECK 4: Failed settlement leaves pending work & retry converges ===
    const o5 = { id: 5, orderNumber: 'PR38-SETTLE-5', userId: 10, deliveryDate: '2026-12-01', deliveryRiderId: 1 };
    await insertBoth(poolA, o5);
    await recA.logMissedWrite({
      op: 'update',
      id: 5,
      before: o5,
      after: { ...o5, deliveryRiderId: 2, assignedColumns: ['deliveryRiderId'] },
      sourceNode: 'central',
      targetNode: 'odd',
    });
    await recA.logMissedWrite({
      op: 'update',
      id: 5,
      before: { ...o5, deliveryRiderId: 2 },
      after: { ...o5, deliveryRiderId: 3, assignedColumns: ['deliveryRiderId'] },
      sourceNode: 'central',
      targetNode: 'odd',
    });

    let failSettlementOnce = true;
    recA.attachCoordinator({
      withGlobalLocks: async (names, fn, opts) =>
        coordA.withGlobalLocks(
          names,
          async (sessions) => {
            const origExec = sessions.lockSession.connection.execute.bind(sessions.lockSession.connection);
            const wrappedConn = new Proxy(sessions.lockSession.connection, {
              get(target, prop, receiver) {
                if (prop === 'execute') {
                  return async (sql, params) => {
                    if (failSettlementOnce && String(sql).startsWith('UPDATE RecoveryLog SET status')) {
                      failSettlementOnce = false;
                      throw Object.assign(new Error('Simulated settlement failure'), { code: 'ECONNRESET' });
                    }
                    return origExec(sql, params);
                  };
                }
                const val = Reflect.get(target, prop, receiver);
                return typeof val === 'function' ? val.bind(target) : val;
              },
            });
            return fn({
              ...sessions,
              lockSession: { ...sessions.lockSession, connection: wrappedConn },
            });
          },
          opts
        ),
    });

    const settleFailRun = await recA.replayPendingOperations({ targetNode: 'odd' });
    recA.attachCoordinator(coordA);
    const [o5LogsMid] = await poolA.execute('central', 'SELECT seq, status, attempts, last_error FROM RecoveryLog WHERE order_id = 5 ORDER BY seq');
    const o5OddMid = await readDirect(poolA, 'odd', 5);
    assert.equal(settleFailRun.results[0].status, 'stopped_on_error');
    assert.equal(settleFailRun.results[0].failed, 1);
    assert.equal(o5OddMid.deliveryRiderId, 2);
    assert.equal(o5LogsMid.filter((r) => r.status === 'pending').length, 2);
    assert.equal(Number(o5LogsMid[0].attempts), 1);
    assert.equal(o5LogsMid[0].last_error, 'ECONNRESET');

    const settleRetryRun = await recA.replayPendingOperations({ targetNode: 'odd' });
    const o5OddFinal = await readDirect(poolA, 'odd', 5);
    const [o5LogsEnd] = await poolA.execute('central', 'SELECT seq, status, attempts, last_error FROM RecoveryLog WHERE order_id = 5 ORDER BY seq');
    assert.equal(settleRetryRun.results[0].status, 'completed');
    assert.equal(settleRetryRun.results[0].alreadyApplied, 1);
    assert.equal(settleRetryRun.results[0].applied, 1);
    assert.equal(o5OddFinal.deliveryRiderId, 3);
    assert.equal(o5LogsEnd.filter((r) => r.status === 'pending').length, 0);

    // === CHECK 6: Missing-insert and deleted-row scenarios ===
    // 6a: Missed insert + missed update on central->odd (odd starts missing)
    const o11 = { id: 11, orderNumber: 'PR38-INSUPD-11', userId: 30, deliveryDate: '2026-12-01', deliveryRiderId: 1 };
    await poolA.execute(
      'central',
      'INSERT INTO Orders (id, orderNumber, userId, deliveryDate, deliveryRiderId) VALUES (?, ?, ?, ?, ?)',
      [o11.id, o11.orderNumber, o11.userId, o11.deliveryDate, 5]
    );
    await recA.logMissedWrite({ op: 'insert', id: 11, before: null, after: o11, sourceNode: 'central', targetNode: 'odd' });
    await recA.logMissedWrite({
      op: 'update',
      id: 11,
      before: o11,
      after: { ...o11, deliveryRiderId: 5, assignedColumns: ['deliveryRiderId'] },
      sourceNode: 'central',
      targetNode: 'odd',
    });
    const insUpdRun = await recA.replayPendingOperations({ targetNode: 'odd' });
    assert.equal(insUpdRun.results[0].applied, 2);
    assert.deepEqual(await readDirect(poolA, 'central', 11), await readDirect(poolA, 'odd', 11));

    // 6b: Missed insert + missed delete on central->odd (odd starts missing)
    const o13 = { id: 13, orderNumber: 'PR38-INSDEL-13', userId: 30, deliveryDate: '2026-12-01', deliveryRiderId: 1 };
    await recA.logMissedWrite({ op: 'insert', id: 13, before: null, after: o13, sourceNode: 'central', targetNode: 'odd' });
    await recA.logMissedWrite({ op: 'delete', id: 13, before: o13, after: null, sourceNode: 'central', targetNode: 'odd' });
    const insDelRun = await recA.replayPendingOperations({ targetNode: 'odd' });
    assert.equal(insDelRun.results[0].applied, 2);
    assert.equal(await readDirect(poolA, 'central', 13), null);
    assert.equal(await readDirect(poolA, 'odd', 13), null);

    // 6c: Deleted row vs missed update (odd deleted 15; central missed update 15->odd)
    const o15 = { id: 15, orderNumber: 'PR38-DELUPD-15', userId: 30, deliveryDate: '2026-12-01', deliveryRiderId: 1 };
    await poolA.execute(
      'central',
      'INSERT INTO Orders (id, orderNumber, userId, deliveryDate, deliveryRiderId) VALUES (?, ?, ?, ?, ?)',
      [o15.id, o15.orderNumber, o15.userId, o15.deliveryDate, 9]
    );
    await recA.logMissedWrite({
      op: 'update',
      id: 15,
      before: o15,
      after: { ...o15, deliveryRiderId: 9, assignedColumns: ['deliveryRiderId'] },
      sourceNode: 'central',
      targetNode: 'odd',
    });
    await recB.logMissedWrite({ op: 'delete', id: 15, before: o15, after: null, sourceNode: 'odd', targetNode: 'central' });
    const delUpdOdd = await recA.replayPendingOperations({ targetNode: 'odd' });
    const delUpdCentral = await recA.replayPendingOperations({ targetNode: 'central' });
    const [o15Logs] = await poolA.execute('central', 'SELECT seq, status, last_error FROM RecoveryLog WHERE order_id = 15');
    assert.equal(delUpdOdd.results[0].skippedStale, 1);
    assert.equal(delUpdCentral.results[0].applied, 1);
    assert.equal(await readDirect(poolA, 'central', 15), null);
    assert.equal(await readDirect(poolA, 'odd', 15), null);
    assert.equal(o15Logs[0].status, 'skipped_stale');
    assert.ok(o15Logs[0].last_error.startsWith('STALE_REPLAY:'));

    // 6d: Degraded update vs central delete (central deleted 17; odd had degraded update)
    const o17 = { id: 17, orderNumber: 'PR38-DEGDEL-17', userId: 30, deliveryDate: '2026-12-01', deliveryRiderId: 1 };
    await poolA.execute(
      'odd',
      'INSERT INTO Orders (id, orderNumber, userId, deliveryDate, deliveryRiderId) VALUES (?, ?, ?, ?, ?)',
      [o17.id, o17.orderNumber, o17.userId, o17.deliveryDate, 8]
    );
    await recB.logMissedWrite({
      op: 'update',
      id: 17,
      before: o17,
      after: { ...o17, deliveryRiderId: 8, assignedColumns: ['deliveryRiderId'] },
      sourceNode: 'odd',
      targetNode: 'central',
    });
    await recA.logMissedWrite({ op: 'delete', id: 17, before: o17, after: null, sourceNode: 'central', targetNode: 'odd' });
    const degDelCentral = await recA.replayPendingOperations({ targetNode: 'central' });
    const degDelOdd = await recA.replayPendingOperations({ targetNode: 'odd' });
    assert.equal(degDelCentral.results[0].skippedStale, 1);
    assert.equal(degDelOdd.results[0].applied, 1);
    assert.equal(await readDirect(poolA, 'central', 17), null);
    assert.equal(await readDirect(poolA, 'odd', 17), null);

    // 6e: Stale insert against pre-existing conflicting row (never overwrites existing newer row)
    const o19 = { id: 19, orderNumber: 'PR38-STALEINS-19', userId: 40, deliveryDate: '2026-12-01', deliveryRiderId: 7 };
    await insertBoth(poolA, { ...o19, deliveryRiderId: 99 });
    await recA.logMissedWrite({ op: 'insert', id: 19, before: null, after: o19, sourceNode: 'central', targetNode: 'odd' });
    const staleInsRun = await recA.replayPendingOperations({ targetNode: 'odd' });
    const [o19Logs] = await poolA.execute('central', 'SELECT seq, status, last_error FROM RecoveryLog WHERE order_id = 19');
    assert.equal(staleInsRun.results[0].skippedStale, 1);
    assert.equal((await readDirect(poolA, 'odd', 19)).deliveryRiderId, 99);
    assert.equal(o19Logs[0].status, 'skipped_stale');
    assert.ok(o19Logs[0].last_error.startsWith('STALE_REPLAY:'));

    const finalStatus = await recA.getStatus();
    console.log(
      JSON.stringify(
        {
          testedCommit: commit,
          concurrentStaleBatch: {
            aReplay: aReplay.results[0],
            bReplay: bReplay.results[0],
            centralRiderAfterB: cAfterB.deliveryRiderId,
            oddRiderAfterB: oAfterB.deliveryRiderId,
            identical: cAfterB.deliveryRiderId === oAfterB.deliveryRiderId,
            o1Logs,
            followUp1: followUp1.results[0],
          },
          partialConflict: {
            oddReplay: partialOddReplay.results[0],
            centralReplay: partialCentralReplay.results[0],
            o3Logs,
            partialStatusCount: partialCountRow,
            c3Final,
            o3Final,
          },
          failedSettlement: {
            failRun: settleFailRun.results[0],
            midLogs: o5LogsMid,
            oddRiderMid: o5OddMid.deliveryRiderId,
            retryRun: settleRetryRun.results[0],
            endLogs: o5LogsEnd,
            oddRiderEnd: o5OddFinal.deliveryRiderId,
          },
          missingInsertAndDeletedRow: {
            insUpdApplied: insUpdRun.results[0].applied,
            insDelApplied: insDelRun.results[0].applied,
            delUpdOddSkippedStale: delUpdOdd.results[0].skippedStale,
            delUpdCentralApplied: delUpdCentral.results[0].applied,
            degDelCentralSkippedStale: degDelCentral.results[0].skippedStale,
            degDelOddApplied: degDelOdd.results[0].applied,
            staleInsSkippedStale: staleInsRun.results[0].skippedStale,
            staleInsLogError: o19Logs[0].last_error,
          },
          finalStatus: finalStatus.logs,
        },
        null,
        2
      )
    );
  } finally {
    await Promise.allSettled([poolA?.close(), poolB?.close()]);
    for (const c of CONTAINERS) {
      spawnSync('docker', ['rm', '-fv', c.name], { windowsHide: true });
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
