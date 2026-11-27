'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');

const { loadConfig } = require('../src/config');
const { DatabaseError } = require('../src/db');
const { createApp } = require('../src/app');
const { mapToHttpError } = require('../src/http/errors');
const { startServer } = require('../src/server');

async function getUnusedEphemeralPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function makeTestConfig(overrides = {}) {
  return loadConfig({
    env: {
      NODE_ENV: 'test',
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
      DB_CENTRAL_PASSWORD: 'http-unit-secret-central',
      DB_CENTRAL_TLS_MODE: 'disabled',
      DB_CENTRAL_SSL_CA: '',
      DB_ODD_HOST: '127.0.0.1',
      DB_ODD_PORT: '3312',
      DB_ODD_NAME: 'roadrunner_shard_odd',
      DB_ODD_USER: 'roadrunner_app',
      DB_ODD_PASSWORD: 'http-unit-secret-odd',
      DB_ODD_TLS_MODE: 'disabled',
      DB_ODD_SSL_CA: '',
      DB_EVEN_HOST: '127.0.0.1',
      DB_EVEN_PORT: '3313',
      DB_EVEN_NAME: 'roadrunner_shard_even',
      DB_EVEN_USER: 'roadrunner_app',
      DB_EVEN_PASSWORD: 'http-unit-secret-even',
      DB_EVEN_TLS_MODE: 'disabled',
      DB_EVEN_SSL_CA: '',
      ...overrides,
    },
  });
}

function createTrackingPoolManager(options = {}) {
  const events = [];
  let dbCallCount = 0;
  let closeCalls = 0;

  return {
    events,
    getDbCallCount: () => dbCallCount,
    getCloseCalls: () => closeCalls,
    nodeIds: ['central', 'odd', 'even'],
    async acquireConnection() {
      dbCallCount += 1;
      const err = new Error('Simulated unreachable DB http-unit-secret-central');
      err.code = 'ECONNREFUSED';
      throw err;
    },
    async execute() {
      dbCallCount += 1;
      throw new Error('Unexpected execute call');
    },
    async query() {
      dbCallCount += 1;
      throw new Error('Unexpected query call');
    },
    async close() {
      closeCalls += 1;
      events.push('poolsClosed');
      if (options.hangClose) {
        await new Promise(() => {});
      }
    },
    isClosed: () => closeCalls > 0,
  };
}

test('app factory: validates injected dependencies, skips eager DB calls, and does not listen automatically', () => {
  const poolManager = createTrackingPoolManager();
  const cfg = makeTestConfig();

  assert.throws(() => createApp(), TypeError);
  assert.throws(() => createApp({ config: cfg }), TypeError);

  const app = createApp({ config: cfg, poolManager });
  assert.equal(typeof app, 'function');
  assert.equal(poolManager.getDbCallCount(), 0);
});

