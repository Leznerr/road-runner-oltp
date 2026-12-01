'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ConfigValidationError, loadConfig } = require('../src/config');
const {
  ORDER_ID_MIN,
  ORDER_ID_MAX,
  TopologyError,
  DatabaseError,
  sanitizeDatabaseError,
  isValidNodeKey,
  assertNodeKey,
  validateOrderId,
  getFragmentNode,
  getRecordPlacement,
  buildSslOptions,
  buildPoolOptions,
  createPoolManager,
  ISOLATION_LEVELS,
  normalizeIsolationLevel,
  withTransactionOnManager,
  withTransactionOnConnection,
} = require('../src/db');

function makeConfig(overrides = {}) {
  return loadConfig({
    env: {
      NODE_ENV: 'development',
      NODE_ID: 'central',
      APP_HOST: '127.0.0.1',
      APP_PORT: '3001',
      DB_POOL_LIMIT: '8',
      DB_QUEUE_LIMIT: '32',
      DB_CONNECT_TIMEOUT_MS: '2500',
      DB_QUERY_TIMEOUT_MS: '7500',
      DB_CENTRAL_HOST: '127.0.0.1',
      DB_CENTRAL_PORT: '3311',
      DB_CENTRAL_NAME: 'roadrunner_central',
      DB_CENTRAL_USER: 'roadrunner_app',
      DB_CENTRAL_PASSWORD: 'unit-secret-central',
      DB_CENTRAL_TLS_MODE: 'disabled',
      DB_CENTRAL_SSL_CA: '',
      DB_ODD_HOST: '127.0.0.1',
      DB_ODD_PORT: '3312',
      DB_ODD_NAME: 'roadrunner_shard_odd',
      DB_ODD_USER: 'roadrunner_app',
      DB_ODD_PASSWORD: 'unit-secret-odd',
      DB_ODD_TLS_MODE: 'disabled',
      DB_ODD_SSL_CA: '',
      DB_EVEN_HOST: '127.0.0.1',
      DB_EVEN_PORT: '3313',
      DB_EVEN_NAME: 'roadrunner_shard_even',
      DB_EVEN_USER: 'roadrunner_app',
      DB_EVEN_PASSWORD: 'unit-secret-even',
      DB_EVEN_TLS_MODE: 'disabled',
      DB_EVEN_SSL_CA: '',
      ...overrides,
    },
  });
}

test('topology: validates node keys, boundary IDs, and modulo-2 placement', () => {
  assert.equal(isValidNodeKey('central'), true);
  assert.equal(isValidNodeKey('odd'), true);
  assert.equal(isValidNodeKey('even'), true);
  assert.equal(isValidNodeKey('shard1'), false);
  assert.equal(assertNodeKey('odd'), 'odd');
  assert.throws(() => assertNodeKey('unknown'), TopologyError);

  assert.equal(validateOrderId(ORDER_ID_MIN), 1);
  assert.equal(validateOrderId(ORDER_ID_MAX), 2147483647);

  for (const invalid of [0, -1, -100, 1.5, 2147483648, NaN, Infinity, '1', null, undefined]) {
    assert.throws(() => validateOrderId(invalid), TopologyError);
  }

  assert.equal(getFragmentNode(1), 'odd');
  assert.equal(getFragmentNode(19999), 'odd');
  assert.equal(getFragmentNode(2147483647), 'odd');
  assert.equal(getFragmentNode(2), 'even');
  assert.equal(getFragmentNode(20000), 'even');
  assert.equal(getFragmentNode(2147483646), 'even');

  assert.deepEqual(getRecordPlacement(101), {
    orderId: 101,
    parity: 'odd',
    centralNode: 'central',
    fragmentNode: 'odd',
    nodes: ['central', 'odd'],
  });

  assert.deepEqual(getRecordPlacement(200), {
    orderId: 200,
    parity: 'even',
    centralNode: 'central',
    fragmentNode: 'even',
    nodes: ['central', 'even'],
  });
});

