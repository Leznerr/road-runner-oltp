import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = process.cwd();
const syntheticSecret = () => `Tmp#${crypto.randomBytes(6).toString('hex')}!1`;
const ROOT_PW = syntheticSecret();
const APP_PW = ['tmp_p@ss#1$2!3%4=5"6\\7', ' space '].join('');
const ODD_PW = ["tmp_has'quote", '#hash=ok!9'].join('');
const EVEN_PW = [';tmp_leading#mid', '$tail\\end='].join('');

const PREFIX = `rrdry-${process.pid}`;
const CONTAINERS = [
  { key: 'central', name: `${PREFIX}-central`, port: 13601, db: 'roadrunner_central', user: 'roadrunner_app', pass: APP_PW, grants: 'SELECT, INSERT, UPDATE, DELETE, CREATE, INDEX, ALTER' },
  { key: 'odd', name: `${PREFIX}-odd`, port: 13602, db: 'roadrunner_shard_odd', user: 'roadrunner_peer', pass: ODD_PW, grants: 'SELECT, INSERT, UPDATE, DELETE' },
  { key: 'even', name: `${PREFIX}-even`, port: 13603, db: 'roadrunner_shard_even', user: 'roadrunner_peer', pass: EVEN_PW, grants: 'SELECT, INSERT, UPDATE, DELETE' },
];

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

