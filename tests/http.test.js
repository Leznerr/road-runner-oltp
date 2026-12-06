'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

const { ConfigValidationError, loadConfig } = require('../src/config');
const { DatabaseError, TopologyError, initPools, closeAllPools } = require('../src/db');
const { createApp } = require('../src/app');
const { HttpError, badRequest, mapToHttpError } = require('../src/http/errors');
const {
  SAFE_QUERY_ERROR_MESSAGE,
  assertScalarQueryParams,
  readOptionalScalar,
} = require('../src/http/query');
const { parseListOrdersQuery } = require('../src/orders');
const { installSignalHandlers, startServer } = require('../src/server');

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

test('operations console serves its shell and same-origin assets under the accepted CSP', async () => {
  const poolManager = createTrackingPoolManager();
  const runtime = await startServer({ config: makeTestConfig(), poolManager, port: 0 });
  try {
    const base = `http://${runtime.address.address}:${runtime.address.port}`;
    const shell = await fetch(`${base}/`);
    assert.equal(shell.status, 200);
    assert.match(shell.headers.get('content-type'), /^text\/html/);
    const policy = shell.headers.get('content-security-policy');
    assert.equal(policy, "default-src 'self'; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
    const html = await shell.text();
    assert.match(html, /<title>Road Runner/);
    assert.match(html, /<main id="main-content"/);
    assert.match(html, /href="#orders"/);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)|\s(?:on\w+|style)\s*=|(?:src|href)="(?:https?:)?\/\//i);
    const assets = [...html.matchAll(/(?:src|href)="(\/(?:assets|css|js)\/[^"#]+)/g)].map((match) => match[1]);
    assert.ok(new Set(assets).size >= 6);
    for (const asset of new Set([...assets, '/js/api.mjs', '/js/orders.mjs'])) {
      const response = await fetch(`${base}${asset}`);
      assert.equal(response.status, 200, asset);
      assert.equal(response.headers.get('content-security-policy'), policy, asset);
      assert.ok((await response.arrayBuffer()).byteLength > 0, asset);
    }
    assert.equal(poolManager.getDbCallCount(), 0);
  } finally {
    await runtime.shutdown();
  }
});

test('mascot motion accelerates, decelerates, and returns every joint to its resting pose', async () => {
  const { runningFrames } = await import('../public/js/motion.mjs');
  const frames = runningFrames(8, 80);
  const { body, frontLeg, rearLeg, road } = frames;
  for (const [key, values] of Object.entries(frames)) {
    assert.equal(values.length, 81, key);
    if (key !== 'road') assert.deepEqual(values.at(0), values.at(-1), key);
  }
  assert.notEqual(body[24].transform, body[25].transform);
  assert.notEqual(frontLeg[40].transform, rearLeg[40].transform);
  const offset = (index) => Number.parseFloat(road[index].strokeDashoffset);
  assert.ok(offset(1) - offset(0) < offset(41) - offset(40));
  assert.ok(offset(80) - offset(79) < offset(41) - offset(40));
  assert.equal(offset(80) % 17, 0);
  const loop = runningFrames(1, 24, true);
  for (const [key, values] of Object.entries(loop)) {
    if (key !== 'road') assert.deepEqual(values.at(0), values.at(-1), key);
  }
  assert.equal(loop.road.at(-1).strokeDashoffset, '17px');
});

test('console client sends only approved query keys and preserves transaction outcome priority', async () => {
  const { orderQuery, readOrderList, hasFilters } = await import('../public/js/orders.mjs');
  const { explainFailure, RequestFailure, readResponse } = await import('../public/js/api.mjs');
  const input = new URLSearchParams({ orderNumber: ' A&B ', userId: '17', dateFrom: '', sortBy: 'id', sortDir: 'ASC', limit: '25', node: 'odd' });
  const query = orderQuery(input, 2);
  assert.deepEqual(Object.fromEntries(query), { page: '2', orderNumber: 'A&B', userId: '17', sortBy: 'id', sortDir: 'ASC', limit: '25' });

  const raw = '<img src="/private" onerror="alert(1)">';
  const response = new Response(raw, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  assert.equal(await readResponse(response, 'text'), raw);
  const failure = new Response(JSON.stringify({ error: { code: 'UNCERTAIN_COMMIT', message: raw } }), {
    status: 503,
    headers: { 'Content-Type': 'application/json' },
  });
  await assert.rejects(readResponse(failure, 'text'), (error) => {
    const message = explainFailure(error, 'orders');
    return error instanceof RequestFailure && /uncertain/i.test(message.title) && !JSON.stringify(message).includes(raw);
  });
  await assert.rejects(readResponse(new Response('{bad', { headers: { 'Content-Type': 'application/json' } }), 'json'), { code: 'UNEXPECTED_RESPONSE' });
  const allOrders = orderQuery(new URLSearchParams({ orderNumber: '', userId: ' ', sortBy: 'deliveryDate', sortDir: 'DESC', limit: '50' }), 1);
  assert.deepEqual(Object.fromEntries(allOrders), { page: '1', sortBy: 'deliveryDate', sortDir: 'DESC', limit: '50' });
  assert.equal(hasFilters(allOrders), false);
  assert.equal(hasFilters(query), true);
  assert.deepEqual(readOrderList([]), []);
  assert.throws(() => readOrderList([{ id: 1 }]), { code: 'UNEXPECTED_RESPONSE' });
});

test('console warns when order results are incomplete or possibly out of date', async () => {
  const { readNotice } = await import('../public/js/orders.mjs');
  const headers = (entries) => new Headers(entries);

  assert.equal(readNotice(headers({ 'X-Read-Source': 'central', 'X-Read-Freshness': 'current' })), null);
  assert.equal(readNotice(headers({ 'X-Read-Source': 'central' })), null, 'no check reported for a Node 1 read');

  const missing = readNotice(headers({ 'X-Read-Source': 'fragments', 'X-Read-Missing': 'even', 'X-Read-Freshness': 'unverified' }));
  assert.equal(missing.tone, 'warning');
  assert.match(missing.title, /incomplete/i);
  assert.match(missing.description, /even-numbered orders are missing/i);

  const catchingUp = readNotice(headers({ 'X-Read-Source': 'central', 'X-Read-Freshness': 'catching-up' }));
  assert.equal(catchingUp.tone, 'warning');
  assert.match(catchingUp.title, /out of date/i);
  assert.match(catchingUp.description, /recovery/i);

  const fragments = readNotice(headers({ 'X-Read-Source': 'fragments' }));
  assert.match(fragments.title, /out of date/i);
  assert.match(fragments.description, /Node 1/);
  assert.match(readNotice(headers({ 'X-Read-Source': 'odd', 'X-Read-Freshness': 'current' })).description, /Node 1/);
  const unverified = readNotice(headers({ 'X-Read-Source': 'central', 'X-Read-Freshness': 'unverified' }));
  assert.match(unverified.title, /could not confirm/i);
  assert.match(unverified.description, /unresolved conflicts/i);

  assert.equal(readNotice(headers({ 'X-Read-Source': 'fragments', 'X-Read-Missing': '<script>' })).description.includes('<script>'), false);
});

test('order reads expose the answering copy, missing fragments and freshness in headers', async () => {
  const result = { orders: [], order: { id: 3 }, source: 'fragments', missing: ['even'], freshness: 'unverified' };
  const runtime = await startServer({
    config: makeTestConfig({ NODE_ID: 'odd' }),
    poolManager: createTrackingPoolManager(),
    port: 0,
    services: {
      orderService: {
        async listOrders() { return result; },
        async getOrderById() { return { ...result, source: 'odd', missing: undefined, freshness: 'catching-up' }; },
        async createOrder() {}, async updateOrder() {}, async deleteOrder() {},
      },
    },
  });
  try {
    const baseUrl = `http://${runtime.address.address}:${runtime.address.port}`;
    const list = await fetch(`${baseUrl}/api/orders`);
    assert.equal(list.headers.get('x-read-source'), 'fragments');
    assert.equal(list.headers.get('x-read-missing'), 'even');
    assert.equal(list.headers.get('x-read-freshness'), 'unverified');
    const one = await fetch(`${baseUrl}/api/orders/3`);
    assert.equal(one.headers.get('x-read-freshness'), 'catching-up');
    assert.equal(one.headers.get('x-read-missing'), null);
  } finally {
    await runtime.shutdown();
  }
});

test('console order editor builds safe write payloads, validates inputs, and checks write results', async () => {
  const { writeIssue, writePayload, readWriteResult, replicationText, writeOutcomeText } = await import('../public/js/orders.mjs');
  const { explainFailure, RequestFailure } = await import('../public/js/api.mjs');
  const form = (values) => new URLSearchParams(values);

  const full = form({ orderNumber: ' MCO2-UI-1 ', userId: '12', deliveryDate: '2026-12-15', deliveryRiderId: '7' });
  assert.equal(writeIssue('add', full), null);
  assert.deepEqual(writePayload('add', full), {
    orderNumber: 'MCO2-UI-1',
    userId: 12,
    deliveryDate: '2026-12-15',
    deliveryRiderId: 7,
  });
  assert.deepEqual(writeIssue('add', form({ orderNumber: 'X', userId: '1', deliveryDate: '2026-12-15' })), [
    'deliveryRiderId',
    'Delivery rider ID is required.',
  ]);
  assert.equal(writeIssue('add', form({ orderNumber: 'X', userId: '0', deliveryDate: '2026-12-15', deliveryRiderId: '1' }))[0], 'userId');
  assert.equal(writeIssue('add', form({ orderNumber: 'X', userId: '1', deliveryDate: '2026-02-30', deliveryRiderId: '1' }))[0], 'deliveryDate');
  assert.equal(writeIssue('add', form({ orderNumber: 'N'.repeat(51), userId: '1', deliveryDate: '2026-12-15', deliveryRiderId: '1' }))[0], 'orderNumber');

  // Edit sends only the fields that were filled in.
  const partial = form({ id: '20001', orderNumber: '', userId: '', deliveryDate: '', deliveryRiderId: '99' });
  assert.equal(writeIssue('edit', partial), null);
  assert.deepEqual(writePayload('edit', partial), { deliveryRiderId: 99 });
  assert.deepEqual(writeIssue('edit', form({ id: '20001' })), ['orderNumber', 'Change at least one field.']);
  assert.equal(writeIssue('edit', form({ id: 'abc', userId: '1' }))[0], 'id');

  // Delete requires an ID and an explicit confirmation, and sends no body.
  assert.equal(writeIssue('delete', form({ id: '20001' }))[0], 'confirm');
  assert.equal(writeIssue('delete', form({ id: '20001', confirm: 'on' })), null);
  assert.equal(writePayload('delete', form({ id: '20001', confirm: 'on' })), undefined);
  assert.equal(writeIssue('merge', full)[0], 'mode');

  const order = { id: 20001, orderNumber: 'MCO2-UI-1', userId: 12, deliveryDate: '2026-12-15', deliveryRiderId: 7 };
  const meta = { writeNode: 'central', isolationLevel: 'READ COMMITTED', attempts: 1, lockWaitMs: 1.5, txMs: 3 };
  assert.deepEqual(readWriteResult({ order, meta, replication: { status: 'pending' } }).order, order);
  assert.deepEqual(readWriteResult({ deleted: order, meta, replication: { status: 'failed', code: 'ECONNREFUSED' } }).replication, {
    status: 'failed',
    code: 'ECONNREFUSED',
  });
  const diverged = readWriteResult({
    order,
    meta,
    replication: { status: 'failed', code: 'REPLICATION_DIVERGED', divergedColumns: ['deliveryRiderId'] },
  });
  assert.deepEqual(diverged.replication, {
    status: 'failed',
    code: 'REPLICATION_DIVERGED',
    divergedColumns: ['deliveryRiderId'],
  });
  assert.match(replicationText(diverged.replication), /diverged in deliveryRiderId/i);
  assert.match(writeOutcomeText(diverged.meta, diverged.replication), /remains diverged in deliveryRiderId/i);
  for (const bad of [
    { order, meta: { ...meta, writeNode: 'mars' }, replication: { status: 'pending' } },
    { order, meta: { ...meta, attempts: 0 }, replication: { status: 'pending' } },
    { order, meta, replication: { status: 'maybe' } },
    { order: { ...order, deliveryDate: 'soon' }, meta, replication: { status: 'pending' } },
    { meta, replication: { status: 'pending' } },
  ]) {
    assert.throws(() => readWriteResult(bad), { code: 'UNEXPECTED_RESPONSE' });
  }

  const raw = '<b>secret</b>';
  for (const code of ['CONFLICT', 'LOCK_TIMEOUT']) {
    const message = explainFailure(new RequestFailure(code, 409), 'write');
    assert.equal(message.tone, 'warning');
    assert.equal(JSON.stringify(message).includes(raw), false);
  }
  assert.equal(explainFailure(new RequestFailure('SOMETHING_NEW', 409), 'write').tone, 'warning');
  assert.match(explainFailure(new RequestFailure('NOT_IMPLEMENTED', 501), 'write').title, /unavailable/i);
});

test('HTTP server & API contracts: routes, operational reports, validation 400, 404, 413, static CSS, and security headers', async () => {
  const poolManager = createTrackingPoolManager();
  const cfg = makeTestConfig({ NODE_ID: 'odd' });
  const runtime = await startServer({ config: cfg, poolManager, port: 0 });

  try {
    assert.equal(runtime.address.address, '127.0.0.1');
    assert.ok(runtime.address.port > 0);
    const baseUrl = `http://${runtime.address.address}:${runtime.address.port}`;

    // 1. Reports use a separate mock server so existing call-count assertions
    // for the unreachable pool below remain meaningful.
    const reportPool = createTrackingPoolManager();
    reportPool.execute = async () => [[], []];
    const reportRuntime = await startServer({ config: cfg, poolManager: reportPool, port: 0 });
    try {
      const reportBase = `http://${reportRuntime.address.address}:${reportRuntime.address.port}`;
      for (const type of ['', 'summary', 'integrity', 'delivery']) {
        const path = '/api/reports' + (type ? `?type=${type}` : '');
        const res = await fetch(reportBase + path);
        assert.equal(res.status, 200, path);
        assert.equal(res.headers.get('x-powered-by'), null);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('x-frame-options'), 'DENY');
        assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
        assert.ok(res.headers.get('content-security-policy'));
        assert.match(res.headers.get('content-type'), /^text\/plain/);
        const text = await res.text();
        assert.ok(text.includes((type || 'summary').toUpperCase() + ' REPORT'));
        assert.ok(text.includes('Serving application: odd'));
        assert.ok(text.includes('Integrity status: MATCH OBSERVED'));
        assert.equal(text.includes('http-unit-secret'), false);
        assert.equal(text.includes('SELECT '), false);
      }
    } finally {
      await reportRuntime.shutdown();
    }

    // 1b. Location transparency: ?node= query param is ignored by listOrders and page upper bound works
    {
      const parsed = parseListOrdersQuery({ node: 'odd', page: '1000', limit: '25' });
      assert.equal('node' in parsed, false);
      assert.equal(parsed.page, 1000);
      assert.equal(parsed.limit, 25);
    }

    // 1b'. View All Orders: no filters is a valid list query with default paging.
    {
      const parsed = parseListOrdersQuery({});
      assert.deepEqual({ ...parsed }, {
        page: 1, limit: 25, sortBy: 'id', sortDir: 'ASC',
        orderNumber: null, userId: null, deliveryRiderId: null, dateFrom: null, dateTo: null,
      });
    }

    // 1c. Writes validate request bodies before touching any database.
    for (const [method, routePath, body] of [
      ['POST', '/api/orders', '{}'],
      ['POST', '/api/orders', '[]'],
      ['POST', '/api/orders', JSON.stringify({ id: 9, orderNumber: 'X', userId: 1, deliveryDate: '2026-01-01', deliveryRiderId: 1 })],
      ['POST', '/api/orders', JSON.stringify({ orderNumber: 'X', userId: 1, deliveryDate: '2026-02-30', deliveryRiderId: 1 })],
      ['PATCH', '/api/orders/2', '{}'],
      ['PATCH', '/api/orders/2', JSON.stringify({ userId: -4 })],
      ['PATCH', '/api/orders/2', JSON.stringify({ secretKey: 'http-unit-secret' })],
    ]) {
      const res = await fetch(`${baseUrl}${routePath}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      assert.equal(res.status, 400, `${method} ${routePath} ${body} expected 400`);
      const payload = await res.json();
      assert.ok(['BAD_REQUEST', 'VALIDATION_ERROR'].includes(payload.error.code));
      assert.equal(JSON.stringify(payload).includes('http-unit-secret'), false);
    }
    assert.equal(poolManager.getDbCallCount(), 0, 'invalid writes must not reach the database');

    // 1d. Valid writes with every node unreachable -> 503 without leaking secrets.
    //     A delete tries Node 1, then (degraded mode) the order's fragment; both are down.
    {
      const res = await fetch(`${baseUrl}/api/orders/2`, { method: 'DELETE' });
      assert.equal(res.status, 503);
      const payload = await res.json();
      assert.equal(payload.error.code, 'DB_UNAVAILABLE');
      assert.equal(payload.error.details.nodeKey, 'even');
      assert.equal(JSON.stringify(payload).includes('http-unit-secret'), false);
      assert.equal(poolManager.getDbCallCount(), 2);
    }
    //     A create needs Node 1 (ID allocator) and never degrades.
    {
      const res = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderNumber: 'HTTP-DOWN', userId: 1, deliveryDate: '2026-01-01', deliveryRiderId: 1 }),
      });
      assert.equal(res.status, 503);
      const payload = await res.json();
      assert.equal(payload.error.code, 'CENTRAL_UNAVAILABLE');
      assert.equal(payload.error.details.nodeKey, 'central');
      assert.equal(JSON.stringify(payload).includes('http-unit-secret'), false);
      assert.equal(poolManager.getDbCallCount(), 3);
    }

    // 2. Invalid parameters, pagination bounds & repeated/nested query params -> 400 BAD_REQUEST
    for (const badPath of [
      '/api/orders?limit=999',
      '/api/orders?page=0',
      '/api/orders?page=1001',
      '/api/orders?sortBy=nonexistent',
      '/api/orders?dateFrom=2025-02-30',
      '/api/orders?orderNumber=a&orderNumber=b',
      '/api/orders?limit[foo]=1',
      '/api/orders/not-an-id',
      '/api/reports?type=unknown',
      '/api/reports?type=summary&type=integrity',
      '/api/reports?type[nested]=summary',
    ]) {
      const res = await fetch(`${baseUrl}${badPath}`);
      assert.equal(res.status, 400, `${badPath} expected 400`);
      const payload = await res.json();
      assert.equal(payload.error.code, 'BAD_REQUEST');
    }

    // 2b. Query key reflection prevention + allowlisted field message preservation
    {
      const secretRes = await fetch(`${baseUrl}/api/orders?arbitrarySecretKey=1&arbitrarySecretKey=2`);
      assert.equal(secretRes.status, 400);
      const secretPayload = await secretRes.json();
      assert.equal(secretPayload.error.message, SAFE_QUERY_ERROR_MESSAGE);
      assert.equal(JSON.stringify(secretPayload).includes('arbitrarySecretKey'), false);

      const bracketRes = await fetch(`${baseUrl}/api/orders?evil[secretToken]=1`);
      assert.equal(bracketRes.status, 400);
      const bracketPayload = await bracketRes.json();
      assert.equal(bracketPayload.error.message, SAFE_QUERY_ERROR_MESSAGE);
      assert.equal(JSON.stringify(bracketPayload).includes('secretToken'), false);
      assert.equal(JSON.stringify(bracketPayload).includes('evil'), false);

      const reportBracketRes = await fetch(`${baseUrl}/api/reports?unknown[x]=1`);
      assert.equal(reportBracketRes.status, 400);
      const reportBracketPayload = await reportBracketRes.json();
      assert.equal(reportBracketPayload.error.message, SAFE_QUERY_ERROR_MESSAGE);
      assert.equal(JSON.stringify(reportBracketPayload).includes('unknown'), false);

      const allowlistedOrdersRes = await fetch(`${baseUrl}/api/orders?orderNumber=a&orderNumber=b`);
      const allowlistedOrdersPayload = await allowlistedOrdersRes.json();
      assert.match(allowlistedOrdersPayload.error.message, /^Invalid "orderNumber":/);

      const allowlistedReportsRes = await fetch(`${baseUrl}/api/reports?type=summary&type=integrity`);
      const allowlistedReportsPayload = await allowlistedReportsRes.json();
      assert.match(allowlistedReportsPayload.error.message, /^Invalid "type":/);

      assert.throws(
        () => assertScalarQueryParams({ forgedSecretKey: ['a', 'b'] }),
        (err) =>
          err.message === SAFE_QUERY_ERROR_MESSAGE && !err.message.includes('forgedSecretKey')
      );
      assert.throws(
        () => readOptionalScalar({ secretField: ['a', 'b'] }, 'secretField'),
        (err) =>
          err.message === SAFE_QUERY_ERROR_MESSAGE && !err.message.includes('secretField')
      );
    }

    // 3. Unknown endpoint -> 404 NOT_FOUND without reflecting arbitrary URL or query strings
    {
      const res = await fetch(`${baseUrl}/does-not-exist/sensitive-probe?token=secret-xyz`);
      assert.equal(res.status, 404);
      const payload = await res.json();
      assert.equal(payload.error.code, 'NOT_FOUND');
      const rawText = JSON.stringify(payload);
      assert.equal(rawText.includes('sensitive-probe'), false);
      assert.equal(rawText.includes('secret-xyz'), false);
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

    // Only the valid DELETE (central + fragment) and POST (central) above may have reached the database.
    assert.equal(poolManager.getDbCallCount(), 3);

    const res = await fetch(baseUrl + '/health');
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.ok(res.headers.get('content-security-policy'));
    const health = await res.json();
    assert.deepEqual(health.application, { status: 'reachable', nodeId: 'odd' });
    assert.equal(health.status, 'unavailable');
    assert.deepEqual(health.nodes.map(({id, status, reason}) => [id, status, reason]), [
      ['central', 'unavailable', 'CONNECTION_FAILED'],
      ['odd', 'unavailable', 'CONNECTION_FAILED'],
      ['even', 'unavailable', 'CONNECTION_FAILED'],
    ]);
    assert.equal(JSON.stringify(health).includes('http-unit-secret'), false);
    assert.equal(poolManager.getDbCallCount(), 6);
  } finally {
    await runtime.shutdown();
  }
});

test('order reads: routed to a reachable copy, 503 DB_UNAVAILABLE when every copy is down', async () => {
  const poolManager = createTrackingPoolManager();
  const runtime = await startServer({ config: makeTestConfig({ NODE_ID: 'odd' }), poolManager, port: 0 });
  try {
    const baseUrl = `http://${runtime.address.address}:${runtime.address.port}`;
    // A ?node= selector is not part of the contract and is ignored.
    for (const [routePath, attempts] of [
      ['/api/orders', 3],
      ['/api/orders?node=odd&page=1000', 3],
      ['/api/orders/1', 2],
    ]) {
      const before = poolManager.getDbCallCount();
      const res = await fetch(`${baseUrl}${routePath}`);
      assert.equal(res.status, 503, `GET ${routePath} expected 503`);
      const payload = await res.json();
      assert.equal(payload.error.code, 'DB_UNAVAILABLE');
      assert.equal(JSON.stringify(payload).includes('http-unit-secret'), false);
      // One attempt per copy: central, then the fragment(s).
      assert.equal(poolManager.getDbCallCount() - before, attempts);
    }
  } finally {
    await runtime.shutdown();
  }
});

test('order write HTTP contracts: 201/200 success, 404, 409 conflict and lock timeout shapes', async () => {
  const { conflict, notFound } = require('../src/http/errors');
  const calls = [];
  const order = { id: 20001, orderNumber: 'MCO2-TEST-1', userId: 1, deliveryDate: '2026-12-15', deliveryRiderId: 2 };
  const meta = { writeNode: 'central', isolationLevel: 'READ COMMITTED', attempts: 1, lockWaitMs: 1, txMs: 2 };
  const transactionCoordinator = {
    async createOrder(fields) {
      calls.push(['create', fields]);
      if (fields.orderNumber === 'DUP') {
        throw conflict('An order with this orderNumber already exists');
      }
      return { order, meta, replication: { status: 'pending' } };
    },
    async updateOrder(id, patch) {
      calls.push(['update', id, patch]);
      if (id === 404) throw notFound('Order was not found');
      if (id === 409) {
        throw conflict('The order is locked by a concurrent transaction; try again', null, 'LOCK_TIMEOUT');
      }
      return { order: { ...order, ...patch }, before: order, meta, replication: { status: 'pending' } };
    },
    async deleteOrder(id) {
      calls.push(['delete', id]);
      if (id === 404) throw notFound('Order was not found');
      return { deleted: order, meta, replication: { status: 'pending' } };
    },
  };
  const app = createApp({
    config: makeTestConfig(),
    poolManager: createTrackingPoolManager(),
    services: { transactionCoordinator },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/orders`;
  const send = async (method, path, body) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  try {
    const created = await send('POST', '', {
      orderNumber: '  MCO2-TEST-1 ',
      userId: '1',
      deliveryDate: '2026-12-15',
      deliveryRiderId: 2,
    });
    assert.equal(created.status, 201);
    assert.deepEqual(created.body.order, order);
    assert.deepEqual(created.body.replication, { status: 'pending' });
    assert.deepEqual(calls.at(-1), [
      'create',
      { orderNumber: 'MCO2-TEST-1', userId: 1, deliveryDate: '2026-12-15', deliveryRiderId: 2 },
    ]);

    const dup = await send('POST', '', {
      orderNumber: 'DUP',
      userId: 1,
      deliveryDate: '2026-12-15',
      deliveryRiderId: 2,
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.code, 'CONFLICT');

    const updated = await send('PATCH', '/20001', { deliveryRiderId: 9 });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.order.deliveryRiderId, 9);
    assert.deepEqual(calls.at(-1), ['update', 20001, { deliveryRiderId: 9 }]);

    const missing = await send('PATCH', '/404', { userId: 3 });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'NOT_FOUND');

    const locked = await send('PATCH', '/409', { userId: 3 });
    assert.equal(locked.status, 409);
    assert.equal(locked.body.error.code, 'LOCK_TIMEOUT');

    const deleted = await send('DELETE', '/20001');
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body.deleted, order);

    const deletedMissing = await send('DELETE', '/404');
    assert.equal(deletedMissing.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('health HTTP responds with a complete no-store observation for healthy and degraded pools', async () => {
  const poolManager = createTrackingPoolManager();
  const calls = [];
  let failOdd = false;
  let unexpected = false;
  poolManager.acquireConnection = async (id) => {
    calls.push(id);
    if (unexpected && id === 'odd') throw new TypeError('private implementation detail');
    if (failOdd && id === 'odd') throw Object.assign(new Error('private driver details'), { code: 'ER_ACCESS_DENIED_ERROR' });
    return { query: async () => [[{ ok: 1 }]], release() {} };
  };
  const runtime = await startServer({ config: makeTestConfig(), poolManager, port: 0 });
  try {
    assert.deepEqual(calls, []);
    const url = 'http://127.0.0.1:' + runtime.address.port + '/health';
    for (const [expected, status] of [[200, 'healthy'], [503, 'degraded']]) {
      const res = await fetch(url);
      const body = await res.json();
      assert.equal(res.status, expected);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(body.status, status);
      assert.deepEqual(body.nodes.map((node) => node.id), ['central', 'odd', 'even']);
      assert.equal(body.nodes[1].status, failOdd ? 'unavailable' : 'reachable');
      assert.equal(body.nodes[0].status, 'reachable');
      assert.equal(body.nodes[2].status, 'reachable');
      assert.ok(Number.isFinite(Date.parse(body.checkedAt)));
      assert.ok(!JSON.stringify(body).includes('private driver details'));
      failOdd = true;
    }
    unexpected = true;
    const failed = await fetch(url);
    assert.equal(failed.status, 500);
    assert.equal(failed.headers.get('cache-control'), 'no-store');
    const failure = await failed.json();
    assert.equal(failure.error.code, 'INTERNAL_SERVER_ERROR');
    assert.ok(!JSON.stringify(failure).includes('private implementation detail'));
  } finally {
    await runtime.shutdown();
  }
});

test('frontend accepts structured health 503 without changing other request contracts', async () => {
  const { readResponse } = await import('../public/js/api.mjs');
  const body = {
    status: 'degraded', application: { status: 'reachable', nodeId: 'central' },
    checkedAt: '2026-11-27T00:00:00.000Z', durationMs: 13,
    nodes: [
      { id: 'central', status: 'reachable', durationMs: 8 },
      { id: 'odd', status: 'timeout', durationMs: 12 },
      { id: 'even', status: 'unverified', durationMs: 0 },
    ],
  };
  const response = (value, status = 503) => Response.json(value, { status });
  assert.deepEqual(await readResponse(response(body), 'health'), body);
  const healthy = { ...body, status: 'healthy', nodes: body.nodes.map(node => ({ ...node, status: 'reachable' })) };
  assert.deepEqual(await readResponse(response(healthy, 200), 'health'), healthy);
  for (const bad of [
    response(body, 200), response(healthy), response({ ...body, status: 'healthy' }),
    response({ ...body, checkedAt: 'yesterday' }), response({ ...body, durationMs: -1 }),
    response({ ...body, application: { status: 'reachable', nodeId: 'private' } }),
    response({ ...body, nodes: [body.nodes[0], body.nodes[0], body.nodes[2]] }),
    response({ ...body, nodes: [{ ...body.nodes[0], status: 'ready' }, ...body.nodes.slice(1)] }),
    new Response('{', { status: 503, headers: { 'Content-Type': 'application/json' } }),
  ]) {
    await assert.rejects(readResponse(bad, 'health'), { code: 'UNEXPECTED_RESPONSE' });
  }
  await assert.rejects(readResponse(response(body), 'json'), { code: 'UNEXPECTED_RESPONSE' });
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
      expectedStatus: 409,
      expectedCode: 'CONFLICT',
    },
    {
      // Transaction outcome priority over connection + timeout flags, preserving outerOutcome
      err: new DatabaseError('Commit lost on timeout', {
        nodeKey: 'even',
        code: 'PROTOCOL_SEQUENCE_TIMEOUT',
        isConnectionError: true,
        isTimeout: true,
        outcome: 'UNCERTAIN_COMMIT',
        outerOutcome: 'ROLLBACK_FAILED',
        rollbackConfirmed: false,
        outerRollbackConfirmed: false,
      }),
      expectedStatus: 500,
      expectedCode: 'UNCERTAIN_COMMIT',
      expectedDetails: {
        nodeKey: 'even',
        code: 'PROTOCOL_SEQUENCE_TIMEOUT',
        outcome: 'UNCERTAIN_COMMIT',
        outerOutcome: 'ROLLBACK_FAILED',
        rollbackConfirmed: false,
        outerRollbackConfirmed: false,
        isConnectionError: true,
        isTransient: false,
        isTimeout: true,
      },
    },
    {
      // ROLLBACK_FAILED takes priority over timeout and connectivity error flags
      err: new DatabaseError('Rollback failed after timeout', {
        nodeKey: 'odd',
        code: 'ETIMEDOUT',
        isConnectionError: true,
        isTimeout: true,
        outcome: 'ROLLBACK_FAILED',
        outerOutcome: 'UNCERTAIN_COMMIT',
        rollbackConfirmed: false,
      }),
      expectedStatus: 500,
      expectedCode: 'ROLLBACK_FAILED',
      expectedDetails: {
        nodeKey: 'odd',
        code: 'ETIMEDOUT',
        outcome: 'ROLLBACK_FAILED',
        outerOutcome: 'UNCERTAIN_COMMIT',
        rollbackConfirmed: false,
        isConnectionError: true,
        isTransient: false,
        isTimeout: true,
      },
    },
    {
      // Confirmed ROLLED_BACK takes priority over connectivity error flags (uses 503 for connectivity)
      err: new DatabaseError('Rolled back after transient drop', {
        nodeKey: 'central',
        code: 'ECONNRESET',
        isConnectionError: true,
        isTimeout: false,
        outcome: 'ROLLED_BACK',
        rollbackConfirmed: true,
      }),
      expectedStatus: 503,
      expectedCode: 'TRANSACTION_ROLLED_BACK',
      expectedDetails: {
        nodeKey: 'central',
        code: 'ECONNRESET',
        outcome: 'ROLLED_BACK',
        rollbackConfirmed: true,
        isConnectionError: true,
        isTransient: false,
        isTimeout: false,
      },
    },
    {
      // FAILED_BEFORE_BEGIN takes priority over timeout/connection flags
      err: new DatabaseError('Begin failed', {
        nodeKey: 'odd',
        code: 'ETIMEDOUT',
        isConnectionError: true,
        isTimeout: true,
        outcome: 'FAILED_BEFORE_BEGIN',
        rollbackConfirmed: false,
      }),
      expectedStatus: 503,
      expectedCode: 'FAILED_BEFORE_BEGIN',
      expectedDetails: {
        nodeKey: 'odd',
        code: 'ETIMEDOUT',
        outcome: 'FAILED_BEFORE_BEGIN',
        rollbackConfirmed: false,
        isConnectionError: true,
        isTransient: false,
        isTimeout: true,
      },
    },
    {
      // Forged trusted flag on public HttpError constructor must NOT bypass sanitization
      err: new HttpError(400, 'BAD_REQUEST', 'Secret SQL password=leaked', { nodeId: 'odd' }, true),
      expectedStatus: 400,
      expectedCode: 'BAD_REQUEST',
      expectedMessage: 'Invalid request',
      expectedDetails: {
        nodeId: 'odd',
      },
    },
    {
      // TopologyError message must not be forwarded verbatim to HTTP clients
      err: new TopologyError('Secret host 10.20.200.247 internal topology detail'),
      expectedStatus: 400,
      expectedCode: 'VALIDATION_ERROR',
      expectedMessage: 'Invalid topology or order identifier parameter',
    },
    {
      // ConfigValidationError message must not expose env var names or CA file paths
      err: new ConfigValidationError('Missing DB_CENTRAL_PASSWORD at C:\\secret\\ca.pem'),
      expectedStatus: 400,
      expectedCode: 'VALIDATION_ERROR',
      expectedMessage: 'Invalid application configuration parameter',
    },
    {
      // Trusted factory rejects internal Error objects / multiline stack text while preserving public strings
      err: badRequest(new Error('leaked exception password=secret')),
      expectedStatus: 400,
      expectedCode: 'BAD_REQUEST',
      expectedMessage: 'Invalid request',
    },
    {
      err: badRequest('Invalid "limit"\nSQL leaked'),
      expectedStatus: 400,
      expectedCode: 'BAD_REQUEST',
      expectedMessage: 'Invalid request',
    },
    {
      // Untrusted HttpError: strips sensitive message, unallowlisted code, and non-allowlisted details
      err: new HttpError(400, 'SPOOFED_INTERNAL_CODE', 'Sensitive DB host 10.20.200.247 secret-xyz', {
        nodeId: 'odd',
        endpoint: '/evil/leak',
        module: 'hacked',
        secretToken: 'leaked-token-123',
        stackTrace: 'secret stack',
        limit: 25,
      }),
      expectedStatus: 400,
      expectedCode: 'INTERNAL_SERVER_ERROR',
      expectedMessage: 'Invalid request',
      expectedDetails: {
        nodeId: 'odd',
      },
    },
    {
      // Adversarial DatabaseError: strips spoofed nodeKey/code/outcomes and arbitrary fields
      err: new DatabaseError('Internal SQL password=leaked', {
        nodeKey: '10.20.200.247',
        code: 'SELECT * FROM Orders',
        outcome: 'SPOOFED_OUTCOME',
        outerOutcome: 'LEAKED_OUTER',
        rollbackConfirmed: 'not-a-boolean',
        isConnectionError: true,
        sqlQuery: 'SELECT * FROM Orders',
      }),
      expectedStatus: 503,
      expectedCode: 'DB_UNAVAILABLE',
      expectedDetails: {
        isConnectionError: true,
        isTransient: false,
        isTimeout: false,
      },
    },
    {
      err: new DatabaseError('[central] Timed out waiting 5000 ms for a free database connection', {
        nodeKey: 'central',
        code: 'POOL_ACQUIRE_TIMEOUT',
        isTimeout: true,
        isTransient: true,
      }),
      expectedStatus: 503,
      expectedCode: 'DB_UNAVAILABLE',
      expectedMessage: 'The database is busy; try again',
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
    if (item.expectedMessage) {
      assert.equal(mapped.message, item.expectedMessage);
    }
    if ('expectedDetails' in item) {
      assert.deepEqual(mapped.details, item.expectedDetails);
    }
    const json = JSON.stringify(mapped.toResponseBody());
    assert.equal(json.includes('http-unit-secret'), false);
    assert.equal(json.includes('SELECT * FROM'), false);
    assert.equal(json.includes('10.20.200.247'), false);
    assert.equal(json.includes('leaked-token-123'), false);
    assert.equal(json.includes('SPOOFED_'), false);
    assert.equal(json.includes('Error:'), false);
  }

  // Verify error middleware delegates to Express default handler when headers are already sent
  const customApp = require('express')();
  let nextSpyCalledWith = null;
  const baseApp = createApp({ config: cfg, poolManager });
  const errorMiddleware = baseApp.router
    ? baseApp.router.stack.at(-1).handle
    : baseApp._router.stack.at(-1).handle;

  customApp.get('/stream-fail', (req, res, next) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('partial-chunk');
    next(new Error('Post-header failure secret-xyz'));
  });
  customApp.use((err, req, res, next) => {
    errorMiddleware(err, req, res, (delegatedErr) => {
      nextSpyCalledWith = delegatedErr;
      next(delegatedErr);
    });
  });

  const customServer = http.createServer(customApp);
  await new Promise((resolve) => customServer.listen(0, '127.0.0.1', resolve));
  try {
    const addr = customServer.address();
    const received = await new Promise((resolve) => {
      const req = http.get(`http://${addr.address}:${addr.port}/stream-fail`, (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk.toString();
        });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data }));
        res.on('close', () => resolve({ status: res.statusCode, headers: res.headers, data }));
        res.on('error', () => resolve({ status: res.statusCode, headers: res.headers, data }));
      });
      req.on('error', () => resolve({ status: null, headers: {}, data: '' }));
    });
    assert.ok(nextSpyCalledWith instanceof Error);
    assert.equal(received.headers['content-type'], 'text/plain');
    assert.equal(received.data.includes('secret-xyz'), false);
    assert.equal(received.data.includes('INTERNAL_SERVER_ERROR'), false);
  } finally {
    await new Promise((resolve) => customServer.close(resolve));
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
    // 1. Port conflict preserves caller ownership when poolManager is injected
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
    assert.equal(pmConflict.getCloseCalls(), 0);

    // 1b. Startup failure cleans up internally owned pools when no poolManager is injected
    await closeAllPools();
    const ownedPoolManager = initPools(makeTestConfig());
    assert.equal(ownedPoolManager.isClosed(), false);
    await assert.rejects(
      () =>
        startServer({
          config: makeTestConfig({ APP_PORT: String(runtimeA.address.port) }),
        }),
      (err) => err.code === 'EADDRINUSE'
    );
    assert.equal(ownedPoolManager.isClosed(), true);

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

test('HTTP server signal handler lifecycle: captures pre-readiness signals and enforces exit code', async () => {
  // 1. Pre-readiness signal deferred until runtime is set, then shuts down and exits 0
  {
    const proc = new EventEmitter();
    let runtime = null;
    const exitCodes = [];
    const logs = [];
    const handlers = installSignalHandlers({
      getRuntime: () => runtime,
      proc,
      logger: { log: (m) => logs.push(m), error: (m) => logs.push(m) },
      exit: (code) => exitCodes.push(code),
    });

    proc.emit('SIGINT');
    assert.equal(handlers.hasPendingSignal(), 'SIGINT');
    assert.deepEqual(exitCodes, []);

    let shutdownCalled = 0;
    runtime = {
      async shutdown() {
        shutdownCalled += 1;
      },
    };
    handlers.onSignal(handlers.hasPendingSignal());
    await new Promise((r) => setImmediate(r));
    assert.equal(shutdownCalled, 1);
    assert.deepEqual(exitCodes, [0]);
  }

  // 2. Shutdown deadline exceeded triggers non-zero exit(1) without leaking internals
  {
    const proc = new EventEmitter();
    const exitCodes = [];
    const errors = [];
    const timeoutErr = new Error('Shutdown timed out');
    timeoutErr.code = 'SHUTDOWN_TIMEOUT';

    installSignalHandlers({
      getRuntime: () => ({
        async shutdown() {
          throw timeoutErr;
        },
      }),
      proc,
      logger: { log: () => {}, error: (m) => errors.push(m) },
      exit: (code) => exitCodes.push(code),
    });

    proc.emit('SIGTERM');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(exitCodes, [1]);
    assert.match(errors[0], /Shutdown error: Shutdown timed out/);
  }
});

test('#16 recovery UI and endpoints: HTML replaces placeholder, summarizes replay outcomes, and exposes /api/recovery routes', async () => {
  const { summarizeResults } = await import('../public/js/recovery.mjs');
  assert.equal(summarizeResults([{ targetNode: 'odd', status: 'completed', applied: 2, remaining: 0 }]).tone, 'success');
  assert.equal(summarizeResults([{ targetNode: 'odd', status: 'completed', partiallyApplied: 1, skippedStale: 0, remaining: 0 }]).tone, 'warning');
  assert.equal(summarizeResults([{ targetNode: 'odd', status: 'stopped_on_error', applied: 0, failed: 1, remaining: 2 }]).tone, 'warning');

  let replayArg;
  const runtime = await startServer({
    config: makeTestConfig({ NODE_ID: 'odd' }),
    poolManager: createTrackingPoolManager(),
    port: 0,
    services: {
      recoveryManager: {
        async getStatus() {
          return {
            servedBy: 'odd',
            logs: [
              { logNode: 'central', reachable: true, counts: [{ targetNode: 'odd', status: 'pending', count: 1 }] },
              { logNode: 'odd', reachable: true, counts: [] },
              { logNode: 'even', reachable: true, counts: [] },
            ],
          };
        },
        async replayPendingOperations(opts) {
          replayArg = opts;
          return { startedBy: 'odd', results: [{ targetNode: 'odd', status: 'completed', applied: 1, alreadyApplied: 0, alreadyHandled: 0, partiallyApplied: 0, skippedStale: 0, failed: 0, remaining: 0, unreachableLogs: [] }] };
        },
      },
    },
  });
  try {
    const baseUrl = `http://${runtime.address.address}:${runtime.address.port}`;
    const html = await (await fetch(`${baseUrl}/`)).text();
    assert.equal(html.includes('Crash recovery is not implemented'), false);
    assert.match(html, /id="run-recovery-replay"/);
    assert.match(html, /id="recovery-rows"/);

    const statusPayload = await (await fetch(`${baseUrl}/api/recovery/status`)).json();
    assert.equal(statusPayload.servedBy, 'odd');
    assert.equal(statusPayload.logs[0].counts[0].count, 1);

    const replayPayload = await (await fetch(`${baseUrl}/api/recovery/replay?target=odd`, { method: 'POST' })).json();
    assert.deepEqual(replayArg, { targetNode: 'odd' });
    assert.equal(replayPayload.results[0].applied, 1);
  } finally {
    await runtime.shutdown();
  }
});
