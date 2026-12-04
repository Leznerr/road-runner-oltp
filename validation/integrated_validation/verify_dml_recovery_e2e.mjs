import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const REPO_ROOT = process.cwd();
const { loadConfig } = require(path.join(REPO_ROOT, 'src/config'));
const { createPoolManager } = require(path.join(REPO_ROOT, 'src/db'));
const { createReplicationManager } = require(path.join(REPO_ROOT, 'src/replication'));
const { createRecoveryManager } = require(path.join(REPO_ROOT, 'src/recovery'));
const { createTransactionCoordinator } = require(path.join(REPO_ROOT, 'src/transactions'));

const ephemeralSecret = () => `${crypto.randomBytes(12).toString('hex')}Aa1!`;
const ROOT_PW = ephemeralSecret();
const APP_PW = ephemeralSecret();
const DML_PW = ephemeralSecret();
const PREFIX = `rrpr37-${process.pid}`;
const CONTAINERS = [
  { key: 'central', name: `${PREFIX}-central`, port: 13501, db: 'roadrunner_central' },
  { key: 'odd', name: `${PREFIX}-odd`, port: 13502, db: 'roadrunner_shard_odd' },
  { key: 'even', name: `${PREFIX}-even`, port: 13503, db: 'roadrunner_shard_even' },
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
  const logs = spawnSync('docker', ['logs', '--tail', '20', containerName], { encoding: 'utf8', windowsHide: true });
  throw new Error(`Timed out waiting for MySQL in ${containerName}: ${logs.stderr || logs.stdout}`);
}

function buildNodeConfig(nodeId, usersByNode) {
  const env = {
    NODE_ENV: 'development',
    NODE_ID: nodeId,
    APP_HOST: '127.0.0.1',
    APP_PORT: '3099',
    DB_POOL_LIMIT: '8',
    DB_QUEUE_LIMIT: '50',
    DB_CONNECT_TIMEOUT_MS: '1500',
    DB_QUERY_TIMEOUT_MS: '5000',
    DB_ACQUIRE_TIMEOUT_MS: '3000',
    TX_ISOLATION_LEVEL: 'READ COMMITTED',
    LOCK_TIMEOUT_S: '5',
    DB_CENTRAL_HOST: '127.0.0.1',
    DB_CENTRAL_PORT: '13501',
    DB_CENTRAL_NAME: 'roadrunner_central',
    DB_CENTRAL_USER: usersByNode.central.user,
    DB_CENTRAL_PASSWORD: usersByNode.central.password,
    DB_CENTRAL_TLS_MODE: 'disabled',
    DB_CENTRAL_SSL_CA: '',
    DB_ODD_HOST: '127.0.0.1',
    DB_ODD_PORT: '13502',
    DB_ODD_NAME: 'roadrunner_shard_odd',
    DB_ODD_USER: usersByNode.odd.user,
    DB_ODD_PASSWORD: usersByNode.odd.password,
    DB_ODD_TLS_MODE: 'disabled',
    DB_ODD_SSL_CA: '',
    DB_EVEN_HOST: '127.0.0.1',
    DB_EVEN_PORT: '13503',
    DB_EVEN_NAME: 'roadrunner_shard_even',
    DB_EVEN_USER: usersByNode.even.user,
    DB_EVEN_PASSWORD: usersByNode.even.password,
    DB_EVEN_TLS_MODE: 'disabled',
    DB_EVEN_SSL_CA: '',
  };
  return loadConfig({ env, loadFile: false });
}

function makeStack(nodeId, usersByNode) {
  const config = buildNodeConfig(nodeId, usersByNode);
  const poolManager = createPoolManager(config);
  const replicationManager = createReplicationManager({ config, poolManager });
  const recovery = createRecoveryManager({ config, poolManager, logger: quiet });
  const coordinator = createTransactionCoordinator({
    config,
    poolManager,
    replicationManager,
    recoveryManager: recovery,
  });
  recovery.attachCoordinator(coordinator);
  return { poolManager, replicationManager, recovery, coordinator, close: () => poolManager.close() };
}

