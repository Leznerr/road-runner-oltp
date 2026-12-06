'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadConfig } = require('../src/config');
const {
  EXPECTED_COLUMN_SPECS,
  EXPECTED_INDEX_SPECS,
  resolveTargetNodes,
  assertValidRecoverySchema,
  migrateRecovery,
} = require('../scripts/migrate-recovery');
const {
  assertRemoteAuthorization,
  checkScopedGrants,
  assertMigrationReady,
} = require('../scripts/verify-cloud-nodes');
const {
  parseClientCnf,
  serializeEnvValue,
  generateNodeEnvFile,
} = require('../deploy/prepare-node-env');

const REPO_ROOT = path.resolve(__dirname, '..');

function makeValidRecoveryDetails() {
  return {
    exists: true,
    engine: 'InnoDB',
    collation: 'utf8mb4_0900_ai_ci',
    columnCount: EXPECTED_COLUMN_SPECS.length,
    columns: EXPECTED_COLUMN_SPECS.map((spec) => ({
      position: spec.position,
      name: spec.name,
      type: spec.type,
      nullable: spec.nullable,
      defaultValue:
        spec.name === 'status'
          ? 'pending'
          : spec.name === 'attempts'
            ? '0'
            : spec.name === 'created_at'
              ? 'CURRENT_TIMESTAMP(3)'
              : null,
      extra: spec.extra || '',
    })),
    indexes: Object.fromEntries(
      Object.entries(EXPECTED_INDEX_SPECS).map(([name, spec]) => [
        name,
        { nonUnique: spec.nonUnique, columns: [...spec.columns] },
      ])
    ),
    totalRows: 0,
    pendingRows: 0,
  };
}

test('migrate-recovery: resolveTargetNodes validates node filters', () => {
  assert.deepEqual(resolveTargetNodes(), ['central', 'odd', 'even']);
  assert.deepEqual(resolveTargetNodes('all'), ['central', 'odd', 'even']);
  assert.deepEqual(resolveTargetNodes('central'), ['central']);
  assert.deepEqual(resolveTargetNodes('odd'), ['odd']);
  assert.deepEqual(resolveTargetNodes('even'), ['even']);
  assert.throws(() => resolveTargetNodes('shard1'), /Invalid --node/);
});