test('pools: builds independent bounded options, disables multi-statements, preserves DATE strings, and maps TLS modes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-ssl-opt-'));
  const caFile = path.join(tmpDir, 'ca.pem');
  fs.writeFileSync(caFile, '-----BEGIN CERTIFICATE-----\nDUMMY_CA\n-----END CERTIFICATE-----\n');

  try {
    const cfg = makeConfig({
      DB_ODD_HOST: 'stadvdb-s01-02-server1',
      DB_ODD_PORT: '3306',
      DB_ODD_USER: 'roadrunner_peer',
      DB_ODD_TLS_MODE: 'verify_identity',
      DB_ODD_SSL_CA: caFile,
      DB_EVEN_TLS_MODE: 'verify_ca',
      DB_EVEN_SSL_CA: caFile,
    });

    const centralOpts = buildPoolOptions(cfg.databases.central, cfg.pool);
    assert.equal(centralOpts.port, 3311);
    assert.equal(centralOpts.ssl, undefined);
    assert.deepEqual(centralOpts.dateStrings, ['DATE']);
    assert.equal(centralOpts.multipleStatements, false);
    assert.equal(centralOpts.connectionLimit, 8);
    assert.equal(centralOpts.queueLimit, 32);
    assert.equal(centralOpts.connectTimeout, 2500);

    const oddSsl = buildSslOptions(cfg.databases.odd);
    assert.equal(oddSsl.rejectUnauthorized, true);
    assert.equal(oddSsl.verifyIdentity, true);
    assert.ok(oddSsl.ca.includes('DUMMY_CA'));

    const evenSsl = buildSslOptions(cfg.databases.even, 'DB_EVEN');
    assert.equal(evenSsl.rejectUnauthorized, true);
    assert.equal(evenSsl.verifyIdentity, false);
    assert.ok(evenSsl.ca.includes('DUMMY_CA'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pools: direct pool construction enforces remote TLS and verify_identity DNS-hostname restrictions', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-direct-tls-'));
  const caFile = path.join(tmpDir, 'ca.pem');
  fs.writeFileSync(caFile, '-----BEGIN CERTIFICATE-----\nDUMMY_CA\n-----END CERTIFICATE-----\n');

  const dummyMysql = {
    createPool() {
      throw new Error('createPool should not be called when TLS policy validation fails');
    },
  };

  try {
    const baseCfg = makeConfig();

    const makeDirectCfg = (oddPatch) => ({
      ...baseCfg,
      databases: {
        ...baseCfg.databases,
        odd: {
          ...baseCfg.databases.odd,
          ...oddPatch,
        },
      },
    });

    // 1. Remote host with disabled TLS -> rejected directly
    assert.throws(
      () =>
        createPoolManager(
          makeDirectCfg({ host: 'stadvdb-s01-02-server1', tlsMode: 'disabled', sslCa: null }),
          { mysql: dummyMysql }
        ),
      ConfigValidationError
    );

    // 2. Remote host downgraded to verify_ca -> rejected directly
    assert.throws(
      () =>
        createPoolManager(
          makeDirectCfg({ host: 'stadvdb-s01-02-server1', tlsMode: 'verify_ca', sslCa: caFile }),
          { mysql: dummyMysql }
        ),
      ConfigValidationError
    );

    // 3. IP literal with verify_identity -> rejected directly
    assert.throws(
      () =>
        createPoolManager(
          makeDirectCfg({ host: '127.0.0.1', tlsMode: 'verify_identity', sslCa: caFile }),
          { mysql: dummyMysql }
        ),
      ConfigValidationError
    );

    // 4. Loopback IP with verify_ca -> permitted directly
    let poolsBuilt = 0;
    const okManager = createPoolManager(
      makeDirectCfg({ host: '127.0.0.1', tlsMode: 'verify_ca', sslCa: caFile }),
      {
        mysql: {
          createPool() {
            poolsBuilt += 1;
            return { on() {}, async end() {} };
          },
        },
      }
    );
    assert.equal(poolsBuilt, 3);
    okManager.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('errors: sanitizes both ordinary errors and pre-wrapped DatabaseError instances without exposing secrets', () => {
  const secrets = ['top-secret-pw-123'];

  const rawErr = new Error(
    "Login failed for mysql://app:top-secret-pw-123@db.local/orders password='top-secret-pw-123'"
  );
  rawErr.code = 'ER_ACCESS_DENIED_ERROR';
  const wrapped = sanitizeDatabaseError(rawErr, 'central', {}, secrets);

  assert.equal(wrapped instanceof DatabaseError, true);
  assert.equal(wrapped.message.includes('top-secret-pw-123'), false);
  assert.equal(wrapped.message.includes('mysql://[REDACTED]'), true);

  // Pre-constructed DatabaseError containing an unredacted secret must also be sanitized
  const dirtyDbErr = new DatabaseError(
    'Prewrapped failure using top-secret-pw-123 at mysql://user:top-secret-pw-123@host/db',
    { nodeKey: 'odd', code: 'ER_BAD_DB_ERROR', outcome: 'FAILED_BEFORE_BEGIN' }
  );
  const reSanitized = sanitizeDatabaseError(
    dirtyDbErr,
    'odd',
    { messagePrefix: 'Transaction aborted' },
    secrets
  );
  assert.equal(reSanitized.message.includes('top-secret-pw-123'), false);
  assert.equal(reSanitized.message.includes('mysql://[REDACTED]'), true);
  assert.equal(reSanitized.code, 'ER_BAD_DB_ERROR');

  const safePayload = reSanitized.toSafeJSON();
  assert.equal('message' in safePayload, false);
  assert.equal('sql' in safePayload, false);
  assert.equal(safePayload.code, 'ER_BAD_DB_ERROR');
  assert.equal(safePayload.nodeKey, 'odd');
});

test('isolation allowlist: cannot be mutated through exported ISOLATION_LEVELS state', () => {
  assert.equal(Object.isFrozen(ISOLATION_LEVELS), true);
  assert.equal(ISOLATION_LEVELS.size, 4);
  assert.equal(ISOLATION_LEVELS.set, undefined);
  assert.equal(ISOLATION_LEVELS.delete, undefined);
  assert.equal(ISOLATION_LEVELS.clear, undefined);
  assert.equal(ISOLATION_LEVELS.has('SERIALIZABLE'), true);

  assert.throws(() => {
    ISOLATION_LEVELS.set = () => {};
  }, TypeError);

  assert.throws(() => normalizeIsolationLevel('SNAPSHOT'), DatabaseError);
  assert.throws(() => normalizeIsolationLevel('READ COMMITTED; DROP TABLE Orders'), DatabaseError);
});

test('pools (mocked): distinguishes query timeout, destroys timed-out connections, and enforces queue bounds without retries', async () => {
  let getConnectionCalls = 0;
  const querySpecs = [];
  const destroyed = [];
  const released = [];
  let mode = 'timeout';

  const mockMysql = {
    createPool() {
      return {
        on() {},
        async getConnection() {
          getConnectionCalls += 1;
          if (mode === 'queue_full') {
            throw new Error('Queue limit reached.');
          }
          return {
            async execute(spec) {
              querySpecs.push(spec);
              if (mode === 'timeout') {
                const err = new Error('Query inactivity timeout');
                err.code = 'PROTOCOL_SEQUENCE_TIMEOUT';
                throw err;
              }
              return [[{ ok: 1 }], []];
            },
            async query(spec) {
              querySpecs.push(spec);
              return [[{ ok: 1 }], []];
            },
            release() {
              released.push('released');
            },
            destroy() {
              destroyed.push('destroyed');
            },
          };
        },
        async end() {},
      };
    },
  };

  const manager = createPoolManager(makeConfig(), { mysql: mockMysql });
  assert.equal(getConnectionCalls, 0); // Lazy initialization

  // 1. Default query timeout uses queryTimeoutMs (7500), destroys connection on timeout, zero retries
  await assert.rejects(
    () => manager.execute('central', 'SELECT SLEEP(20)', []),
    (err) =>
      err instanceof DatabaseError &&
      err.code === 'PROTOCOL_SEQUENCE_TIMEOUT' &&
      err.isTimeout === true &&
      err.isTransient === true &&
      err.message.includes('server-side statement execution may continue')
  );
  assert.equal(getConnectionCalls, 1);
  assert.equal(querySpecs[0].timeout, 7500);
  assert.equal(destroyed.length, 1);
  assert.equal(released.length, 0);

  // 2. timeoutMs: 0 omits client timeout for concurrency lock-wait flexibility
  mode = 'ok';
  await manager.execute('central', 'SELECT 1', [], { timeoutMs: 0 });
  assert.equal('timeout' in querySpecs[1], false);
  assert.equal(released.length, 1);

  // 3. Queue limit overflow maps cleanly without retrying
  mode = 'queue_full';
  await assert.rejects(
    () => manager.execute('central', 'SELECT 1', []),
    (err) =>
      err instanceof DatabaseError &&
      err.code === 'POOL_QUEUE_LIMIT' &&
      err.isTransient === true
  );
  assert.equal(getConnectionCalls, 3);

  await manager.close();
  await assert.rejects(
    () => manager.execute('central', 'SELECT 1', []),
    (err) => err instanceof DatabaseError && err.code === 'POOL_CLOSED'
  );
});

test('transactions (mocked failure paths): handles start failure, rollback, own vs propagated UNCERTAIN_COMMIT, rollback failure, and zero retries', async () => {
  function createMockTxManager(behavior = {}) {
    const events = [];
    let acquireCalls = 0;

    const manager = {
      nodeIds: ['central', 'odd', 'even'],
      secrets: () => ['unit-secret-central'],
      async acquireConnection(nodeKey) {
        acquireCalls += 1;
        events.push(`acquire:${nodeKey}`);
        if (behavior.acquireError) {
          throw behavior.acquireError;
        }
        return {
          connection: {},
          async query(sql) {
            events.push(`query:${sql}`);
            if (behavior.setIsoError && sql.startsWith('SET TRANSACTION ISOLATION LEVEL')) {
              throw behavior.setIsoError;
            }
          },
          async beginTransaction() {
            events.push('begin');
            if (behavior.beginError) {
              throw behavior.beginError;
            }
          },
          async commit() {
            events.push('commit');
            if (behavior.commitError) {
              throw behavior.commitError;
            }
          },
          async rollback() {
            events.push('rollback');
            if (behavior.rollbackError) {
              throw behavior.rollbackError;
            }
          },
          release() {
            events.push('release');
          },
          destroy() {
            events.push('destroy');
          },
        };
      },
    };
    return { manager, events, getAcquireCalls: () => acquireCalls };
  }

  // 1. Transaction-start failure (beginTransaction fails) -> no rollback attempted, connection destroyed, no retry
  {
    const beginErr = new Error('Socket closed before begin unit-secret-central');
    beginErr.code = 'ECONNRESET';
    const { manager, events, getAcquireCalls } = createMockTxManager({ beginError: beginErr });

    await assert.rejects(
      () => withTransactionOnManager(manager, 'central', 'REPEATABLE READ', async () => {}),
      (err) =>
        err instanceof DatabaseError &&
        err.outcome === 'FAILED_BEFORE_BEGIN' &&
        err.rollbackConfirmed === false &&
        err.outerRollbackConfirmed === false &&
        !err.message.includes('unit-secret-central')
    );

    assert.equal(getAcquireCalls(), 1);
    assert.deepEqual(events, [
      'acquire:central',
      'query:SET TRANSACTION ISOLATION LEVEL REPEATABLE READ',
      'begin',
      'destroy',
    ]);
  }

  // 2. Pre-commit callback failure -> confirmed rollback, released cleanly, no retry
  {
    const { manager, events, getAcquireCalls } = createMockTxManager();
    const workErr = new Error('constraint violation unit-secret-central');
    workErr.code = 'ER_DUP_ENTRY';

    await assert.rejects(
      () =>
        withTransactionOnManager(manager, 'central', 'REPEATABLE READ', async () => {
          throw workErr;
        }),
      (err) =>
        err instanceof DatabaseError &&
        err.outcome === 'ROLLED_BACK' &&
        err.rollbackConfirmed === true &&
        err.outerRollbackConfirmed === true &&
        err.code === 'ER_DUP_ENTRY' &&
        !err.message.includes('unit-secret-central')
    );

    assert.equal(getAcquireCalls(), 1);
    assert.deepEqual(events, [
      'acquire:central',
      'query:SET TRANSACTION ISOLATION LEVEL REPEATABLE READ',
      'begin',
      'rollback',
      'release',
    ]);
  }

  // 3. Propagated UNCERTAIN_COMMIT thrown by callback -> outer tx MUST rollback its own local tx,
  // release cleanly, and preserve outcome UNCERTAIN_COMMIT / rollbackConfirmed false for the inner tx
  {
    const { manager, events, getAcquireCalls } = createMockTxManager();
    const innerUncertain = new DatabaseError('Inner peer commit outcome uncertain', {
      nodeKey: 'odd',
      code: 'PROTOCOL_CONNECTION_LOST',
      outcome: 'UNCERTAIN_COMMIT',
      rollbackConfirmed: false,
      isConnectionError: true,
    });

    await assert.rejects(
      () =>
        withTransactionOnManager(manager, 'central', 'SERIALIZABLE', async () => {
          throw innerUncertain;
        }),
      (err) =>
        err instanceof DatabaseError &&
        err.outcome === 'UNCERTAIN_COMMIT' &&
        err.outerOutcome === 'ROLLED_BACK' &&
        err.rollbackConfirmed === false &&
        err.outerRollbackConfirmed === true &&
        err.code === 'PROTOCOL_CONNECTION_LOST'
    );

    assert.equal(getAcquireCalls(), 1);
    assert.deepEqual(events, [
      'acquire:central',
      'query:SET TRANSACTION ISOLATION LEVEL SERIALIZABLE',
      'begin',
      'rollback',
      'release',
    ]);
  }

  // 3b. Propagated UNCERTAIN_COMMIT + outer rollback failure -> preserves BOTH unresolved outcomes
  {
    const rbErr = new Error('Outer rollback socket dropped');
    rbErr.code = 'ECONNRESET';
    const { manager, events, getAcquireCalls } = createMockTxManager({ rollbackError: rbErr });
    const innerUncertain = new DatabaseError('Inner peer commit outcome uncertain', {
      nodeKey: 'odd',
      code: 'PROTOCOL_CONNECTION_LOST',
      outcome: 'UNCERTAIN_COMMIT',
      rollbackConfirmed: false,
      isConnectionError: true,
    });

    await assert.rejects(
      () =>
        withTransactionOnManager(manager, 'central', 'SERIALIZABLE', async () => {
          throw innerUncertain;
        }),
      (err) =>
        err instanceof DatabaseError &&
        err.outcome === 'UNCERTAIN_COMMIT' &&
        err.outerOutcome === 'ROLLBACK_FAILED' &&
        err.rollbackConfirmed === false &&
        err.outerRollbackConfirmed === false &&
        err.toSafeJSON().outerOutcome === 'ROLLBACK_FAILED'
    );

    assert.equal(getAcquireCalls(), 1);
    assert.deepEqual(events, [
      'acquire:central',
      'query:SET TRANSACTION ISOLATION LEVEL SERIALIZABLE',
      'begin',
      'rollback',
      'destroy',
    ]);
  }

  // 4. Own commit failure -> UNCERTAIN_COMMIT, skips rollback, destroys connection, NO retry
  {
    const commitErr = new Error('Lost connection during commit');
    commitErr.code = 'PROTOCOL_CONNECTION_LOST';
    const { manager, events, getAcquireCalls } = createMockTxManager({ commitError: commitErr });

    let callbackRuns = 0;
    await assert.rejects(
      () =>
        withTransactionOnManager(manager, 'odd', 'SERIALIZABLE', async () => {
          callbackRuns += 1;
          return 'should-not-succeed';
        }),
      (err) =>
        err instanceof DatabaseError &&
        err.outcome === 'UNCERTAIN_COMMIT' &&
        err.rollbackConfirmed === false &&
        err.code === 'PROTOCOL_CONNECTION_LOST' &&
        err.isConnectionError === true
    );

    assert.equal(callbackRuns, 1);
    assert.equal(getAcquireCalls(), 1);
    assert.deepEqual(events, [
      'acquire:odd',
      'query:SET TRANSACTION ISOLATION LEVEL SERIALIZABLE',
      'begin',
      'commit',
      'destroy',
    ]);
  }

  // 5. Rollback failure -> ROLLBACK_FAILED, destroys connection, NO retry
  {
    const rbErr = new Error('Socket dead on rollback');
    rbErr.code = 'ECONNRESET';
    const { manager, events } = createMockTxManager({ rollbackError: rbErr });

    await assert.rejects(
      () =>
        withTransactionOnManager(manager, 'even', 'READ UNCOMMITTED', async () => {
          throw new Error('simulated app error');
        }),
      (err) =>
        err instanceof DatabaseError &&
        err.outcome === 'ROLLBACK_FAILED' &&
        err.rollbackConfirmed === false &&
        err.outerRollbackConfirmed === false
    );

    assert.deepEqual(events, [
      'acquire:even',
      'query:SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED',
      'begin',
      'rollback',
      'destroy',
    ]);
  }
});

const { createHealthService } = require('../src/db/health');

function healthService(acquireConnection, deadlineMs) {
  return createHealthService({ config: { nodeId: 'central' }, poolManager: { acquireConnection }, deadlineMs });
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test('health probes share concurrent work and release each usable connection once', async () => {
  const acquisitions = [];
  const releases = [];
  const held = Promise.withResolvers();
  const service = healthService(async (id) => {
    acquisitions.push(id);
    await held.promise;
    return {
      query: async ({sql, timeout}) => {
        assert.equal(sql, 'SELECT 1 AS ok');
        assert.ok(timeout > 0 && timeout < 480);
        return [[{ ok: 1 }]];
      },
      release: () => releases.push(id),
    };
  }, 500);
  const first = service.check();
  const second = service.check();
  assert.deepEqual(acquisitions, ['central', 'odd', 'even']);
  await new Promise(resolve => setTimeout(resolve, 40));
  held.resolve();
  const results = await Promise.all([first, second]);
  assert.deepEqual(releases, acquisitions);
  assert.deepEqual(results[0].nodes, results[1].nodes);
  assert.equal(results[0].status, 'healthy');
});

test('health bounds repeated acquisition timeouts, releases late connections and recovers', async () => {
  const held = new Map([['odd', Promise.withResolvers()], ['even', Promise.withResolvers()]]);
  const calls = [];
  const lateReleased = [];
  const service = healthService(async (id) => {
    calls.push(id);
    if (held.has(id)) return held.get(id).promise;
    return { query: async () => [[{ ok: 1 }]], release() {} };
  }, 30);
  const first = await service.check();
  assert.equal(first.status, 'degraded');
  assert.deepEqual(first.nodes.map(node => node.reason), [undefined, 'ACQUIRE_TIMEOUT', 'ACQUIRE_TIMEOUT']);
  for (let i = 0; i < 4; i++) {
    const report = await service.check();
    assert.deepEqual(report.nodes.map(node => node.reason), [undefined, 'PROBE_PENDING', 'PROBE_PENDING']);
  }
  assert.equal(calls.filter(id => id !== 'central').length, 2);
  held.get('odd').resolve({
    release: () => lateReleased.push('odd'),
    query: () => assert.fail('Late-acquired connection must never query'),
  });
  held.get('even').reject(Object.assign(new Error('late driver detail'), { code: 'ECONNREFUSED' }));
  held.clear();
  await nextTurn();
  assert.deepEqual(lateReleased, ['odd']);
  assert.equal((await service.check()).status, 'healthy');
});

test('health destroys a timed-out query connection and ignores its late rejection after recovery', async () => {
  const query = Promise.withResolvers();
  let destroyed = 0;
  let oddCount = 0;
  const service = healthService(async (id) => {
    if (id === 'odd' && ++oddCount === 1) {
      return { query: () => query.promise, release: () => assert.fail('Unsafe connection released'), destroy: () => { destroyed++; } };
    }
    return { query: async () => [[{ ok: 1 }]], release() {} };
  }, 30);
  const first = await service.check();
  assert.equal(first.nodes[1].reason, 'QUERY_TIMEOUT');
  assert.equal(destroyed, 1);
  assert.equal((await service.check()).status, 'healthy');
  query.reject(Object.assign(new Error('late query detail'), { code: 'PROTOCOL_CONNECTION_LOST' }));
  await nextTurn();
  assert.equal(destroyed, 1);
});

test('health distinguishes saturation, malformed results and driver query failures safely', async () => {
  const events = [];
  const service = healthService(async (id) => {
    if (id === 'central') throw Object.assign(new Error('private pool detail'), { code: 'POOL_QUEUE_LIMIT' });
    return {
      async query() {
        if (id === 'even') throw Object.assign(new Error('private query detail'), { code: 'ER_ACCESS_DENIED_ERROR' });
        return [[{ ok: 0 }]];
      },
      release: () => events.push('release ' + id),
      destroy: () => events.push('destroy ' + id),
    };
  });
  const report = await service.check();
  assert.equal(report.status, 'unavailable');
  assert.deepEqual(report.nodes.map(({ status, reason }) => [status, reason]), [
    ['unverified', 'POOL_BUSY'], ['unavailable', 'UNEXPECTED_RESULT'], ['unavailable', 'QUERY_FAILED'],
  ]);
  assert.deepEqual(events, ['release odd', 'destroy even']);
  assert.ok(!JSON.stringify(report).includes('private'));
  await assert.rejects(healthService(async () => { throw new TypeError('unexpected'); }).check(), TypeError);
});

test('withTransactionOnConnection: same protocol on a caller-held connection, never releases it', async () => {
  function fakeConnection({ failCommit = false } = {}) {
    const calls = [];
    return {
      calls,
      async query(sql) {
        calls.push(sql);
        return [[]];
      },
      async beginTransaction() {
        calls.push('BEGIN');
      },
      async commit() {
        calls.push('COMMIT');
        if (failCommit) {
          const err = new Error('lost');
          err.code = 'PROTOCOL_CONNECTION_LOST';
          throw err;
        }
      },
      async rollback() {
        calls.push('ROLLBACK');
      },
      release() {
        calls.push('release');
      },
      destroy() {
        calls.push('destroy');
      },
    };
  }

  const ok = fakeConnection();
  let unusable = 0;
  const value = await withTransactionOnConnection(ok, 'central', 'read committed', async () => 42, {
    onConnectionUnusable: () => {
      unusable += 1;
    },
  });
  assert.equal(value, 42);
  assert.deepEqual(ok.calls, ['SET TRANSACTION ISOLATION LEVEL READ COMMITTED', 'BEGIN', 'COMMIT']);
  assert.equal(unusable, 0);

  const rolledBack = fakeConnection();
  await assert.rejects(
    withTransactionOnConnection(rolledBack, 'odd', 'SERIALIZABLE', async () => {
      throw new Error('boom');
    }),
    (err) => err instanceof DatabaseError && err.outcome === 'ROLLED_BACK'
  );
  assert.deepEqual(rolledBack.calls.slice(-1), ['ROLLBACK']);

  const uncertain = fakeConnection({ failCommit: true });
  await assert.rejects(
    withTransactionOnConnection(uncertain, 'even', 'REPEATABLE READ', async () => 1, {
      secrets: ['pw'],
      onConnectionUnusable: () => {
        unusable += 1;
      },
    }),
    (err) => err.outcome === 'UNCERTAIN_COMMIT'
  );
  assert.equal(unusable, 1, 'uncertain commit must tell the caller to destroy the session');

  for (const conn of [ok, rolledBack, uncertain]) {
    assert.equal(conn.calls.includes('release'), false);
    assert.equal(conn.calls.includes('destroy'), false);
  }

  await assert.rejects(
    withTransactionOnConnection(fakeConnection(), 'central', 'SNAPSHOT', async () => {}),
    (err) => err.code === 'INVALID_ISOLATION_LEVEL'
  );
});

test('pools (mocked): bounded acquisition times out, releases the late connection, and leaves normal acquires unchanged', async () => {
  const pending = [];
  let behaviour = 'hang';
  const mockMysql = {
    createPool() {
      return {
        on() {},
        getConnection() {
          if (behaviour === 'immediate') {
            return Promise.resolve({ id: 'fast', release() {} });
          }
          return new Promise((resolve, reject) => {
            pending.push({ resolve, reject });
          });
        },
        async end() {},
      };
    },
  };
  const manager = createPoolManager(makeConfig({ DB_ACQUIRE_TIMEOUT_MS: '150' }), { mysql: mockMysql });

  // 1. Default deadline from DB_ACQUIRE_TIMEOUT_MS.
  const startedAt = Date.now();
  await assert.rejects(manager.acquireConnection('central'), (err) => {
    assert.ok(err instanceof DatabaseError);
    assert.equal(err.code, 'POOL_ACQUIRE_TIMEOUT');
    assert.equal(err.nodeKey, 'central');
    assert.equal(err.isTimeout, true);
    assert.equal(err.isTransient, true);
    assert.equal(err.message.includes('unit-secret'), false);
    return true;
  });
  const waited = Date.now() - startedAt;
  assert.ok(waited >= 140 && waited < 1000, `timed out after ${waited} ms`);

  // 2. The connection that arrives later goes straight back to the pool, exactly once.
  let releases = 0;
  pending.shift().resolve({ release: () => { releases += 1; } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(releases, 1);

  // 3. A late failure after timing out is swallowed (no unhandled rejection).
  const lateFailure = manager.acquireConnection('odd', { timeoutMs: 20 });
  await assert.rejects(lateFailure, { code: 'POOL_ACQUIRE_TIMEOUT' });
  pending.shift().reject(Object.assign(new Error('late failure'), { code: 'ECONNRESET' }));
  await new Promise((resolve) => setImmediate(resolve));

  // 4. A connection that arrives before the deadline is returned and not released.
  const inTime = manager.acquireConnection('even', { timeoutMs: 500 });
  let inTimeReleases = 0;
  const conn = { release: () => { inTimeReleases += 1; } };
  pending.shift().resolve(conn);
  assert.equal(await inTime, conn);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(inTimeReleases, 0);

  // 5. timeoutMs: 0 waits without a deadline.
  const unbounded = manager.acquireConnection('central', { timeoutMs: 0 });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const late = { release() {} };
  pending.shift().resolve(late);
  assert.equal(await unbounded, late);

  // 6. Invalid options are rejected before touching the pool.
  const before = pending.length;
  await assert.rejects(manager.acquireConnection('central', { timeoutMs: -5 }), { code: 'INVALID_QUERY_OPTIONS' });
  assert.equal(pending.length, before);

  // 7. Ordinary immediate acquisition is unaffected.
  behaviour = 'immediate';
  assert.equal((await manager.acquireConnection('central')).id, 'fast');
  await manager.close();
});
