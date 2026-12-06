#!/usr/bin/env node
'use strict';

/**
 * Case 3 through the deployed apps: two app instances receive conflicting writes
 * to the same order at the same moment, over plain HTTP, with no harness coordinator.
 *
 *   APP_URL_CENTRAL=... APP_URL_ODD=... APP_URL_EVEN=... \
 *     npm run test:concurrency:http -- --target cloud --allow-remote --rounds 1
 *
 * URLs default to the local apps (http://127.0.0.1:3001-3003) and are never printed
 * or saved. Each app writes at its own TX_ISOLATION_LEVEL. For every fragment
 * (odd, even), app pair (central + home fragment app, home + other fragment app)
 * and op pair (update/update, update/delete, delete/update) it creates a fixture
 * through the central app, fires both requests together, and records which node
 * wrote, the serial order the global lock produced, commits/rejections, replication,
 * and the full row all three apps then read. Fixtures are kept: check them with
 * `npm run test:concurrency:verify -- --report <this report> --cleanup`.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { parseArgs } = require('node:util');
const { isLoopbackHost } = require('../../src/config');
const { FIXTURE_PREFIX } = require('./fixtures');
const { OUTPUT_DIR, REPLICATION_SEMANTICS, formatOrderRow, markdownTable } = require('./report');
const { orderRow, sameOrderRow } = require('./cases');

const NODES = Object.freeze(['central', 'odd', 'even']);
const LOCAL_URLS = Object.freeze({
  central: 'http://127.0.0.1:3001',
  odd: 'http://127.0.0.1:3002',
  even: 'http://127.0.0.1:3003',
});
const PAIRS = Object.freeze([
  { id: 'H1', label: 'central app + home fragment app', apps: ['central', 'fragment'] },
  { id: 'H2', label: 'home fragment app + other fragment app', apps: ['fragment', 'other'] },
]);
const OP_PAIRS = Object.freeze([
  ['update', 'update'],
  ['update', 'delete'],
  ['delete', 'update'],
]);

function parseHttpOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      target: { type: 'string', default: 'local' },
      'allow-remote': { type: 'boolean', default: false },
      rounds: { type: 'string', default: '1' },
      'timeout-ms': { type: 'string', default: '15000' },
      'app-commit': { type: 'string', default: '' },
      'output-name': { type: 'string', default: '' },
    },
    strict: true,
  });
  if (!['local', 'cloud'].includes(values.target)) throw new Error('--target must be local or cloud');
  const rounds = Number(values.rounds);
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) throw new Error('--rounds must be 1..10');
  const timeoutMs = Number(values['timeout-ms']);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) throw new Error('--timeout-ms must be 1000..60000');
  if (values['app-commit'] && !/^[0-9a-f]{7,40}$/.test(values['app-commit'])) throw new Error('--app-commit must be a git hash');
  if (values['output-name'] && !/^[a-z0-9_]{1,60}$/.test(values['output-name'])) {
    throw new Error('--output-name must be 1..60 of a-z, 0-9 and _');
  }
  return {
    target: values.target,
    allowRemote: values['allow-remote'],
    rounds,
    timeoutMs,
    appCommit: values['app-commit'] || null,
    outputName: values['output-name'] || null,
  };
}

function resolveAppUrls(env, options) {
  const urls = {};
  for (const node of NODES) {
    const raw = env[`APP_URL_${node.toUpperCase()}`] || (options.target === 'local' ? LOCAL_URLS[node] : null);
    if (!raw) throw new Error(`Set APP_URL_${node.toUpperCase()} for --target cloud`);
    const url = new URL(raw);
    const loopback = isLoopbackHost(url.hostname.replace(/^\[|\]$/g, ''));
    if (options.target === 'local' && !loopback) {
      throw new Error(`--target local expects loopback app URLs (APP_URL_${node.toUpperCase()})`);
    }
    if (options.target === 'cloud' && !options.allowRemote) {
      throw new Error('--target cloud requires --allow-remote');
    }
    urls[node] = url.origin;
  }
  return urls;
}

function appFor(role, fragmentNode) {
  if (role === 'central') return 'central';
  if (role === 'fragment') return fragmentNode;
  return fragmentNode === 'odd' ? 'even' : 'odd';
}

async function request(baseUrl, method, pathname, body, timeoutMs) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, body: json, headers: response.headers };
}

/** Sends one write and records it from the client's side; never throws. */
async function timedWrite(urls, app, op, orderId, value, timeoutMs, origin) {
  const startedMs = performance.now() - origin;
  const startedAt = new Date().toISOString();
  let res;
  try {
    res =
      op === 'delete'
        ? await request(urls[app], 'DELETE', `/api/orders/${orderId}`, null, timeoutMs)
        : await request(urls[app], 'PATCH', `/api/orders/${orderId}`, { deliveryRiderId: value }, timeoutMs);
  } catch (err) {
    res = { status: 0, body: { error: { code: err.name === 'TimeoutError' ? 'CLIENT_TIMEOUT' : 'NETWORK_ERROR', message: err.message } } };
  }
  const ok = res.status === 200;
  const body = res.body || {};
  const seen = ok ? body.before || body.deleted : null;
  return {
    app,
    op,
    value: op === 'delete' ? null : value,
    httpStatus: res.status,
    outcome: ok ? 'committed' : res.status === 404 ? 'rejected' : 'failed',
    code: ok ? null : (body.error && body.error.code) || `HTTP_${res.status}`,
    error: ok ? null : (body.error && body.error.message) || null,
    writeNode: ok && body.meta ? body.meta.writeNode : null,
    isolationLevel: ok && body.meta ? body.meta.isolationLevel : null,
    lockWaitMs: ok && body.meta ? body.meta.lockWaitMs : null,
    txMs: ok && body.meta ? body.meta.txMs : null,
    coordination: ok && body.meta && body.meta.coordination ? body.meta.coordination.mode || null : null,
    replication: ok && body.replication ? body.replication.status : null,
    replicatedTo: ok && body.replication ? body.replication.targetNode || null : null,
    sawBefore: seen ? Number(seen.deliveryRiderId) : null,
    startedMs: Math.round(startedMs * 100) / 100,
    endedMs: Math.round((performance.now() - origin) * 100) / 100,
    startedAt,
    endedAt: new Date().toISOString(),
  };
}