test('migrate-recovery: assertValidRecoverySchema validates engine, collation, columns, defaults, extras, and indexes', () => {
  assert.doesNotThrow(() => assertValidRecoverySchema('central', makeValidRecoveryDetails()));
  assert.throws(() => assertValidRecoverySchema('odd', { exists: false }), /missing on odd/);
  assert.throws(
    () =>
      assertValidRecoverySchema('even', {
        ...makeValidRecoveryDetails(),
        engine: 'MyISAM',
      }),
    /unexpected engine\/collation/
  );

  const wrongType = makeValidRecoveryDetails();
  wrongType.columns[7] = { ...wrongType.columns[7], type: 'varchar(32)' };
  assert.throws(() => assertValidRecoverySchema('central', wrongType), /definition mismatch/);

  const missingAutoInc = makeValidRecoveryDetails();
  missingAutoInc.columns[0] = { ...missingAutoInc.columns[0], extra: '' };
  assert.throws(() => assertValidRecoverySchema('central', missingAutoInc), /auto_increment/);

  const wrongDefault = makeValidRecoveryDetails();
  wrongDefault.columns[8] = { ...wrongDefault.columns[8], defaultValue: 'applied' };
  assert.throws(() => assertValidRecoverySchema('central', wrongDefault), /unexpected default/);

  const wrongIndexCols = makeValidRecoveryDetails();
  wrongIndexCols.indexes.ix_recovery_pending = { nonUnique: 1, columns: ['target_node', 'seq'] };
  assert.throws(() => assertValidRecoverySchema('central', wrongIndexCols), /index 'ix_recovery_pending' mismatch/);

  const missingIndex = makeValidRecoveryDetails();
  delete missingIndex.indexes.ix_recovery_order;
  assert.throws(() => assertValidRecoverySchema('central', missingIndex), /index set mismatch/);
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

test('verify-cloud-nodes: enforces --allow-remote guard and strict scoped DB grants', () => {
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

  // Positive cases: DML-only peer, app with DDL, escaped schema underscore, ALL PRIVILEGES on target DB
  assert.doesNotThrow(() =>
    checkScopedGrants(
      "GRANT USAGE ON *.* TO `roadrunner_peer`@`10.20.200.247`\nGRANT SELECT, INSERT, UPDATE, DELETE ON `roadrunner\\_shard\\_odd`.* TO `roadrunner_peer`@`10.20.200.247`",
      { user: 'roadrunner_peer', database: 'roadrunner_shard_odd' },
      'odd'
    )
  );
  assert.doesNotThrow(() =>
    checkScopedGrants(
      "GRANT USAGE ON *.* TO `roadrunner_app`@`127.0.0.1`\nGRANT SELECT, INSERT, UPDATE, DELETE, CREATE, INDEX, ALTER ON `roadrunner_central`.* TO `roadrunner_app`@`127.0.0.1`",
      { user: 'roadrunner_app', database: 'roadrunner_central' },
      'central'
    )
  );
  assert.doesNotThrow(() =>
    checkScopedGrants(
      "GRANT USAGE ON *.* TO `roadrunner_app`@`%`\nGRANT ALL PRIVILEGES ON `roadrunner_shard_even`.* TO `roadrunner_app`@`%`",
      { user: 'roadrunner_app', database: 'roadrunner_shard_even' },
      'even'
    )
  );

  // Negative cases: mixed USAGE + global privileges, unrelated DB grants, missing DML, table-scoped, GRANT OPTION
  assert.throws(
    () =>
      checkScopedGrants(
        "GRANT USAGE ON *.* TO `root`@`localhost`\nGRANT ALL PRIVILEGES ON *.* TO `root`@`localhost`",
        { user: 'root', database: 'roadrunner_central' },
        'central'
      ),
    /Unexpected global privileges/
  );
  assert.throws(
    () =>
      checkScopedGrants(
        "GRANT USAGE ON *.* TO `rr`@`%`\nGRANT SELECT ON *.* TO `rr`@`%`\nGRANT SELECT, INSERT, UPDATE, DELETE ON `roadrunner_central`.* TO `rr`@`%`",
        { user: 'rr', database: 'roadrunner_central' },
        'central'
      ),
    /Unexpected global privileges/
  );
  assert.throws(
    () =>
      checkScopedGrants(
        "GRANT USAGE ON *.* TO `rr`@`%`\nGRANT SELECT, INSERT, UPDATE, DELETE ON `roadrunner_central`.* TO `rr`@`%`\nGRANT SELECT ON `mysql`.* TO `rr`@`%`",
        { user: 'rr', database: 'roadrunner_central' },
        'central'
      ),
    /Unexpected database\/table scope/
  );
  assert.throws(
    () =>
      checkScopedGrants(
        "GRANT USAGE ON *.* TO `rr`@`%`\nGRANT SELECT, INSERT, UPDATE ON `roadrunner_central`.* TO `rr`@`%`",
        { user: 'rr', database: 'roadrunner_central' },
        'central'
      ),
    /Missing required DML privilege\(s\) \[DELETE\]/
  );
  assert.throws(
    () =>
      checkScopedGrants(
        "GRANT USAGE ON *.* TO `rr`@`%`\nGRANT SELECT, INSERT, UPDATE, DELETE ON `roadrunner_central`.`Orders` TO `rr`@`%`",
        { user: 'rr', database: 'roadrunner_central' },
        'central'
      ),
    /Unexpected database\/table scope/
  );
  assert.throws(
    () =>
      checkScopedGrants(
        "GRANT USAGE ON *.* TO `rr`@`%`\nGRANT SELECT, INSERT, UPDATE, DELETE ON `roadrunner_central`.* TO `rr`@`%` WITH GRANT OPTION",
        { user: 'rr', database: 'roadrunner_central' },
        'central'
      ),
    /GRANT OPTION/
  );
});

test('deploy templates avoid Requires=mysql.service, install devDependencies before build, and omit zero-data-loss claims', () => {
  const serviceText = fs.readFileSync(path.join(REPO_ROOT, 'deploy', 'roadrunner.service'), 'utf8');
  assert.match(serviceText, /^User=roadrunner$/m);
  assert.match(serviceText, /^EnvironmentFile=\/etc\/roadrunner\/roadrunner\.env$/m);
  assert.match(serviceText, /^After=.*mysql\.service/m);
  assert.doesNotMatch(serviceText, /^Requires=.*mysql\.service/m);
  assert.doesNotMatch(serviceText, /^BindsTo=.*mysql\.service/m);
  assert.match(serviceText, /^NoNewPrivileges=yes$/m);
  assert.match(serviceText, /^ProtectSystem=strict$/m);

  const readmeText = fs.readFileSync(path.join(REPO_ROOT, 'deploy', 'README.md'), 'utf8');
  assert.doesNotMatch(readmeText, /npm ci --omit=dev\s*&&\s*npm run build/);
  assert.match(readmeText, /npm ci\b/);
  assert.match(readmeText, /npm prune --omit=dev/);
  assert.doesNotMatch(readmeText, /Safe Rollback Procedure \(Zero Data Loss\)/i);
  assert.match(readmeText, /cannot guarantee zero data loss/i);

  const envScript = fs.readFileSync(path.join(REPO_ROOT, 'deploy', 'prepare-node-env.sh'), 'utf8');
  assert.match(envScript, /prepare-node-env\.js/);
  assert.match(envScript, /chmod 0640/);
});

test('prepare-node-env: serializes special-character passwords cleanly for loadConfig without exposing credentials', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-env-prep-'));
  const caFile = path.join(tmpDir, 'ca.pem');
  const outFile = path.join(tmpDir, 'roadrunner.env');
  const envKeys = [
    'NODE_ENV', 'NODE_ID', 'APP_HOST', 'APP_PORT',
    'DB_POOL_LIMIT', 'DB_QUEUE_LIMIT', 'DB_CONNECT_TIMEOUT_MS', 'DB_QUERY_TIMEOUT_MS', 'DB_ACQUIRE_TIMEOUT_MS',
    'TX_ISOLATION_LEVEL', 'LOCK_TIMEOUT_S',
    'DB_CENTRAL_HOST', 'DB_CENTRAL_PORT', 'DB_CENTRAL_NAME', 'DB_CENTRAL_USER', 'DB_CENTRAL_PASSWORD', 'DB_CENTRAL_TLS_MODE', 'DB_CENTRAL_SSL_CA',
    'DB_ODD_HOST', 'DB_ODD_PORT', 'DB_ODD_NAME', 'DB_ODD_USER', 'DB_ODD_PASSWORD', 'DB_ODD_TLS_MODE', 'DB_ODD_SSL_CA',
    'DB_EVEN_HOST', 'DB_EVEN_PORT', 'DB_EVEN_NAME', 'DB_EVEN_USER', 'DB_EVEN_PASSWORD', 'DB_EVEN_TLS_MODE', 'DB_EVEN_SSL_CA',
  ];
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  const centralPass = 'p@ss#1$2!3%4=5"6\\7 space ';
  const oddPass = "has'quote#hash=ok!9";
  const evenPass = ';leading#mid$tail\\end=';

  try {
    for (const k of envKeys) delete process.env[k];
    fs.writeFileSync(caFile, 'DUMMY-CA\n');
    fs.writeFileSync(
      path.join(tmpDir, '.roadrunner_app.cnf'),
      `[client]\nuser=roadrunner_app\ndatabase=roadrunner_central\npassword=${centralPass}\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.roadrunner_peer_to_server1.cnf'),
      `[client]\nhost=stadvdb-s01-02-server1\nport=3306\nuser=roadrunner_peer\ndatabase=roadrunner_shard_odd\npassword=${oddPass}\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.roadrunner_peer_to_server2.cnf'),
      `[client]\nhost=stadvdb-s01-02-server2\nport=3306\nuser=roadrunner_peer\ndatabase=roadrunner_shard_even\npassword=${evenPass}\n`
    );

    const parsedApp = parseClientCnf(fs.readFileSync(path.join(tmpDir, '.roadrunner_app.cnf'), 'utf8'));
    assert.equal(parsedApp.password, centralPass);

    const generated = generateNodeEnvFile({
      cnfDir: tmpDir,
      caPath: caFile,
      outFile,
      nodeEnv: 'production',
      appHost: '127.0.0.1',
    });
    assert.equal(generated.nodeId, 'central');

    const loaded = loadConfig({ envFile: outFile });
    assert.equal(loaded.databases.central.password, centralPass);
    assert.equal(loaded.databases.odd.password, oddPass);
    assert.equal(loaded.databases.even.password, evenPass);
    assert.equal(loaded.databases.odd.tlsMode, 'verify_identity');
    assert.equal(loaded.databases.even.host, 'stadvdb-s01-02-server2');

    // Control characters and ambiguous mixed quote/backslash combinations fail without echoing secrets.
    assert.throws(() => serializeEnvValue("bad\npass", 'DB_CENTRAL_PASSWORD'), /control\/newline/);
    const mixedSecret = "mix'\"$secret";
    assert.throws(
      () => serializeEnvValue(mixedSecret, 'DB_ODD_PASSWORD'),
      (err) => !err.message.includes(mixedSecret) && /mixes single quotes/.test(err.message)
    );
  } finally {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('verify-cloud-nodes: migration gate rejects missing tables, invalid RecoveryLog schema, and invalid allocator marks', () => {
  const ready = {
    recoveryLog: true,
    recoveryDetails: makeValidRecoveryDetails(),
    orderIdAllocator: true,
    allocatorNextId: 20001,
    maxOrderId: 20000,
  };
  assert.doesNotThrow(() => assertMigrationReady('central', ready));
  assert.doesNotThrow(() =>
    assertMigrationReady('odd', { recoveryLog: true, recoveryDetails: makeValidRecoveryDetails() })
  );
  assert.throws(() => assertMigrationReady('even', { recoveryLog: false }), /RecoveryLog missing/);

  const badRecovery = makeValidRecoveryDetails();
  badRecovery.columns[0] = { ...badRecovery.columns[0], extra: '' };
  assert.throws(
    () => assertMigrationReady('odd', { recoveryLog: true, recoveryDetails: badRecovery }),
    /auto_increment/
  );

  assert.throws(() => assertMigrationReady('central', { ...ready, orderIdAllocator: false }), /OrderIdAllocator missing/);
  for (const nextId of [null, 0, 20000, 20000.5, NaN]) {
    assert.throws(() => assertMigrationReady('central', { ...ready, allocatorNextId: nextId }), /high-water mark/);
  }
  assert.throws(() => assertMigrationReady('central', { ...ready, maxOrderId: null }), /high-water mark/);
});

test('verify-cloud-nodes: cloud peer grants must be strictly DML-only', () => {
  const db = { user: 'roadrunner_peer', database: 'roadrunner_shard_odd' };
  const grants = (privs) => "GRANT USAGE ON *.* TO `roadrunner_peer`@`%`\nGRANT " + privs + " ON `roadrunner_shard_odd`.* TO `roadrunner_peer`@`%`";
  const dml = 'SELECT, INSERT, UPDATE, DELETE';
  assert.deepEqual([...checkScopedGrants(grants(dml), db, 'odd')].sort(), ['DELETE', 'INSERT', 'SELECT', 'UPDATE']);
  for (const extra of ['CREATE', 'ALTER', 'DROP', 'INDEX', 'EXECUTE', 'TRIGGER', 'ALL PRIVILEGES', 'ALL']) {
    const privileges = extra.startsWith('ALL') ? extra : dml + ', ' + extra;
    assert.throws(() => checkScopedGrants(grants(privileges), db, 'odd'), /Unexpected peer privilege/);
  }
});