async function waitForHttp(url, proc, getLogs) {
  for (let i = 0; i < 60; i += 1) {
    if (proc && proc.exitCode !== null) {
      throw new Error(`App process exited early with code ${proc.exitCode}: ${getLogs()}`);
    }
    try {
      const res = await fetch(url);
      if (res.status) return res;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for HTTP ${url}; logs: ${getLogs()}`);
}

function runNpm(cwd, args) {
  const res = spawnSync(
    process.platform === 'win32' ? 'cmd.exe' : 'npm',
    process.platform === 'win32' ? ['/d', '/s', '/c', `npm ${args.join(' ')}`] : args,
    { cwd, encoding: 'utf8', windowsHide: true }
  );
  if (res.status !== 0) {
    throw new Error(`npm ${args.join(' ')} failed:\n${res.stdout}\n${res.stderr}`);
  }
  return res.stdout;
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-fresh-deploy-'));
  const cnfDir = path.join(workDir, 'cnf');
  fs.mkdirSync(cnfDir, { recursive: true });

  for (const rel of ['package.json', 'package-lock.json', 'src', 'public', 'scripts', 'sql', 'deploy']) {
    fs.cpSync(path.join(REPO_ROOT, rel), path.join(workDir, rel), { recursive: true });
  }
  const cssPath = path.join(workDir, 'public', 'css', 'styles.css');
  fs.rmSync(cssPath, { force: true });
  assert.equal(fs.existsSync(cssPath), false, 'styles.css must start absent in fresh deploy dry-run');

  runNpm(workDir, ['ci', '--ignore-scripts']);
  assert.equal(fs.existsSync(path.join(workDir, 'node_modules', 'tailwindcss')), true);
  runNpm(workDir, ['run', 'build']);
  assert.equal(fs.existsSync(cssPath), true, 'npm run build must compile public/css/styles.css');
  const cssSize = fs.statSync(cssPath).size;
  assert.ok(cssSize > 1000, `Expected compiled CSS > 1000 bytes, got ${cssSize}`);
  runNpm(workDir, ['prune', '--omit=dev']);
  assert.equal(fs.existsSync(path.join(workDir, 'node_modules', 'tailwindcss')), false, 'devDependencies should be pruned');
  assert.equal(fs.existsSync(path.join(workDir, 'node_modules', 'express')), true, 'runtime deps must remain');
  assert.equal(fs.existsSync(path.join(workDir, 'node_modules', 'mysql2')), true, 'runtime deps must remain');

  const caFile = path.join(workDir, 'dummy-ca.pem');
  fs.writeFileSync(caFile, 'DUMMY-CA\n');
  fs.writeFileSync(path.join(cnfDir, '.roadrunner_app.cnf'), `[client]\nuser=roadrunner_app\ndatabase=roadrunner_central\npassword=${APP_PW}\n`);
  fs.writeFileSync(path.join(cnfDir, '.roadrunner_peer_to_server1.cnf'), `[client]\nport=3306\nuser=roadrunner_peer\ndatabase=roadrunner_shard_odd\npassword=${ODD_PW}\n`);
  fs.writeFileSync(path.join(cnfDir, '.roadrunner_peer_to_server2.cnf'), `[client]\nport=3306\nuser=roadrunner_peer\ndatabase=roadrunner_shard_even\npassword=${EVEN_PW}\n`);
  const generatedCloudEnv = path.join(workDir, 'cloud-special.env');
  const bashExe = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
  const bashOut = execFileSync(
    bashExe,
    ['deploy/prepare-node-env.sh', '--node-env', 'production', '--app-host', '127.0.0.1', '--cnf-dir', cnfDir, '--ca-path', caFile, '--out', generatedCloudEnv],
    { cwd: workDir, encoding: 'utf8', windowsHide: true }
  );
  assert.equal(bashOut.includes(APP_PW) || bashOut.includes(ODD_PW) || bashOut.includes(EVEN_PW), false, 'bash stdout must not echo secrets');

  const workRequire = createRequire(path.join(workDir, 'package.json'));
  const { loadConfig } = workRequire('./src/config');
  const mysql = workRequire('mysql2/promise');

  const schemaSql = fs.readFileSync(path.join(workDir, 'sql/01_schema.sql'), 'utf8');
  const recoverySql = fs.readFileSync(path.join(workDir, 'sql/04_recovery_log.sql'), 'utf8');
  const allocatorSql = fs.readFileSync(path.join(workDir, 'sql/05_order_id_allocator.sql'), 'utf8');

  let appProc;
  try {
    for (const c of CONTAINERS) {
      docker(['run', '-d', '--name', c.name, '-p', `${c.port}:3306`, '-e', `MYSQL_ROOT_PASSWORD=${ROOT_PW}`, 'mysql:8.0.46', '--innodb-buffer-pool-size=64M']);
    }
    for (const c of CONTAINERS) {
      waitForMysql(c.name);
      const rootConn = await mysql.createConnection({ host: '127.0.0.1', port: c.port, user: 'root', password: ROOT_PW });
      try {
        await rootConn.query(`CREATE DATABASE ${c.db} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
        await rootConn.query(`CREATE USER ${mysql.escape(c.user)}@'%' IDENTIFIED BY ${mysql.escape(c.pass)}`);
        await rootConn.query(`GRANT ${c.grants} ON \`${c.db}\`.* TO ${mysql.escape(c.user)}@'%'`);
        await rootConn.query('FLUSH PRIVILEGES');
      } finally {
        await rootConn.end();
      }
      docker(['exec', '-i', '-e', `MYSQL_PWD=${ROOT_PW}`, c.name, 'mysql', '-uroot', c.db], schemaSql);
      docker(['exec', '-i', '-e', `MYSQL_PWD=${ROOT_PW}`, c.name, 'mysql', '-uroot', c.db], recoverySql);
      if (c.key === 'central') {
        docker(['exec', '-i', '-e', `MYSQL_PWD=${ROOT_PW}`, c.name, 'mysql', '-uroot', c.db], allocatorSql);
      }
      const seedRows = c.key === 'central'
        ? "INSERT INTO Orders VALUES (1,'DRY-1',10,'2026-12-01',100),(2,'DRY-2',20,'2026-12-01',200);"
        : c.key === 'odd'
          ? "INSERT INTO Orders VALUES (1,'DRY-1',10,'2026-12-01',100);"
          : "INSERT INTO Orders VALUES (2,'DRY-2',20,'2026-12-01',200);";
      docker(['exec', '-i', '-e', `MYSQL_PWD=${ROOT_PW}`, c.name, 'mysql', '-uroot', c.db], seedRows);
    }

    const cloudLoaded = loadConfig({ envFile: generatedCloudEnv });
    assert.equal(cloudLoaded.databases.central.password, APP_PW);
    assert.equal(cloudLoaded.databases.odd.password, ODD_PW);
    assert.equal(cloudLoaded.databases.even.password, EVEN_PW);

    const { serializeEnvValue } = workRequire('./deploy/prepare-node-env.js');
    const localRuntimeEnv = path.join(workDir, 'runtime-special.env');
    fs.writeFileSync(
      localRuntimeEnv,
      [
        'NODE_ENV=production',
        'NODE_ID=central',
        'APP_HOST=127.0.0.1',
        'APP_PORT=3198',
        'DB_POOL_LIMIT=10',
        'DB_QUEUE_LIMIT=50',
        'DB_CONNECT_TIMEOUT_MS=1500',
        'DB_QUERY_TIMEOUT_MS=5000',
        'DB_ACQUIRE_TIMEOUT_MS=3000',
        'TX_ISOLATION_LEVEL=READ COMMITTED',
        'LOCK_TIMEOUT_S=5',
        'DB_CENTRAL_HOST=127.0.0.1',
        'DB_CENTRAL_PORT=13601',
        'DB_CENTRAL_NAME=roadrunner_central',
        'DB_CENTRAL_USER=roadrunner_app',
        `DB_CENTRAL_PASSWORD=${serializeEnvValue(APP_PW, 'DB_CENTRAL_PASSWORD')}`,
        'DB_CENTRAL_TLS_MODE=disabled',
        'DB_CENTRAL_SSL_CA=',
        'DB_ODD_HOST=127.0.0.1',
        'DB_ODD_PORT=13602',
        'DB_ODD_NAME=roadrunner_shard_odd',
        'DB_ODD_USER=roadrunner_peer',
        `DB_ODD_PASSWORD=${serializeEnvValue(ODD_PW, 'DB_ODD_PASSWORD')}`,
        'DB_ODD_TLS_MODE=disabled',
        'DB_ODD_SSL_CA=',
        'DB_EVEN_HOST=127.0.0.1',
        'DB_EVEN_PORT=13603',
        'DB_EVEN_NAME=roadrunner_shard_even',
        'DB_EVEN_USER=roadrunner_peer',
        `DB_EVEN_PASSWORD=${serializeEnvValue(EVEN_PW, 'DB_EVEN_PASSWORD')}`,
        'DB_EVEN_TLS_MODE=disabled',
        'DB_EVEN_SSL_CA=',
      ].join('\n') + '\n',
      'utf8'
    );

    let appLogs = '';
    const cleanChildEnv = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      COMSPEC: process.env.COMSPEC,
      TMP: process.env.TMP,
      TEMP: process.env.TEMP,
      APP_ENV_FILE: localRuntimeEnv,
    };
    appProc = spawn('node', ['src/server.js'], {
      cwd: workDir,
      env: cleanChildEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    appProc.stdout.on('data', (d) => { appLogs += d; });
    appProc.stderr.on('data', (d) => { appLogs += d; });
    const apiFetch = (url, init = {}) =>
      fetch(url, {
        ...init,
        headers: { Connection: 'close', ...(init.headers || {}) },
      });

    const healthHealthy = await waitForHttp('http://127.0.0.1:3198/health', appProc, () => appLogs);
    assert.equal(healthHealthy.status, 200);
    const cssRes = await apiFetch('http://127.0.0.1:3198/css/styles.css');
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') || '', /text\/css/);

    docker(['stop', CONTAINERS[0].name]);
    assert.equal(appProc.exitCode, null, `App exited unexpectedly after stopping central MySQL: ${appLogs}`);
    const homeAfterStop = await apiFetch('http://127.0.0.1:3198/');
    assert.equal(homeAfterStop.status, 200);
    const healthDegradedRes = await apiFetch('http://127.0.0.1:3198/health');
    assert.equal(healthDegradedRes.status, 503);
    const healthDegradedJson = await healthDegradedRes.json();
    const statuses = Object.fromEntries(healthDegradedJson.nodes.map((n) => [n.id, n.status]));
    assert.deepEqual(statuses, { central: 'unavailable', odd: 'reachable', even: 'reachable' });

    const ordersRes = await apiFetch('http://127.0.0.1:3198/api/orders?page=1&limit=10');
    assert.equal(ordersRes.status, 200);
    assert.equal(ordersRes.headers.get('x-read-source'), 'fragments');
    const ordersJson = await ordersRes.json();
    assert.deepEqual(ordersJson.map((r) => r.id), [1, 2]);

    const patchRes = await apiFetch('http://127.0.0.1:3198/api/orders/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deliveryRiderId: 777 }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = await patchRes.json();
    assert.equal(patchJson.meta.writeNode, 'odd');
    assert.equal(patchJson.meta.coordination.mode, 'degraded');
    assert.equal(['failed', 'pending'].includes(patchJson.replication.status), true);

    const reportRes = await apiFetch('http://127.0.0.1:3198/api/reports?type=summary');
    assert.equal(reportRes.status, 200);
    const reportText = await reportRes.text();
    assert.match(reportText, /Total logical orders: 2/);

    docker(['exec', '-i', '-e', `MYSQL_PWD=${ROOT_PW}`, CONTAINERS[1].name, 'mysql', '-uroot', CONTAINERS[1].db], 'ALTER TABLE RecoveryLog DROP INDEX ix_recovery_pending;');
    const badSchemaRun = spawnSync('node', ['scripts/migrate-recovery.js', '--node', 'odd', '--check-only'], {
      cwd: workDir,
      env: cleanChildEnv,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.notEqual(badSchemaRun.status, 0);
    assert.match(badSchemaRun.stderr, /index set mismatch/);

    console.log(
      JSON.stringify(
        {
          status: 'PASS',
          freshBuildAndPrune: { cssSize, tailwindcssPruned: true, runtimeDepsPresent: true },
          specialCharPasswordsAuthenticated: true,
          localMysqlStoppedAppStillServing: {
            homeStatus: homeAfterStop.status,
            healthStatus: healthDegradedRes.status,
            nodeStatuses: statuses,
            ordersReadStatus: ordersRes.status,
            xReadSource: ordersRes.headers.get('x-read-source'),
            orderIds: ordersJson.map((r) => r.id),
            degradedWrite: { status: patchRes.status, writeNode: patchJson.meta.writeNode, mode: patchJson.meta.coordination.mode, replication: patchJson.replication, recovery: patchJson.recovery || null },
            reportStatus: reportRes.status,
          },
          malformedRecoveryLogRejected: badSchemaRun.stderr.trim(),
        },
        null,
        2
      )
    );
  } finally {
    if (appProc && !appProc.killed) {
      appProc.kill('SIGTERM');
    }
    for (const c of CONTAINERS) {
      spawnSync('docker', ['rm', '-fv', c.name], { windowsHide: true });
    }
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