async function readOrderDirect(poolManager, nodeKey, id) {
  const [rows] = await poolManager.execute(
    nodeKey,
    'SELECT id, orderNumber, userId, DATE_FORMAT(deliveryDate, "%Y-%m-%d") AS deliveryDate, deliveryRiderId FROM Orders WHERE id = ?',
    [id]
  );
  return rows[0] ? { ...rows[0], id: Number(rows[0].id) } : null;
}

async function main() {
  const schemaSql = fs.readFileSync(path.join(REPO_ROOT, 'sql/01_schema.sql'), 'utf8');
  const recoverySql = fs.readFileSync(path.join(REPO_ROOT, 'sql/04_recovery_log.sql'), 'utf8');
  const allocatorSql = fs.readFileSync(path.join(REPO_ROOT, 'sql/05_order_id_allocator.sql'), 'utf8');
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();

  for (const c of CONTAINERS) {
    docker([
      'run', '-d',
      '--name', c.name,
      '-p', `${c.port}:3306`,
      '-e', `MYSQL_ROOT_PASSWORD=${ROOT_PW}`,
      'mysql:8.0.46',
      '--innodb-buffer-pool-size=64M',
    ]);
  }

  let stackCentral;
  let stackOdd;
  let stackDmlOnly;
  let stackMissingProbe;
  try {
    for (const c of CONTAINERS) {
      waitForMysql(c.name);
      const bootstrap = `
        CREATE DATABASE ${c.db} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
        CREATE USER 'rr_app'@'%' IDENTIFIED BY '${APP_PW}';
        GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, INDEX, ALTER ON ${c.db}.* TO 'rr_app'@'%';
        CREATE USER 'rr_peer_dml'@'%' IDENTIFIED BY '${DML_PW}';
        GRANT SELECT, INSERT, UPDATE, DELETE ON ${c.db}.* TO 'rr_peer_dml'@'%';
        FLUSH PRIVILEGES;
      `;
      docker(['exec', '-i', '-e', `MYSQL_PWD=${ROOT_PW}`, c.name, 'mysql', '-uroot'], bootstrap);
      docker(['exec', '-i', '-e', `MYSQL_PWD=${ROOT_PW}`, c.name, 'mysql', '-uroot', c.db], schemaSql);
      docker(['exec', '-i', '-e', `MYSQL_PWD=${ROOT_PW}`, c.name, 'mysql', '-uroot', c.db], recoverySql);
      if (c.key === 'central') {
        docker(['exec', '-i', '-e', `MYSQL_PWD=${ROOT_PW}`, c.name, 'mysql', '-uroot', c.db], allocatorSql);
      }
    }

    const appCreds = { user: 'rr_app', password: APP_PW };
    const dmlCreds = { user: 'rr_peer_dml', password: DML_PW };

    stackCentral = makeStack('central', { central: appCreds, odd: dmlCreds, even: dmlCreds });
    stackOdd = makeStack('odd', { central: dmlCreds, odd: appCreds, even: dmlCreds });
    stackDmlOnly = makeStack('central', { central: dmlCreds, odd: dmlCreds, even: dmlCreds });
    stackMissingProbe = makeStack('central', { central: appCreds, odd: dmlCreds, even: dmlCreds });

    const grantsObserved = {};
    for (const key of ['central', 'odd', 'even']) {
      const [rows] = await stackDmlOnly.poolManager.execute(key, 'SHOW GRANTS FOR CURRENT_USER()');
      const txt = rows.map((r) => Object.values(r)[0]).join('\n');
      assert.doesNotMatch(txt, /\b(CREATE|ALTER|DROP|ALL PRIVILEGES)\b/);
      assert.match(txt, /GRANT SELECT, INSERT, UPDATE, DELETE ON/);
      grantsObserved[key] = 'SELECT, INSERT, UPDATE, DELETE';
    }

    const created = await stackCentral.coordinator.createOrder({
      orderNumber: 'DML-TEST-1',
      userId: 101,
      deliveryDate: '2026-12-05',
      deliveryRiderId: 201,
    });
    assert.equal(created.order.id, 1);
    assert.equal(await stackDmlOnly.recovery.hasPendingFor('odd', 1), false);
    const healthyStatus = await stackDmlOnly.recovery.getStatus();
    assert.equal(healthyStatus.logs.every((l) => l.reachable), true);

    docker(['stop', CONTAINERS[1].name]);
    const failoverWrite = await stackOdd.coordinator.updateOrder(1, { deliveryRiderId: 303 });
    assert.equal(failoverWrite.meta.failover, true);
    assert.equal(await stackDmlOnly.recovery.hasPendingFor('odd', 1), true);

    docker(['start', CONTAINERS[1].name]);
    waitForMysql(CONTAINERS[1].name);
    const replayOdd = await stackDmlOnly.recovery.replayPendingOperations({ targetNode: 'odd' });
    assert.equal(replayOdd.results[0].applied, 1);
    assert.equal(await stackDmlOnly.recovery.hasPendingFor('odd', 1), false);
    assert.deepEqual(
      await readOrderDirect(stackDmlOnly.poolManager, 'central', 1),
      await readOrderDirect(stackDmlOnly.poolManager, 'odd', 1)
    );
    assert.equal((await readOrderDirect(stackDmlOnly.poolManager, 'odd', 1)).deliveryRiderId, 303);

    docker(['stop', CONTAINERS[0].name]);
    const degradedWrite = await stackOdd.coordinator.updateOrder(1, { userId: 404, deliveryRiderId: 505 });
    assert.equal(degradedWrite.meta.writeNode, 'odd');
    assert.equal(degradedWrite.meta.coordination.mode, 'degraded');
    assert.equal(degradedWrite.replication.status, 'failed');

    docker(['start', CONTAINERS[0].name]);
    waitForMysql(CONTAINERS[0].name);
    const statusAfterCentral = await stackDmlOnly.recovery.getStatus();
    assert.equal(statusAfterCentral.logs.every((l) => l.reachable), true);
    assert.equal(await stackDmlOnly.recovery.hasPendingFor('central', 1), true);

    const replayCentral = await stackDmlOnly.recovery.replayPendingOperations({ targetNode: 'central' });
    assert.equal(replayCentral.results[0].applied, 1);
    assert.equal(await stackDmlOnly.recovery.hasPendingFor('central', 1), false);
    const centralRowAfter = await readOrderDirect(stackDmlOnly.poolManager, 'central', 1);
    const oddRowAfter = await readOrderDirect(stackDmlOnly.poolManager, 'odd', 1);
    assert.deepEqual(centralRowAfter, oddRowAfter);
    assert.equal(centralRowAfter.userId, 404);
    assert.equal(centralRowAfter.deliveryRiderId, 505);

    docker(['exec', '-i', '-e', `MYSQL_PWD=${ROOT_PW}`, CONTAINERS[1].name, 'mysql', '-uroot', CONTAINERS[1].db], 'DROP TABLE RecoveryLog;');
    await assert.rejects(
      () => stackMissingProbe.recovery.hasPendingFor('central', 1),
      (err) => err && (err.code === 'ER_TABLEACCESS_DENIED_ERROR' || err.errno === 1142)
    );
    docker(['exec', '-i', '-e', `MYSQL_PWD=${ROOT_PW}`, CONTAINERS[1].name, 'mysql', '-uroot', CONTAINERS[1].db], recoverySql);
    assert.equal(await stackMissingProbe.recovery.hasPendingFor('central', 1), false);

    console.log(
      JSON.stringify(
        {
          status: 'PASS',
          commit,
          mysqlVersion: '8.0.46',
          grantsObserved,
          healthyAllReachable: true,
          failoverReplayIntoDmlOdd: { applied: replayOdd.results[0].applied, riderId: 303 },
          degradedReplayFromDmlOddToCentral: {
            applied: replayCentral.results[0].applied,
            userId: centralRowAfter.userId,
            riderId: centralRowAfter.deliveryRiderId,
          },
          missingTableOnDmlPeerRejectedWith1142ThenRecoveredOnRetry: true,
        },
        null,
        2
      )
    );
  } finally {
    await Promise.allSettled([
      stackCentral?.close(),
      stackOdd?.close(),
      stackDmlOnly?.close(),
      stackMissingProbe?.close(),
    ]);
    for (const c of CONTAINERS) {
      spawnSync('docker', ['rm', '-fv', c.name], { windowsHide: true });
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
