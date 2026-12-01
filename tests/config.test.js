'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  constants,
  ConfigValidationError,
  isIpAddress,
  isLoopbackHost,
  loadConfig,
  sanitizeConfig,
} = require('../src/config');

function makeValidLocalEnv(overrides = {}) {
  return {
    NODE_ENV: 'development',
    NODE_ID: 'central',
    APP_HOST: '127.0.0.1',
    APP_PORT: '3001',
    DB_POOL_LIMIT: '10',
    DB_QUEUE_LIMIT: '50',
    DB_CONNECT_TIMEOUT_MS: '3000',
    DB_QUERY_TIMEOUT_MS: '10000',
    DB_CENTRAL_HOST: '127.0.0.1',
    DB_CENTRAL_PORT: '3311',
    DB_CENTRAL_NAME: 'roadrunner_central',
    DB_CENTRAL_USER: 'roadrunner_app',
    DB_CENTRAL_PASSWORD: 'local-test-central-pw',
    DB_CENTRAL_TLS_MODE: 'disabled',
    DB_CENTRAL_SSL_CA: '',
    DB_ODD_HOST: '127.0.0.1',
    DB_ODD_PORT: '3312',
    DB_ODD_NAME: 'roadrunner_shard_odd',
    DB_ODD_USER: 'roadrunner_app',
    DB_ODD_PASSWORD: 'local-test-odd-pw',
    DB_ODD_TLS_MODE: 'disabled',
    DB_ODD_SSL_CA: '',
    DB_EVEN_HOST: '127.0.0.1',
    DB_EVEN_PORT: '3313',
    DB_EVEN_NAME: 'roadrunner_shard_even',
    DB_EVEN_USER: 'roadrunner_app',
    DB_EVEN_PASSWORD: 'local-test-even-pw',
    DB_EVEN_TLS_MODE: 'disabled',
    DB_EVEN_SSL_CA: '',
    ...overrides,
  };
}

test('loads valid local development configuration with Compose defaults and optional pool defaults', () => {
  const envWithoutOptionals = makeValidLocalEnv();
  delete envWithoutOptionals.DB_QUEUE_LIMIT;
  delete envWithoutOptionals.DB_QUERY_TIMEOUT_MS;

  const cfg = loadConfig({ env: envWithoutOptionals });

  assert.equal(cfg.env, 'development');
  assert.equal(cfg.nodeId, 'central');
  assert.deepEqual(cfg.app, { host: '127.0.0.1', port: 3001 });
  assert.deepEqual(cfg.pool, {
    connectionLimit: 10,
    queueLimit: 50,
    connectTimeoutMs: 3000,
    queryTimeoutMs: 10000,
    acquireTimeoutMs: 5000,
  });

  assert.equal(cfg.databases.central.port, 3311);
  assert.equal(cfg.databases.central.database, 'roadrunner_central');
  assert.equal(cfg.databases.odd.port, 3312);
  assert.equal(cfg.databases.odd.database, 'roadrunner_shard_odd');
  assert.equal(cfg.databases.even.port, 3313);
  assert.equal(cfg.databases.even.database, 'roadrunner_shard_even');
});

test('supports all three valid node identities', () => {
  for (const nodeId of constants.VALID_NODE_IDS) {
    const cfg = loadConfig({ env: makeValidLocalEnv({ NODE_ID: nodeId }) });
    assert.equal(cfg.nodeId, nodeId);
  }
});