/**
 * Works out the serial order the writes took from what each one saw, and the
 * result a serial execution in that order must leave behind.
 */
function judgeHttpTrial(ops, initial, writers, initialRow = null) {
  const [a, b] = writers;
  const committed = writers.filter((w) => w.outcome === 'committed');
  const failed = writers.filter((w) => w.outcome === 'failed');
  const sawOther = (w, other) => w.outcome === 'committed' && other.outcome === 'committed' && other.op === 'update' && w.sawBefore === other.value;
  let order = null;
  if (failed.length === 0) {
    if (committed.length === 2) {
      if (sawOther(b, a) && a.sawBefore === initial) order = [0, 1];
      else if (sawOther(a, b) && b.sawBefore === initial) order = [1, 0];
    } else if (committed.length === 1) {
      const winner = writers.indexOf(committed[0]);
      const loser = writers[1 - winner];
      if (committed[0].op === 'delete' && loser.op === 'update' && loser.code === 'NOT_FOUND' && committed[0].sawBefore === initial) {
        order = [winner, 1 - winner];
      }
    }
  }
  const serialized = order !== null;
  const hasDelete = ops.includes('delete');
  const expected = hasDelete
    ? { exists: false, deliveryRiderId: null, text: 'the row is gone from every copy, whichever write the lock admitted first' }
    : {
        exists: true,
        deliveryRiderId: serialized ? writers[order[1]].value : null,
        row: serialized && initialRow ? { ...initialRow, deliveryRiderId: writers[order[1]].value } : null,
        text: 'both commit; every copy holds the original row with the deliveryRiderId of the write the lock admitted second',
      };
  const kind =
    committed.length === 2
      ? 'both-committed'
      : committed.length === 1 && writers.some((w) => w.outcome === 'rejected')
        ? 'expected-rejection'
        : 'failed';
  const crossNodeCommit = kind === 'both-committed' && committed[0].writeNode !== committed[1].writeNode;
  return { order, serialized, expected, kind, crossNodeCommit };
}

async function readThroughApps(urls, orderId, timeoutMs) {
  const reads = {};
  for (const node of NODES) {
    try {
      const res = await request(urls[node], 'GET', `/api/orders/${orderId}`, null, timeoutMs);
      reads[node] = {
        status: res.status,
        value: res.status === 200 && res.body ? Number(res.body.deliveryRiderId) : null,
        row: res.status === 200 ? orderRow(res.body) : null,
        source: res.headers ? res.headers.get('x-read-source') : null,
      };
    } catch (err) {
      reads[node] = { status: 0, value: null, source: null, error: err.message };
    }
  }
  return reads;
}

async function createFixtureViaApp(urls, runTag, sequence, timeoutMs) {
  const res = await request(
    urls.central,
    'POST',
    '/api/orders',
    {
      orderNumber: `${FIXTURE_PREFIX}${runTag}-h${sequence}`.slice(0, 50),
      userId: 1,
      deliveryDate: '2026-12-01',
      deliveryRiderId: 100,
    },
    timeoutMs
  );
  if (res.status !== 201 || !res.body || !res.body.order) {
    throw new Error(`Fixture create through the central app failed (HTTP ${res.status} ${res.body && res.body.error ? res.body.error.code : ''})`);
  }
  if (!res.body.replication || res.body.replication.status !== 'applied') {
    throw new Error(`Fixture ${res.body.order.id} was not replicated (${res.body.replication && res.body.replication.status})`);
  }
  return res.body.order;
}

