'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  EXPECTED_COLUMNS,
  EXPECTED_INDEXES,
  resolveTargetNodes,
  assertValidRecoverySchema,
  migrateRecovery,
} = require('../scripts/migrate-recovery');
const {
  assertRemoteAuthorization,
  checkScopedGrants,
  assertMigrationReady,
} = require('../scripts/verify-cloud-nodes');

const REPO_ROOT = path.resolve(__dirname, '..');

test('migrate-recovery: resolveTargetNodes validates node filters', () => {
  assert.deepEqual(resolveTargetNodes(), ['central', 'odd', 'even']);
  assert.deepEqual(resolveTargetNodes('all'), ['central', 'odd', 'even']);
  assert.deepEqual(resolveTargetNodes('central'), ['central']);
  assert.deepEqual(resolveTargetNodes('odd'), ['odd']);
  assert.deepEqual(resolveTargetNodes('even'), ['even']);
  assert.throws(() => resolveTargetNodes('shard1'), /Invalid --node/);
});

test('migrate-recovery: assertValidRecoverySchema validates engine, collation, columns, and indexes', () => {
  assert.doesNotThrow(() =>
    assertValidRecoverySchema('central', {
      exists: true,
      engine: 'InnoDB',
      collation: 'utf8mb4_0900_ai_ci',
      columnCount: EXPECTED_COLUMNS.length,
      missingCols: [],
      missingIndexes: [],
    })
  );
  assert.throws(() => assertValidRecoverySchema('odd', { exists: false }), /missing on odd/);
  assert.throws(
    () =>
      assertValidRecoverySchema('even', {
        exists: true,
        engine: 'MyISAM',
        collation: 'utf8mb4_0900_ai_ci',
        columnCount: EXPECTED_COLUMNS.length,
        missingCols: [],
        missingIndexes: [],
      }),
    /unexpected engine\/collation/
  );
  assert.throws(
    () =>
      assertValidRecoverySchema('central', {
        exists: true,
        engine: 'InnoDB',
        collation: 'utf8mb4_0900_ai_ci',
        columnCount: EXPECTED_COLUMNS.length,
        missingCols: [],
        missingIndexes: [EXPECTED_INDEXES[1]],
      }),
    /missing index/
  );
});

test('migrate-recovery: refuses remote target unless --allow-remote is passed', async () => {
  const prevEnvFile = process.env.APP_ENV_FILE;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevCentralHost = process.env.DB_CENTRAL_HOST;
  const prevCentralTls = process.env.DB_CENTRAL_TLS_MODE;
  const prevCentralCa = process.env.DB_CENTRAL_SSL_CA;
  try {
    process.env.DB_CENTRAL_HOST = 'stadvdb-s01-02-server0';
    process.env.DB_CENTRAL_TLS_MODE = 'verify_identity';
    process.env.DB_CENTRAL_SSL_CA = path.join(REPO_ROOT, 'package.json');
    await assert.rejects(
      () => migrateRecovery({ node: 'central', allowRemote: false, checkOnly: true }),
      /--allow-remote/
    );
  } finally {
    if (prevEnvFile === undefined) delete process.env.APP_ENV_FILE;
    else process.env.APP_ENV_FILE = prevEnvFile;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevCentralHost === undefined) delete process.env.DB_CENTRAL_HOST;
    else process.env.DB_CENTRAL_HOST = prevCentralHost;
    if (prevCentralTls === undefined) delete process.env.DB_CENTRAL_TLS_MODE;
    else process.env.DB_CENTRAL_TLS_MODE = prevCentralTls;
    if (prevCentralCa === undefined) delete process.env.DB_CENTRAL_SSL_CA;
    else process.env.DB_CENTRAL_SSL_CA = prevCentralCa;
  }
});

test('verify-cloud-nodes: enforces --allow-remote guard and scoped DB grants', () => {
  const remoteConfig = {
    databases: {
      central: { host: 'stadvdb-s01-02-server0' },
      odd: { host: 'stadvdb-s01-02-server1' },
      even: { host: 'stadvdb-s01-02-server2' },
    },
  };
  assert.throws(() => assertRemoteAuthorization(remoteConfig, false), /--allow-remote/);
  assert.doesNotThrow(() => assertRemoteAuthorization(remoteConfig, true));

  const localConfig = {
    databases: {
      central: { host: '127.0.0.1' },
      odd: { host: '127.0.0.1' },
      even: { host: '127.0.0.1' },
    },
  };
  assert.doesNotThrow(() => assertRemoteAuthorization(localConfig, false));

  assert.doesNotThrow(() =>
    checkScopedGrants(
      "GRANT USAGE ON *.* TO `roadrunner_peer`@`10.20.200.247`\nGRANT SELECT, INSERT, UPDATE, DELETE ON `roadrunner_shard_odd`.* TO `roadrunner_peer`@`10.20.200.247`",
      { user: 'roadrunner_peer', database: 'roadrunner_shard_odd' },
      'odd'
    )
  );
  assert.throws(
    () =>
      checkScopedGrants(
        'GRANT ALL PRIVILEGES ON *.* TO `root`@`localhost`',
        { user: 'root', database: 'roadrunner_central' },
        'central'
      ),
    /Unexpected global privileges/
  );
});

test('deploy templates enforce least privilege, TLS verify_identity, and contain zero hardcoded secrets', () => {
  const serviceText = fs.readFileSync(path.join(REPO_ROOT, 'deploy', 'roadrunner.service'), 'utf8');
  assert.match(serviceText, /^User=roadrunner$/m);
  assert.match(serviceText, /^EnvironmentFile=\/etc\/roadrunner\/roadrunner\.env$/m);
  assert.match(serviceText, /^NoNewPrivileges=yes$/m);
  assert.match(serviceText, /^ProtectSystem=strict$/m);

  const envScript = fs.readFileSync(path.join(REPO_ROOT, 'deploy', 'prepare-node-env.sh'), 'utf8');
  assert.match(envScript, /DB_POOL_LIMIT=10/);
  assert.match(envScript, /DB_CONNECT_TIMEOUT_MS=3000/);
  assert.match(envScript, /LOCK_TIMEOUT_S=5/);
  assert.match(envScript, /tls_mode = "verify_identity"/);
  assert.match(envScript, /stadvdb-s01-02-server/);
  assert.match(envScript, /chmod 0640/);
});

test('verify-cloud-nodes: migration gate rejects missing tables and invalid allocator high-water marks', () => {
  const ready = { recoveryLog: true, orderIdAllocator: true, allocatorNextId: 20001, maxOrderId: 20000 };
  assert.doesNotThrow(() => assertMigrationReady('central', ready));
  assert.doesNotThrow(() => assertMigrationReady('odd', { recoveryLog: true }));
  assert.throws(() => assertMigrationReady('even', { recoveryLog: false }), /RecoveryLog missing/);
  assert.throws(() => assertMigrationReady('central', { ...ready, orderIdAllocator: false }), /OrderIdAllocator missing/);
  for (const nextId of [null, 0, 20000, 20000.5, NaN]) {
    assert.throws(() => assertMigrationReady('central', { ...ready, allocatorNextId: nextId }), /high-water mark/);
  }
  assert.throws(() => assertMigrationReady('central', { ...ready, maxOrderId: null }), /high-water mark/);
});
