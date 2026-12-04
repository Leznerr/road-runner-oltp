import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const REPO_ROOT = process.cwd();
const { loadConfig } = require(path.join(REPO_ROOT, 'src/config'));
const { createPoolManager } = require(path.join(REPO_ROOT, 'src/db'));
const { startServer } = require(path.join(REPO_ROOT, 'src/server'));
const { createRecoveryManager } = require(path.join(REPO_ROOT, 'src/recovery'));

const ROOT_PW = `Pr39Root#${crypto.randomBytes(6).toString('hex')}!1`;
const APP_PW = `Pr39App#${crypto.randomBytes(6).toString('hex')}!1`;
const DML_PW = `Pr39Dml#${crypto.randomBytes(6).toString('hex')}!1`;
const PREFIX = `rrpr39-${process.pid}`;
const CONTAINERS = [
  { key: 'central', name: `${PREFIX}-central`, port: 13721, db: 'roadrunner_central' },
  { key: 'odd', name: `${PREFIX}-odd`, port: 13722, db: 'roadrunner_shard_odd' },
  { key: 'even', name: `${PREFIX}-even`, port: 13723, db: 'roadrunner_shard_even' },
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
      DB_CONNECT_TIMEOUT_MS: '1000',
      DB_QUERY_TIMEOUT_MS: '4000',
      DB_ACQUIRE_TIMEOUT_MS: '2000',
      TX_ISOLATION_LEVEL: 'READ COMMITTED',
      LOCK_TIMEOUT_S: '5',
      DB_CENTRAL_HOST: '127.0.0.1',
      DB_CENTRAL_PORT: '13721',
      DB_CENTRAL_NAME: 'roadrunner_central',
      DB_CENTRAL_USER: nodeId === 'central' ? 'rr_app' : 'rr_peer_dml',
      DB_CENTRAL_PASSWORD: nodeId === 'central' ? APP_PW : DML_PW,
      DB_CENTRAL_TLS_MODE: 'disabled',
      DB_CENTRAL_SSL_CA: '',
      DB_ODD_HOST: '127.0.0.1',
      DB_ODD_PORT: '13722',
      DB_ODD_NAME: 'roadrunner_shard_odd',
      DB_ODD_USER: nodeId === 'odd' ? 'rr_app' : 'rr_peer_dml',
      DB_ODD_PASSWORD: nodeId === 'odd' ? APP_PW : DML_PW,
      DB_ODD_TLS_MODE: 'disabled',
      DB_ODD_SSL_CA: '',
      DB_EVEN_HOST: '127.0.0.1',
      DB_EVEN_PORT: '13723',
      DB_EVEN_NAME: 'roadrunner_shard_even',
      DB_EVEN_USER: nodeId === 'even' ? 'rr_app' : 'rr_peer_dml',
      DB_EVEN_PASSWORD: nodeId === 'even' ? APP_PW : DML_PW,
      DB_EVEN_TLS_MODE: 'disabled',
      DB_EVEN_SSL_CA: '',
      RECOVERY_INTERVAL_MS: '0',
    },
  });
}