async function runHttpTrial(ctx, parity, pair, ops, round) {
  let order = ctx.spares[parity].shift();
  while (!order) {
    const created = await createFixtureViaApp(ctx.urls, ctx.runTag, (ctx.sequence += 1), ctx.timeoutMs);
    const createdParity = created.id % 2 === 1 ? 'odd' : 'even';
    if (createdParity === parity) order = created;
    else ctx.spares[createdParity].push(created);
  }
  const fragmentNode = parity;
  const apps = pair.apps.map((role) => appFor(role, fragmentNode));
  const initial = Number(order.deliveryRiderId);
  const initialRow = orderRow(order);
  const values = [initial + 1000, initial + 2000];
  const origin = performance.now();
  const startedAt = new Date().toISOString();
  const writers = await Promise.all(
    ops.map((op, i) => timedWrite(ctx.urls, apps[i], op, order.id, values[i], ctx.timeoutMs, origin))
  );
  const { order: serialOrder, serialized, expected, kind, crossNodeCommit } = judgeHttpTrial(ops, initial, writers, initialRow);
  const appReads = await readThroughApps(ctx.urls, order.id, ctx.timeoutMs);
  const readsAsExpected = NODES.every((node) =>
    expected.exists
      ? appReads[node].status === 200 && expected.row !== null && sameOrderRow(appReads[node].row, expected.row)
      : appReads[node].status === 404
  );
  const replicationApplied = writers.every((w) => w.outcome !== 'committed' || w.replication === 'applied');
  const overlapped = writers[0].startedMs < writers[1].endedMs && writers[1].startedMs < writers[0].endedMs;
  const testId = `C3H-${pair.id}-${ops.map((o) => o[0].toUpperCase()).join('')}-${parity}-R${round}`;
  return {
    case: 3,
    mode: 'http',
    testId,
    placement: pair.id,
    placementLabel: pair.label,
    fragment: fragmentNode,
    trial: round,
    orderId: order.id,
    ops,
    startedAt,
    initial: { deliveryRiderId: initial, row: initialRow },
    writers,
    crossNode: apps[0] !== apps[1],
    kind,
    crossNodeCommit,
    overlapped,
    serialOrder: serialOrder ? serialOrder.map((i) => `W${i + 1}`) : null,
    serialized,
    expected,
    appReads,
    readsAsExpected,
    replicationApplied,
    fiveFieldsChecked: true,
    pass: serialized && kind !== 'failed' && readsAsExpected && replicationApplied && overlapped,
  };
}

function describeHttpWriter(w) {
  const head = `${w.op}${w.value === null ? '' : ` ${w.value}`} via ${w.app} app`;
  if (w.outcome !== 'committed') return `${head}: ${w.outcome} (${w.code})`;
  return `${head}: committed on ${w.writeNode} at ${w.isolationLevel}, saw ${w.sawBefore}, lock wait ${w.lockWaitMs} ms, ⇒ ${w.replicatedTo || w.replication}`;
}