test('HTTP server & API contracts: routes, 501 responses, validation 400, 404, 413, static CSS, and security headers', async () => {
  const poolManager = createTrackingPoolManager();
  const cfg = makeTestConfig({ NODE_ID: 'odd' });
  const runtime = await startServer({ config: cfg, poolManager, port: 0 });

  try {
    assert.equal(runtime.address.address, '127.0.0.1');
    assert.ok(runtime.address.port > 0);
    const baseUrl = `http://${runtime.address.address}:${runtime.address.port}`;

    // 1. All 7 provisional routes must respond with 501 and consistent sanitized JSON
    const provisionalRoutes = [
      ['GET', '/health'],
      ['GET', '/api/orders'],
      ['GET', '/api/orders/1'],
      ['GET', '/api/reports'],
      ['POST', '/api/orders', '{}'],
      ['PATCH', '/api/orders/2', '{}'],
      ['DELETE', '/api/orders/2'],
    ];

    for (const [method, routePath, body] of provisionalRoutes) {
      const res = await fetch(`${baseUrl}${routePath}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body,
      });

      assert.equal(res.status, 501, `${method} ${routePath} expected 501`);
      assert.equal(res.headers.get('x-powered-by'), null);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
      assert.ok(res.headers.get('content-security-policy'));
      assert.match(res.headers.get('content-type'), /^application\/json/);

      const payload = await res.json();
      assert.equal(payload.error.code, 'NOT_IMPLEMENTED');
      assert.equal(payload.error.details.nodeId, 'odd');
      const rawText = JSON.stringify(payload);
      assert.equal(rawText.includes('http-unit-secret'), false);
      assert.equal(rawText.includes('SELECT '), false);
    }

    // 2. Invalid parameters -> 400 BAD_REQUEST
    for (const badPath of [
      '/api/orders?limit=999',
      '/api/orders?sortBy=nonexistent',
      '/api/orders?dateFrom=2025-02-30',
      '/api/orders/not-an-id',
      '/api/reports?type=unknown',
    ]) {
      const res = await fetch(`${baseUrl}${badPath}`);
      assert.equal(res.status, 400, `${badPath} expected 400`);
      const payload = await res.json();
      assert.equal(payload.error.code, 'BAD_REQUEST');
    }

    // 3. Unknown endpoint -> 404 NOT_FOUND
    {
      const res = await fetch(`${baseUrl}/does-not-exist`);
      assert.equal(res.status, 404);
      const payload = await res.json();
      assert.equal(payload.error.code, 'NOT_FOUND');
    }

    // 4. Malformed JSON -> 400 MALFORMED_JSON
    {
      const res = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"broken": ',
      });
      assert.equal(res.status, 400);
      const payload = await res.json();
      assert.equal(payload.error.code, 'MALFORMED_JSON');
    }

    // 5. Oversized JSON payload (> 64kb) -> 413 PAYLOAD_TOO_LARGE
    {
      const largeBody = JSON.stringify({ pad: 'a'.repeat(80 * 1024) });
      const res = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: largeBody,
      });
      assert.equal(res.status, 413);
      const payload = await res.json();
      assert.equal(payload.error.code, 'PAYLOAD_TOO_LARGE');
    }

    // 6. Static asset serving from public/
    {
      const res = await fetch(`${baseUrl}/css/styles.css`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /^text\/css/);
      const css = await res.text();
      assert.ok(css.includes('tailwindcss'));
    }

    // Unimplemented endpoints must never query or mutate the database
    assert.equal(poolManager.getDbCallCount(), 0);
  } finally {
    await runtime.shutdown();
  }
});

test('app factory error mapper: distinguishes DB error categories and suppresses internal secrets/stacks', async () => {
  const poolManager = createTrackingPoolManager();
  const cfg = makeTestConfig();

  const cases = [
    {
      err: new DatabaseError('Secret leak http-unit-secret-central', {
        nodeKey: 'central',
        code: 'ECONNREFUSED',
        isConnectionError: true,
      }),
      expectedStatus: 503,
      expectedCode: 'DB_UNAVAILABLE',
    },
    {
      err: new DatabaseError('Query inactivity timeout', {
        nodeKey: 'odd',
        code: 'PROTOCOL_SEQUENCE_TIMEOUT',
        isTimeout: true,
        isTransient: true,
      }),
      expectedStatus: 503,
      expectedCode: 'DB_QUERY_TIMEOUT',
    },
    {
      err: new DatabaseError('Lost commit', {
        nodeKey: 'even',
        code: 'PROTOCOL_CONNECTION_LOST',
        outcome: 'UNCERTAIN_COMMIT',
        rollbackConfirmed: false,
      }),
      expectedStatus: 500,
      expectedCode: 'UNCERTAIN_COMMIT',
    },
    {
      err: new DatabaseError('Rollback failed', {
        nodeKey: 'central',
        code: 'ECONNRESET',
        outcome: 'ROLLBACK_FAILED',
        rollbackConfirmed: false,
        outerRollbackConfirmed: false,
      }),
      expectedStatus: 500,
      expectedCode: 'ROLLBACK_FAILED',
    },
    {
      err: new DatabaseError('Dup', {
        nodeKey: 'central',
        code: 'ER_DUP_ENTRY',
        outcome: 'ROLLED_BACK',
        rollbackConfirmed: true,
      }),
      expectedStatus: 500,
      expectedCode: 'TRANSACTION_ROLLED_BACK',
    },
    {
      err: new Error('SELECT * FROM Orders WHERE password="http-unit-secret-central"'),
      expectedStatus: 500,
      expectedCode: 'INTERNAL_SERVER_ERROR',
    },
  ];

  for (const item of cases) {
    const mapped = mapToHttpError(item.err);
    assert.equal(mapped.status, item.expectedStatus);
    assert.equal(mapped.code, item.expectedCode);
    const json = JSON.stringify(mapped.toResponseBody());
    assert.equal(json.includes('http-unit-secret'), false);
    assert.equal(json.includes('SELECT * FROM'), false);
    assert.equal(json.includes('Error:'), false);
  }

  // Exercise real HTTP error serialization using injected provisional service
  const runtime = await startServer({
    config: cfg,
    poolManager,
    port: 0,
    services: {
      orderService: {
        async listOrders() {
          throw new Error('Unhandled sensitive SQL SELECT * FROM Orders http-unit-secret-central');
        },
        async getOrderById() {},
        async createOrder() {},
        async updateOrder() {},
        async deleteOrder() {},
      },
    },
  });

  try {
    const baseUrl = `http://${runtime.address.address}:${runtime.address.port}`;
    const res = await fetch(`${baseUrl}/api/orders`);
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.error.code, 'INTERNAL_SERVER_ERROR');
    assert.equal(JSON.stringify(body).includes('http-unit-secret'), false);
    assert.equal(JSON.stringify(body).includes('SELECT * FROM'), false);
  } finally {
    await runtime.shutdown();
  }
});

test('HTTP server: handles port conflicts cleanly, closes HTTP before DB pools, is idempotent, and enforces shutdown deadline', async () => {
  const pmA = createTrackingPoolManager();
  const runtimeA = await startServer({ config: makeTestConfig(), poolManager: pmA, port: 0 });

  try {
    // 1. Port conflict produces sanitized EADDRINUSE error
    const pmConflict = createTrackingPoolManager();
    await assert.rejects(
      () =>
        startServer({
          config: makeTestConfig({ APP_PORT: String(runtimeA.address.port) }),
          poolManager: pmConflict,
        }),
      (err) =>
        err.code === 'EADDRINUSE' &&
        err.message.includes(String(runtimeA.address.port)) &&
        !err.message.includes('http-unit-secret')
    );

    // 2. Orderly shutdown: HTTP stops listening before pools close; repeated calls are idempotent
    const originalClose = runtimeA.server.close.bind(runtimeA.server);
    runtimeA.server.close = (cb) => {
      return originalClose((err) => {
        pmA.events.push('serverClosed');
        cb(err);
      });
    };

    await Promise.all([runtimeA.shutdown(), runtimeA.shutdown()]);
    assert.equal(pmA.getCloseCalls(), 1);
    assert.deepEqual(pmA.events, ['serverClosed', 'poolsClosed']);
    assert.equal(runtimeA.server.listening, false);
  } finally {
    if (runtimeA.server.listening) {
      await runtimeA.shutdown();
    }
  }

  // 3. Bounded shutdown deadline when pool close hangs
  const pmHung = createTrackingPoolManager({ hangClose: true });
  const runtimeHung = await startServer({
    config: makeTestConfig(),
    poolManager: pmHung,
    port: 0,
    shutdownTimeoutMs: 60,
  });

  await assert.rejects(
    () => runtimeHung.shutdown(),
    (err) => err.code === 'SHUTDOWN_TIMEOUT'
  );
  assert.equal(runtimeHung.server.listening, false);
});

test('HTTP server CLI: boots with valid external env despite unreachable DBs and exits on invalid config without secrets', async () => {
  const serverEntry = path.resolve(__dirname, '../src/server.js');
  const ephemeralPort = await getUnusedEphemeralPort();
  const baseEnv = {
    ...process.env,
    NODE_ENV: 'test',
    NODE_ID: 'even',
    APP_HOST: '127.0.0.1',
    APP_PORT: String(ephemeralPort),
    DB_POOL_LIMIT: '10',
    DB_QUEUE_LIMIT: '50',
    DB_CONNECT_TIMEOUT_MS: '1000',
    DB_QUERY_TIMEOUT_MS: '5000',
    DB_CENTRAL_HOST: '127.0.0.1',
    DB_CENTRAL_PORT: '39991',
    DB_CENTRAL_NAME: 'roadrunner_central',
    DB_CENTRAL_USER: 'roadrunner_app',
    DB_CENTRAL_PASSWORD: 'cli-test-secret-pw',
    DB_CENTRAL_TLS_MODE: 'disabled',
    DB_CENTRAL_SSL_CA: '',
    DB_ODD_HOST: '127.0.0.1',
    DB_ODD_PORT: '39992',
    DB_ODD_NAME: 'roadrunner_shard_odd',
    DB_ODD_USER: 'roadrunner_app',
    DB_ODD_PASSWORD: 'cli-test-secret-pw',
    DB_ODD_TLS_MODE: 'disabled',
    DB_ODD_SSL_CA: '',
    DB_EVEN_HOST: '127.0.0.1',
    DB_EVEN_PORT: '39993',
    DB_EVEN_NAME: 'roadrunner_shard_even',
    DB_EVEN_USER: 'roadrunner_app',
    DB_EVEN_PASSWORD: 'cli-test-secret-pw',
    DB_EVEN_TLS_MODE: 'disabled',
    DB_EVEN_SSL_CA: '',
  };

  // 1. Valid CLI startup (ports 39991..39993 are closed, verifying lazy DB startup succeeds)
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverEntry], {
      env: baseEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';

    const guard = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI startup timed out. stdout=${stdout} stderr=${stderr}`));
    }, 5000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (stdout.includes('listening on http://127.0.0.1:')) {
        child.kill('SIGTERM');
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('exit', (code) => {
      clearTimeout(guard);
      try {
        assert.match(stdout, /Node "even" listening on http:\/\/127\.0\.0\.1:\d+/);
        assert.equal(stderr.includes('cli-test-secret-pw'), false);
        assert.ok(code === 0 || code === null);
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  });

  // 2. Invalid config exits non-zero safely without leaking credentials
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverEntry], {
      env: { ...baseEnv, NODE_ID: 'invalid_node' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('exit', (code) => {
      try {
        assert.equal(code, 1);
        assert.match(stderr, /Startup failed:.*NODE_ID/);
        assert.equal(stderr.includes('cli-test-secret-pw'), false);
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  });
});