async function main() {
  const { readNotice } = await import(pathToFileURL(path.join(REPO_ROOT, 'public/js/orders.mjs')).href);
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  const schemaSql = fs.readFileSync(path.join(REPO_ROOT, 'sql/01_schema.sql'), 'utf8');
  const recoverySql = fs.readFileSync(path.join(REPO_ROOT, 'sql/04_recovery_log.sql'), 'utf8');
  const allocatorSql = fs.readFileSync(path.join(REPO_ROOT, 'sql/05_order_id_allocator.sql'), 'utf8');

  for (const c of CONTAINERS) {
    docker(['run', '-d', '--name', c.name, '-p', `${c.port}:3306`, '-e', `MYSQL_ROOT_PASSWORD=${ROOT_PW}`, 'mysql:8.0.46', '--innodb-buffer-pool-size=64M']);
  }

  let poolCentral;
  let runtimeOdd;
  let runtimeCentral;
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

    const cfgCentral = buildConfig('central');
    const cfgOdd = buildConfig('odd');
    poolCentral = createPoolManager(cfgCentral);
    const poolOdd = createPoolManager(cfgOdd);

    // Seed odd id 1 and even id 2 across central + fragments
    for (const row of [
      [1, 'PR39-E2E-1', 10, '2026-12-01', 1],
      [2, 'PR39-E2E-2', 20, '2026-12-02', 2],
    ]) {
      const frag = row[0] % 2 === 1 ? 'odd' : 'even';
      await poolCentral.execute('central', 'INSERT INTO Orders (id, orderNumber, userId, deliveryDate, deliveryRiderId) VALUES (?, ?, ?, ?, ?)', row);
      await poolCentral.execute(frag, 'INSERT INTO Orders (id, orderNumber, userId, deliveryDate, deliveryRiderId) VALUES (?, ?, ?, ?, ?)', row);
    }

    runtimeCentral = await startServer({ config: cfgCentral, poolManager: poolCentral, port: 0, startRecovery: false, logger: quiet });
    runtimeOdd = await startServer({ config: cfgOdd, poolManager: poolOdd, port: 0, startRecovery: false, logger: quiet });
    const urlCentral = `http://${runtimeCentral.address.address}:${runtimeCentral.address.port}`;
    const urlOdd = `http://${runtimeOdd.address.address}:${runtimeOdd.address.port}`;

    // 1. Clean cluster -> central answers with X-Read-Freshness: current (notice = null)
    const rCurrentList = await fetch(`${urlOdd}/api/orders?page=1&limit=10`);
    const rCurrentOne = await fetch(`${urlOdd}/api/orders/1`);
    assert.equal(rCurrentList.headers.get('x-read-source'), 'central');
    assert.equal(rCurrentList.headers.get('x-read-freshness'), 'current');
    assert.equal(readNotice(rCurrentList.headers), null);
    assert.equal(rCurrentOne.headers.get('x-read-source'), 'central');
    assert.equal(rCurrentOne.headers.get('x-read-freshness'), 'current');

    // 2. Central outage -> degraded write on odd logs central missed write -> fragment read is unverified
    docker(['stop', CONTAINERS[0].name]); // stop central
    const degWriteRes = await fetch(`${urlOdd}/api/orders/1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deliveryRiderId: 77 }),
    });
    const degWriteBody = await degWriteRes.json();
    assert.equal(degWriteRes.status, 200);
    assert.equal(degWriteBody.meta.coordination.mode, 'degraded');
    assert.equal(degWriteBody.recovery.logged, true);
    assert.equal(degWriteBody.recovery.targetNode, 'central');

    const rFragAll = await fetch(`${urlOdd}/api/orders?page=1&limit=10`);
    assert.equal(rFragAll.headers.get('x-read-source'), 'fragments');
    assert.equal(rFragAll.headers.get('x-read-freshness'), 'unverified');
    assert.equal(rFragAll.headers.get('x-read-missing'), null);
    assert.match(readNotice(rFragAll.headers).title, /out of date/i);

    // 3. Central + Even both down -> X-Read-Missing: even, X-Read-Freshness: unverified, incomplete warning
    docker(['stop', CONTAINERS[2].name]); // stop even
    const rPartialFrag = await fetch(`${urlOdd}/api/orders?page=1&limit=10`);
    assert.equal(rPartialFrag.headers.get('x-read-source'), 'fragments');
    assert.equal(rPartialFrag.headers.get('x-read-missing'), 'even');
    assert.equal(rPartialFrag.headers.get('x-read-freshness'), 'unverified');
    assert.match(readNotice(rPartialFrag.headers).title, /incomplete/i);
    assert.match(readNotice(rPartialFrag.headers).description, /even-numbered orders/i);

    // 4. Bring Central and Even back up, BEFORE replay -> central answers with X-Read-Freshness: catching-up
    docker(['start', CONTAINERS[0].name]);
    docker(['start', CONTAINERS[2].name]);
    waitForMysql(CONTAINERS[0].name);
    waitForMysql(CONTAINERS[2].name);

    const rCatchingList = await fetch(`${urlOdd}/api/orders?page=1&limit=10`);
    const rCatchingOne = await fetch(`${urlOdd}/api/orders/1`);
    const bodyCatchingOne = await rCatchingOne.json();
    assert.equal(rCatchingList.headers.get('x-read-source'), 'central');
    assert.equal(rCatchingList.headers.get('x-read-freshness'), 'catching-up');
    assert.equal(rCatchingOne.headers.get('x-read-freshness'), 'catching-up');
    assert.equal(bodyCatchingOne.deliveryRiderId, 1, 'central still lags before replay');
    assert.match(readNotice(rCatchingList.headers).title, /out of date/i);
    assert.match(readNotice(rCatchingList.headers).description, /recovery/i);

    // 5. Partial conflict from PR #38 + PR #39 interaction:
    // While odd->central update (rider=77) is still pending, commit a newer central update (userId=99, rider=55)
    // wait: central is behind on odd's 1, so first create a mixed conflict directly for order 1:
    // Log earlier central->odd { userId: 99, deliveryRiderId: 55 } & backdate it before odd->central { deliveryRiderId: 77 }.
    await poolCentral.execute('central', 'UPDATE Orders SET userId = 99, deliveryRiderId = 55 WHERE id = 1');
    await poolCentral.execute(
      'central',
      `INSERT INTO RecoveryLog (op, order_id, before_json, after_json, source_node, target_node, reason, created_at)
       VALUES ('update', 1, ?, ?, 'central', 'odd', 'simulated_conflict', DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 60 SECOND))`,
      [
        JSON.stringify({ id: 1, orderNumber: 'PR39-E2E-1', userId: 10, deliveryDate: '2026-12-01', deliveryRiderId: 1 }),
        JSON.stringify({ id: 1, orderNumber: 'PR39-E2E-1', userId: 99, deliveryDate: '2026-12-01', deliveryRiderId: 55, assignedColumns: ['userId', 'deliveryRiderId'] }),
      ]
    );

    // Replay ONLY target odd first -> partially_applied on odd, odd->central STILL pending!
    const replayOddRes = await fetch(`${urlCentral}/api/recovery/replay?target=odd`, { method: 'POST' });
    const replayOddBody = await replayOddRes.json();
    assert.equal(replayOddBody.results[0].partiallyApplied, 1, JSON.stringify(replayOddBody));

    // Central still has pending odd->central entry -> freshness on central MUST still be catching-up!
    const rAfterPartialOddOnly = await fetch(`${urlCentral}/api/orders/1`);
    assert.equal(rAfterPartialOddOnly.headers.get('x-read-freshness'), 'catching-up');

    // Now replay central -> applies odd's rider=77 onto central; both copies converge { userId: 99, deliveryRiderId: 77 }
    const replayCentralRes = await fetch(`${urlCentral}/api/recovery/replay?target=central`, { method: 'POST' });
    const replayCentralBody = await replayCentralRes.json();
    assert.equal(replayCentralBody.results[0].applied, 1);

    const statusRes = await fetch(`${urlCentral}/api/recovery/status`);
    const statusBody = await statusRes.json();
    const rAfterFullReplay = await fetch(`${urlCentral}/api/orders/1`);
    const bodyAfterFullReplay = await rAfterFullReplay.json();
    assert.equal(rAfterFullReplay.headers.get('x-read-freshness'), 'current');
    assert.equal(readNotice(rAfterFullReplay.headers), null);
    assert.equal(bodyAfterFullReplay.userId, 99);
    assert.equal(bodyAfterFullReplay.deliveryRiderId, 77);

    // 5b. Unresolved recovery conflict with ZERO pending logs MUST report unverified (never current)
    await poolCentral.execute('central', 'UPDATE Orders SET deliveryRiderId = 888 WHERE id = 2');
    await poolCentral.execute(
      'even',
      `INSERT INTO RecoveryLog (op, order_id, before_json, after_json, source_node, target_node, reason)
       VALUES ('update', 2, ?, ?, 'even', 'central', 'simulated_unresolved_divergence')`,
      [
        JSON.stringify({ id: 2, orderNumber: 'PR39-E2E-2', userId: 20, deliveryDate: '2026-12-02', deliveryRiderId: 2 }),
        JSON.stringify({ id: 2, orderNumber: 'PR39-E2E-2', userId: 20, deliveryDate: '2026-12-02', deliveryRiderId: 444, assignedColumns: ['deliveryRiderId'] }),
      ]
    );
    const unresolvedReplayRes = await fetch(`${urlCentral}/api/recovery/replay?target=central`, { method: 'POST' });
    const unresolvedReplayBody = await unresolvedReplayRes.json();
    assert.equal(unresolvedReplayBody.results[0].skippedStale, 1);

    const rUnresolvedList = await fetch(`${urlCentral}/api/orders?page=1&limit=10`);
    const rUnresolvedOne = await fetch(`${urlOdd}/api/orders/2`);
    assert.equal(rUnresolvedList.headers.get('x-read-source'), 'central');
    assert.equal(rUnresolvedList.headers.get('x-read-freshness'), 'unverified');
    assert.equal(rUnresolvedOne.headers.get('x-read-freshness'), 'unverified');
    assert.match(readNotice(rUnresolvedList.headers).title, /could not confirm/i);
    assert.match(readNotice(rUnresolvedList.headers).description, /unresolved conflicts/i);

    // Clean that outbox row and test source-side unresolved conflict on central->odd
    await poolCentral.execute('even', 'DELETE FROM RecoveryLog WHERE order_id = 2');
    assert.equal((await fetch(`${urlCentral}/api/orders/2`)).headers.get('x-read-freshness'), 'current');

    await poolCentral.execute('odd', 'UPDATE Orders SET deliveryRiderId = 777 WHERE id = 1');
    await poolCentral.execute(
      'central',
      `INSERT INTO RecoveryLog (op, order_id, before_json, after_json, source_node, target_node, reason)
       VALUES ('update', 1, ?, ?, 'central', 'odd', 'simulated_source_unresolved')`,
      [
        JSON.stringify({ id: 1, orderNumber: 'PR39-E2E-1', userId: 99, deliveryDate: '2026-12-01', deliveryRiderId: 77 }),
        JSON.stringify({ id: 1, orderNumber: 'PR39-E2E-1', userId: 99, deliveryDate: '2026-12-01', deliveryRiderId: 555, assignedColumns: ['deliveryRiderId'] }),
      ]
    );
    const unresolvedOddRes = await fetch(`${urlCentral}/api/recovery/replay?target=odd`, { method: 'POST' });
    const unresolvedOddBody = await unresolvedOddRes.json();
    assert.equal(unresolvedOddBody.results[0].skippedStale, 1);
    const rSourceSideUnresolved = await fetch(`${urlCentral}/api/orders?page=1&limit=10`);
    assert.equal(rSourceSideUnresolved.headers.get('x-read-freshness'), 'unverified');

    // 6. When odd outbox goes down while central answers, freshness MUST degrade to unverified (never current)
    docker(['stop', CONTAINERS[1].name]); // stop odd
    const rOddDown = await fetch(`${urlCentral}/api/orders?page=1&limit=10`);
    assert.equal(rOddDown.headers.get('x-read-source'), 'central');
    assert.equal(rOddDown.headers.get('x-read-freshness'), 'unverified');
    assert.match(readNotice(rOddDown.headers).title, /could not confirm/i);

    console.log(
      JSON.stringify(
        {
          testedCommit: commit,
          healthyCurrent: {
            listFreshness: rCurrentList.headers.get('x-read-freshness'),
            oneFreshness: rCurrentOne.headers.get('x-read-freshness'),
          },
          centralDownFragments: {
            source: rFragAll.headers.get('x-read-source'),
            freshness: rFragAll.headers.get('x-read-freshness'),
            missing: rFragAll.headers.get('x-read-missing'),
            noticeTitle: readNotice(rFragAll.headers).title,
          },
          centralAndEvenDown: {
            source: rPartialFrag.headers.get('x-read-source'),
            missing: rPartialFrag.headers.get('x-read-missing'),
            freshness: rPartialFrag.headers.get('x-read-freshness'),
            noticeTitle: readNotice(rPartialFrag.headers).title,
          },
          recoveredBeforeReplay: {
            source: rCatchingList.headers.get('x-read-source'),
            freshness: rCatchingList.headers.get('x-read-freshness'),
            laggingCentralRider: bodyCatchingOne.deliveryRiderId,
            noticeTitle: readNotice(rCatchingList.headers).title,
          },
          partialConflictAndReplay: {
            replayOdd: replayOddBody.results[0],
            freshnessBeforeCentralReplay: rAfterPartialOddOnly.headers.get('x-read-freshness'),
            replayCentral: replayCentralBody.results[0],
            freshnessAfterFullReplay: rAfterFullReplay.headers.get('x-read-freshness'),
            convergedOrder1: bodyAfterFullReplay,
            recoveryStatusLogs: statusBody.logs,
          },
          unresolvedConflictFreshness: {
            targetSideReplay: unresolvedReplayBody.results[0],
            listFreshness: rUnresolvedList.headers.get('x-read-freshness'),
            oneFreshness: rUnresolvedOne.headers.get('x-read-freshness'),
            sourceSideReplay: unresolvedOddBody.results[0],
            sourceSideListFreshness: rSourceSideUnresolved.headers.get('x-read-freshness'),
            noticeTitle: readNotice(rUnresolvedList.headers).title,
            noticeDescription: readNotice(rUnresolvedList.headers).description,
          },
          oddDownUnverified: {
            source: rOddDown.headers.get('x-read-source'),
            freshness: rOddDown.headers.get('x-read-freshness'),
            noticeTitle: readNotice(rOddDown.headers).title,
          },
        },
        null,
        2
      )
    );
  } finally {
    await Promise.allSettled([runtimeCentral?.shutdown(), runtimeOdd?.shutdown()]);
    for (const c of CONTAINERS) {
      spawnSync('docker', ['rm', '-fv', c.name], { windowsHide: true });
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