test('supports representative cloud configuration with SAN-compatible hostnames and TLS CA', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-ca-test-'));
  const caOdd = path.join(tmpDir, 'ca-odd.pem');
  const caEven = path.join(tmpDir, 'ca-even.pem');
  fs.writeFileSync(caOdd, '-----BEGIN CERTIFICATE-----\nDUMMY\n-----END CERTIFICATE-----\n');
  fs.writeFileSync(caEven, '-----BEGIN CERTIFICATE-----\nDUMMY\n-----END CERTIFICATE-----\n');

  try {
    const cfg = loadConfig({
      env: makeValidLocalEnv({
        NODE_ENV: 'production',
        NODE_ID: 'central',
        APP_HOST: '0.0.0.0',
        APP_PORT: '10247',
        DB_CENTRAL_HOST: '127.0.0.1',
        DB_CENTRAL_PORT: '3306',
        DB_CENTRAL_USER: 'roadrunner_app',
        DB_CENTRAL_PASSWORD: 'dummy-central-app-secret',
        DB_CENTRAL_TLS_MODE: 'verify_ca',
        DB_CENTRAL_SSL_CA: caOdd,
        DB_ODD_HOST: 'stadvdb-s01-02-server1',
        DB_ODD_PORT: '3306',
        DB_ODD_USER: 'roadrunner_peer',
        DB_ODD_PASSWORD: 'dummy-odd-peer-secret',
        DB_ODD_TLS_MODE: 'verify_identity',
        DB_ODD_SSL_CA: caOdd,
        DB_EVEN_HOST: 'stadvdb-s01-02-server2',
        DB_EVEN_PORT: '3306',
        DB_EVEN_USER: 'roadrunner_peer_even',
        DB_EVEN_PASSWORD: 'dummy-even-peer-secret',
        DB_EVEN_TLS_MODE: 'verify_identity',
        DB_EVEN_SSL_CA: caEven,
      }),
    });

    assert.equal(cfg.env, 'production');
    assert.equal(cfg.databases.central.user, 'roadrunner_app');
    assert.equal(cfg.databases.central.tlsMode, 'verify_ca');
    assert.equal(cfg.databases.odd.host, 'stadvdb-s01-02-server1');
    assert.equal(cfg.databases.odd.user, 'roadrunner_peer');
    assert.equal(cfg.databases.odd.tlsMode, 'verify_identity');
    assert.equal(cfg.databases.odd.sslCa, caOdd);
    assert.equal(cfg.databases.even.host, 'stadvdb-s01-02-server2');
    assert.equal(cfg.databases.even.user, 'roadrunner_peer_even');
    assert.equal(cfg.databases.even.sslCa, caEven);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('rejects missing required variables and placeholder passwords without exposing secrets', () => {
  const requiredVars = [
    'NODE_ID',
    'APP_HOST',
    'APP_PORT',
    'DB_POOL_LIMIT',
    'DB_CONNECT_TIMEOUT_MS',
    'DB_CENTRAL_HOST',
    'DB_CENTRAL_USER',
    'DB_CENTRAL_PASSWORD',
    'DB_ODD_NAME',
    'DB_EVEN_TLS_MODE',
  ];

  for (const key of requiredVars) {
    const env = makeValidLocalEnv();
    delete env[key];
    assert.throws(
      () => loadConfig({ env }),
      (err) => err instanceof ConfigValidationError && err.message.includes(key)
    );
  }

  const secretPlaceholder = 'replace_with_secret_should_not_echo';
  assert.throws(
    () => loadConfig({ env: makeValidLocalEnv({ DB_ODD_PASSWORD: secretPlaceholder }) }),
    (err) =>
      err instanceof ConfigValidationError &&
      err.message.includes('DB_ODD_PASSWORD') &&
      !err.message.includes(secretPlaceholder)
  );
});

test('rejects invalid node identities, ports, limits, timeouts, and enums', () => {
  const badCases = [
    { NODE_ID: 'master' },
    { NODE_ENV: 'staging' },
    { APP_PORT: '0' },
    { APP_PORT: '65536' },
    { APP_PORT: '3001.5' },
    { DB_CENTRAL_PORT: 'abc' },
    { DB_POOL_LIMIT: '0' },
    { DB_POOL_LIMIT: '101' },
    { DB_QUEUE_LIMIT: '0' },
    { DB_QUEUE_LIMIT: '501' },
    { DB_CONNECT_TIMEOUT_MS: '100' },
    { DB_CONNECT_TIMEOUT_MS: '60001' },
    { DB_QUERY_TIMEOUT_MS: '499' },
    { DB_QUERY_TIMEOUT_MS: '300001' },
    { DB_EVEN_TLS_MODE: 'allow_insecure' },
  ];

  for (const patch of badCases) {
    assert.throws(
      () => loadConfig({ env: makeValidLocalEnv(patch) }),
      (err) => err instanceof ConfigValidationError
    );
  }
});

test('rejects disabled/downgraded TLS on remote hosts, IP literals with verify_identity, and missing CA files', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('stadvdb-s01-02-server1'), false);
  assert.equal(isIpAddress('127.0.0.1'), true);
  assert.equal(isIpAddress('[::1]'), true);
  assert.equal(isIpAddress('stadvdb-s01-02-server1'), false);

  for (const mode of ['disabled', 'verify_ca']) {
    assert.throws(
      () =>
        loadConfig({
          env: makeValidLocalEnv({
            DB_ODD_HOST: 'stadvdb-s01-02-server1',
            DB_ODD_TLS_MODE: mode,
          }),
        }),
      (err) => err instanceof ConfigValidationError && err.message.includes('DB_ODD_TLS_MODE')
    );
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-ip-tls-'));
  const dummyCa = path.join(tmpDir, 'ca.pem');
  fs.writeFileSync(dummyCa, '-----BEGIN CERTIFICATE-----\nDUMMY\n-----END CERTIFICATE-----\n');

  try {
    // Fail-closed: IP literals cannot be used with verify_identity (remote or loopback)
    for (const ipHost of ['192.0.2.248', '127.0.0.1', '[::1]']) {
      assert.throws(
        () =>
          loadConfig({
            env: makeValidLocalEnv({
              DB_ODD_HOST: ipHost,
              DB_ODD_TLS_MODE: 'verify_identity',
              DB_ODD_SSL_CA: dummyCa,
            }),
          }),
        (err) =>
          err instanceof ConfigValidationError &&
          err.message.includes('DB_ODD_HOST / DB_ODD_TLS_MODE')
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  assert.throws(
    () =>
      loadConfig({
        env: makeValidLocalEnv({
          DB_EVEN_HOST: 'stadvdb-s01-02-server2',
          DB_EVEN_TLS_MODE: 'verify_identity',
          DB_EVEN_SSL_CA: '',
        }),
      }),
    (err) => err instanceof ConfigValidationError && err.message.includes('DB_EVEN_SSL_CA')
  );

  assert.throws(
    () =>
      loadConfig({
        env: makeValidLocalEnv({
          DB_EVEN_HOST: 'stadvdb-s01-02-server2',
          DB_EVEN_TLS_MODE: 'verify_identity',
          DB_EVEN_SSL_CA: path.join(os.tmpdir(), 'nonexistent-ca-cert-file.pem'),
        }),
      }),
    (err) => err instanceof ConfigValidationError && err.message.includes('DB_EVEN_SSL_CA')
  );
});

test('external environment variables take precedence over .env.app and Compose .env is ignored', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-env-prec-'));
  const appEnvPath = path.join(tmpDir, '.env.app');
  const composeEnvPath = path.join(tmpDir, '.env');

  fs.writeFileSync(
    composeEnvPath,
    'NODE_ID=even\nMYSQL_APP_PASSWORD=compose-only-secret\n'
  );

  const lines = Object.entries(
    makeValidLocalEnv({
      NODE_ID: 'odd',
      APP_PORT: '3002',
      DB_CENTRAL_PASSWORD: 'file-central-password',
    })
  ).map(([k, v]) => `${k}=${v}`);
  fs.writeFileSync(appEnvPath, `${lines.join('\n')}\n`);

  try {
    const script = `
      const { loadConfig, sanitizeConfig } = require(${JSON.stringify(
        path.resolve(__dirname, '../src/config')
      )});
      const cfg = loadConfig({ baseDir: ${JSON.stringify(tmpDir)} });
      console.log(JSON.stringify({ cfg: sanitizeConfig(cfg), rawCentralPw: cfg.databases.central.password }));
    `;

    const cleanEnv = { ...process.env };
    for (const key of Object.keys(makeValidLocalEnv())) {
      delete cleanEnv[key];
    }
    cleanEnv.NODE_ID = 'central';
    cleanEnv.APP_PORT = '3099';
    cleanEnv.DB_CENTRAL_PASSWORD = 'external-override-password';

    const out = execFileSync(process.execPath, ['-e', script], {
      cwd: tmpDir,
      env: cleanEnv,
      encoding: 'utf8',
    });

    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.cfg.nodeId, 'central');
    assert.equal(parsed.cfg.app.port, 3099);
    assert.equal(parsed.rawCentralPw, 'external-override-password');
    assert.equal(parsed.cfg.databases.odd.port, 3312);
    assert.equal(parsed.cfg.databases.central.password, '[REDACTED]');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sanitizeConfig redacts all database credentials', () => {
  const cfg = loadConfig({
    env: makeValidLocalEnv({
      DB_CENTRAL_PASSWORD: 'super-secret-central-xyz',
      DB_ODD_PASSWORD: 'super-secret-odd-xyz',
      DB_EVEN_PASSWORD: 'super-secret-even-xyz',
    }),
  });

  const safe = sanitizeConfig(cfg);
  const serialized = JSON.stringify(safe);

  assert.equal(safe.databases.central.password, '[REDACTED]');
  assert.equal(safe.databases.odd.password, '[REDACTED]');
  assert.equal(safe.databases.even.password, '[REDACTED]');
  assert.equal(serialized.includes('super-secret'), false);
});

test('transaction settings: defaults to READ COMMITTED and a 5 s lock timeout', () => {
  const cfg = loadConfig({ env: makeValidLocalEnv() });
  assert.deepEqual(cfg.transactions, { isolationLevel: 'READ COMMITTED', lockTimeoutS: 5 });
  assert.ok(Object.isFrozen(cfg.transactions));
  assert.deepEqual(sanitizeConfig(cfg).transactions, cfg.transactions);
});

test('transaction settings: accepts all four isolation levels case- and whitespace-insensitively', () => {
  for (const [raw, expected] of [
    ['read uncommitted', 'READ UNCOMMITTED'],
    [' Read   Committed ', 'READ COMMITTED'],
    ['REPEATABLE READ', 'REPEATABLE READ'],
    ['serializable', 'SERIALIZABLE'],
  ]) {
    const cfg = loadConfig({ env: makeValidLocalEnv({ TX_ISOLATION_LEVEL: raw, LOCK_TIMEOUT_S: '12' }) });
    assert.equal(cfg.transactions.isolationLevel, expected);
    assert.equal(cfg.transactions.lockTimeoutS, 12);
  }
});

test('transaction settings: rejects unknown isolation levels and out-of-range lock timeouts', () => {
  for (const level of ['SNAPSHOT', 'READ-COMMITTED', 'READ COMMITTED; DROP TABLE Orders']) {
    assert.throws(
      () => loadConfig({ env: makeValidLocalEnv({ TX_ISOLATION_LEVEL: level }) }),
      (err) => err instanceof ConfigValidationError && /TX_ISOLATION_LEVEL/.test(err.message)
    );
  }
  for (const timeout of ['0', '31', '-1', '2.5', 'abc']) {
    assert.throws(
      () => loadConfig({ env: makeValidLocalEnv({ LOCK_TIMEOUT_S: timeout }) }),
      (err) => err instanceof ConfigValidationError && /LOCK_TIMEOUT_S/.test(err.message)
    );
  }
});

test('pool acquire timeout: defaults to 5000 ms and enforces 100..60000', () => {
  assert.equal(loadConfig({ env: makeValidLocalEnv() }).pool.acquireTimeoutMs, 5000);
  assert.equal(
    loadConfig({ env: makeValidLocalEnv({ DB_ACQUIRE_TIMEOUT_MS: '250' }) }).pool.acquireTimeoutMs,
    250
  );
  for (const bad of ['99', '60001', '0', '-1', '1.5', 'soon']) {
    assert.throws(
      () => loadConfig({ env: makeValidLocalEnv({ DB_ACQUIRE_TIMEOUT_MS: bad }) }),
      (err) => err instanceof ConfigValidationError && /DB_ACQUIRE_TIMEOUT_MS/.test(err.message)
    );
  }
});