function writeHttpReport({ target, environment, health, runs, outputName = null }) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const base = path.join(OUTPUT_DIR, outputName || `case3_${target}_http`);
  fs.writeFileSync(`${base}.json`, JSON.stringify({ case: 3, mode: 'http', target, environment, health, runs }, null, 2) + '\n');
  const passed = runs.filter((r) => r.pass).length;
  const cell = (read) => (read.status === 200 ? read.value : read.status === 404 ? 'absent' : `HTTP ${read.status}`);
  const kindLabel = { 'both-committed': 'both committed', 'expected-rejection': 'expected rejection', failed: 'failed' };
  const crossCommits = runs.filter((r) => r.pass && r.crossNodeCommit).length;
  const rejections = runs.filter((r) => r.pass && r.kind === 'expected-rejection').length;
  fs.writeFileSync(
    `${base}.md`,
    [
      `# Case 3 through the deployed apps (${target})`,
      '',
      `Generated ${environment.generatedAt} from harness commit \`${environment.harnessCommit || 'unknown'}\` against ` +
        `deployed app commit \`${environment.deployedAppCommit || 'not recorded'}\`; runTag \`${environment.runTag}\`. Apps answered /health as ` +
        `${health.map((h) => `${h.node} → nodeId ${h.nodeId} (${h.status})`).join(', ')}.`,
      'Both writes of a trial leave the client together, to two different app processes; each app runs the real ' +
        `write path (global lock on Node 1, local transaction at its own TX_ISOLATION_LEVEL, then ${REPLICATION_SEMANTICS}). ` +
        'The serial order is derived from what each write saw. "Reads" are GET /api/orders/:id through each app afterwards, ' +
        'compared on all five fields (id, orderNumber, userId, deliveryDate, deliveryRiderId).',
      `${passed}/${runs.length} trials passed: ${crossCommits} with both writes committed on different nodes, ` +
        `${rejections} where the update was correctly rejected after the delete (expected rejection).`,
      '',
      markdownTable(
        ['Trial', 'Order', 'Initial', 'W1', 'W2', 'Outcome', 'Serial order', 'Expected', 'Reads central / odd / even', 'Pass'],
        runs.map((r) =>
          r.error
            ? [r.testId, '—', '—', '—', '—', '—', '—', '—', `${r.error.code}: ${r.error.message}`, 'Fail']
            : [
                r.testId,
                r.orderId,
                r.initial.row ? formatOrderRow(r.initial.row) : r.initial.deliveryRiderId,
                describeHttpWriter(r.writers[0]),
                describeHttpWriter(r.writers[1]),
                `${kindLabel[r.kind] || '—'}${r.crossNodeCommit ? ' on different nodes' : ''}`,
                r.serialOrder ? r.serialOrder.join(' → ') : 'not serializable',
                r.expected.exists ? (r.expected.row ? formatOrderRow(r.expected.row) : r.expected.deliveryRiderId ?? 'unknown') : 'absent',
                NODES.map((n) => cell(r.appReads[n])).join(' / '),
                r.pass ? 'Pass' : 'Fail',
              ]
        )
      ),
      '',
    ].join('\n')
  );
  return { markdownPath: `${base}.md`, passed };
}

function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

async function runHttpWrites(options) {
  const urls = resolveAppUrls(process.env, options);
  const health = [];
  for (const node of NODES) {
    const res = await request(urls[node], 'GET', '/health', null, options.timeoutMs);
    const nodeId = res.body && res.body.application ? res.body.application.nodeId : null;
    health.push({ node, nodeId, status: res.body ? res.body.status : `HTTP ${res.status}` });
    if (nodeId !== node) throw new Error(`APP_URL_${node.toUpperCase()} answered as nodeId ${nodeId}`);
  }

  const ctx = {
    urls,
    timeoutMs: options.timeoutMs,
    runTag: `${Date.now().toString(36)}-${process.pid.toString(36)}`,
    sequence: 0,
    spares: { odd: [], even: [] },
  };
  const harnessCommitFull = gitHead();
  const environment = {
    generatedAt: new Date().toISOString(),
    harnessCommit: harnessCommitFull ? harnessCommitFull.slice(0, 7) : null,
    harnessCommitFull,
    deployedAppCommit: options.appCommit,
    replication: REPLICATION_SEMANTICS,
    runTag: ctx.runTag,
    keepFixtures: true,
    rounds: options.rounds,
  };
  const runs = [];
  for (let round = 1; round <= options.rounds; round += 1) {
    for (const parity of ['odd', 'even']) {
      for (const pair of PAIRS) {
        for (const ops of OP_PAIRS) {
          const testId = `C3H-${pair.id}-${ops.map((o) => o[0].toUpperCase()).join('')}-${parity}-R${round}`;
          try {
            const run = await runHttpTrial(ctx, parity, pair, ops, round);
            runs.push(run);
            console.log(`${run.testId}: ${run.pass ? 'pass' : 'FAIL'} (${run.serialOrder ? run.serialOrder.join(' → ') : 'not serializable'})`);
          } catch (err) {
            runs.push({ mode: 'http', testId, placement: pair.id, fragment: parity, trial: round, ops, failedAt: new Date().toISOString(), error: { code: err.code || 'ERROR', message: err.message }, pass: false });
            console.log(`${testId}: ERROR ${err.message}`);
          }
        }
      }
    }
  }
  const { markdownPath, passed } = writeHttpReport({ target: options.target, environment, health, runs, outputName: options.outputName });
  console.log(`\n${passed}/${runs.length} trials passed; written to ${markdownPath}`);
  console.log(`Fixtures kept for runTag ${ctx.runTag}. Next: npm run test:concurrency:verify -- --report ${path.relative(process.cwd(), markdownPath.replace(/\.md$/, '.json'))} --cleanup`);
  if (passed !== runs.length) process.exitCode = 1;
}

if (require.main === module) {
  let options;
  try {
    options = parseHttpOptions(process.argv.slice(2));
  } catch (err) {
    console.error(`Usage error: ${err.message}`);
    process.exit(2);
  }
  runHttpWrites(options).catch((err) => {
    console.error(`HTTP Case 3 run failed: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { parseHttpOptions, resolveAppUrls, judgeHttpTrial, appFor };
