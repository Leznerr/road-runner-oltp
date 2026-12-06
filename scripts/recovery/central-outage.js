#!/usr/bin/env node
'use strict';

/**
 * FR-1 / FR-2 run: a REAL Node 1 (central) outage with fragment writes during it.
 *
 *   npm run test:recovery:central                      # local Compose, 1 run, stops/starts node1-central
 *   npm run test:recovery:central -- --runs 3          # three independent runs
 *   npm run test:recovery:central -- --target cloud --allow-remote --outage manual
 *        # cloud: stop/start Node 1's MySQL yourself when prompted; the script waits for it
 *
 * Each run:
 *   1. creates two fixture orders (one odd, one even) while central is up;
 *   2. takes central down (docker compose stop, or waits for you with --outage manual);
 *   3. FR-1: updates both fixtures from two separate app instances, including two
 *      concurrent updates to the same order; checks a create gets 503
 *      CENTRAL_UNAVAILABLE and that healthy data stays readable;
 *   4. brings central back and shows it still holds the old values (missed writes);
 *   5. FR-2: replays the recovery log into central;
 *   6. reconciles independently: reads both copies directly and compares them, and
 *      counts pending log entries itself, instead of trusting replay's summary;
 *   7. removes its fixtures and log entries, and writes
 *      validation/recovery/fr1_fr2_<target>_run<N>.txt with expected vs actual.
 *
 * Refuses NODE_ENV=production. Local runs only touch the Compose nodes on 127.0.0.1.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { isLoopbackHost, loadConfig } = require('../../src/config');
const { createPoolManager } = require('../../src/db');
const { createReplicationManager } = require('../../src/replication');
const { createRecoveryManager } = require('../../src/recovery');
const { createTransactionCoordinator } = require('../../src/transactions');
const { createReadRouter } = require('../../src/access');
const { cleanupVerifiedRun } = require('./cleanup');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUT_DIR = path.join(REPO_ROOT, 'validation', 'recovery');
const FIXTURE_PREFIX = 'MCO2-FR12-';
const CENTRAL_SERVICE = 'node1-central';
const LOCAL_PORTS = Object.freeze({ central: 3311, odd: 3312, even: 3313 });
const POLL_MS = 200;
const WAIT_LIMIT_MS = 180000;
const HOLD_MS = 400;
const FIVE_FIELDS = Object.freeze(['id', 'orderNumber', 'userId', 'deliveryDate', 'deliveryRiderId']);
const quiet = { log() {}, error() {} };

function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      runs: { type: 'string', default: '1' },
      target: { type: 'string', default: 'local' },
      'allow-remote': { type: 'boolean', default: false },
      outage: { type: 'string' },
    },
  });
  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1 || runs > 10) throw new Error('--runs must be 1..10');
  if (!['local', 'cloud'].includes(values.target)) throw new Error('--target must be local or cloud');
  const outage = values.outage || (values.target === 'local' ? 'docker' : 'manual');
  if (!['docker', 'manual'].includes(outage)) throw new Error('--outage must be docker or manual');
  return { runs, target: values.target, allowRemote: values['allow-remote'], outage };
}

function assertAuthorizedTarget(config, options) {
  if (config.env === 'production') throw new Error('Refusing to run with NODE_ENV=production.');
  if (options.target === 'cloud') {
    if (!options.allowRemote) throw new Error('--target cloud requires --allow-remote.');
    return;
  }
  for (const [nodeKey, port] of Object.entries(LOCAL_PORTS)) {
    const db = config.databases[nodeKey];
    if (!isLoopbackHost(db.host) || db.port !== port) {
      throw new Error(`--target local expects ${nodeKey} on 127.0.0.1:${port}.`);
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stamp() {
  return new Date().toISOString();
}

/** One app instance, wired like src/routes: real replication + recovery + coordinator. */
function createAppInstance(config) {
  const poolManager = createPoolManager(config);
  const replicationManager = createReplicationManager({ config, poolManager });
  const recovery = createRecoveryManager({ config, poolManager, logger: quiet });
  const coordinator = createTransactionCoordinator({ config, poolManager, replicationManager, recoveryManager: recovery });
  recovery.attachCoordinator(coordinator);
  const reader = createReadRouter({ config, poolManager });
  return { poolManager, recovery, coordinator, reader, close: () => poolManager.close() };
}

async function isReachable(poolManager, nodeKey) {
  try {
    await poolManager.query(nodeKey, 'SELECT 1 AS ok', [], { timeoutMs: 2000 });
    return true;
  } catch {
    return false;
  }
}

async function waitFor(poolManager, nodeKey, wantUp, log) {
  const started = Date.now();
  while (Date.now() - started < WAIT_LIMIT_MS) {
    if ((await isReachable(poolManager, nodeKey)) === wantUp) {
      log(`${stamp()} ${nodeKey} is ${wantUp ? 'reachable' : 'UNREACHABLE'} (after ${Date.now() - started} ms)`);
      return;
    }
    await sleep(POLL_MS);
  }
  throw new Error(`Timed out waiting for ${nodeKey} to become ${wantUp ? 'reachable' : 'unreachable'}`);
}

function compose(action, log) {
  log(`$ docker compose ${action} ${CENTRAL_SERVICE}`);
  const out = execFileSync('docker', ['compose', action, CENTRAL_SERVICE], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (out.trim()) log(out.trim());
}

async function readRow(poolManager, nodeKey, id) {
  const [rows] = await poolManager.execute(
    nodeKey,
    'SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM Orders WHERE id = ?',
    [id]
  );
  return rows[0] ? { ...rows[0], id: Number(rows[0].id), deliveryDate: String(rows[0].deliveryDate).slice(0, 10) } : null;
}

function sameFiveFields(a, b) {
  if (!a || !b) return a === b;
  return FIVE_FIELDS.every((k) => a[k] === b[k]);
}

async function logEntries(poolManager, ids, { skipUnreachable = false } = {}) {
  const out = [];
  for (const nodeKey of ['central', 'odd', 'even']) {
    if (skipUnreachable && !(await isReachable(poolManager, nodeKey))) continue;
    try {
      const [rows] = await poolManager.query(
        nodeKey,
        `SELECT seq, op, order_id, target_node, reason, status FROM RecoveryLog WHERE order_id IN (${ids.map(Number).join(',')}) ORDER BY seq`
      );
      for (const r of rows) out.push({ logNode: nodeKey, seq: Number(r.seq), op: r.op, id: Number(r.order_id), target: r.target_node, reason: r.reason, status: r.status });
    } catch (err) {
      if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }
  }
  return out;
}

async function cleanup(poolManager, ids, { runTag, reconciled, restorationOk = true, preserveDir = OUT_DIR } = {}) {
  return cleanupVerifiedRun({ poolManager, ids, runTag, reconciled, restorationOk, preserveDir });
}

function fmt(row) {
  return row ? `rider=${row.deliveryRiderId} user=${row.userId}` : '(no row)';
}

async function runCentralOutageScenario(runNo, options, config) {
  const lines = [];
  const checks = [];
  const log = (line) => {
    lines.push(line);
    console.log(line);
  };
  const check = (name, expected, actual, pass) => {
    checks.push({ name, expected, actual, pass: Boolean(pass) });
    log(`  [${pass ? 'PASS' : 'FAIL'}] ${name}: expected ${expected}; actual ${actual}`);
  };

  const appA = createAppInstance(config);
  const appB = createAppInstance(config);
  const admin = createPoolManager(config);
  const tag = `${FIXTURE_PREFIX}${Date.now().toString(36)}-R${runNo}-`;
  const ids = [];
  let centralStopped = false;
  let restorationOk = true;
  let reconciliationCompleted = false;
  let cleanupResult = null;

  try {
    log(`== Run ${runNo} (${options.target}, outage=${options.outage}) started ${stamp()} ==`);

    // 1. Fixtures while central is up: one odd, one even, plus one odd delete fixture.
    const fixtures = {};
    let oddDeleteId = null;
    for (let i = 0; i < 8 && (!fixtures.odd || !fixtures.even || !oddDeleteId); i += 1) {
      const r = await appA.coordinator.createOrder({ orderNumber: `${tag}${i}`, userId: 100, deliveryDate: '2026-12-10', deliveryRiderId: 10 });
      ids.push(r.order.id);
      if (r.placement.fragmentNode === 'odd') {
        if (!fixtures.odd) fixtures.odd = r.order.id;
        else if (!oddDeleteId) oddDeleteId = r.order.id;
      } else if (!fixtures.even) {
        fixtures.even = r.order.id;
      }
    }
    const oddId = fixtures.odd;
    const evenId = fixtures.even;
    log(`fixtures: odd order ${oddId}, even order ${evenId}, delete-odd ${oddDeleteId} (both copies: ${fmt(await readRow(admin, 'central', oddId))})`);

    // 2. Real outage of Node 1.
    if (options.outage === 'docker') {
      compose('stop', log);
    } else {
      log(`>>> Stop Node 1's MySQL now. Waiting up to ${WAIT_LIMIT_MS / 1000} s for it to become unreachable...`);
    }
    centralStopped = true;
    await waitFor(admin, 'central', false, log);

    // 3. FR-1 during the outage.
    log(`-- FR-1: fragment writes while central is down (${stamp()})`);
    let aWritten;
    const aHasWritten = new Promise((resolve) => { aWritten = resolve; });
    const updA = appA.coordinator.updateOrder(oddId, { deliveryRiderId: 501 }, {
      hooks: { afterWrite: async () => { aWritten(); await sleep(HOLD_MS); } },
    });
    await aHasWritten;
    const updB = appB.coordinator.updateOrder(oddId, { userId: 502 });
    const updEven = appB.coordinator.updateOrder(evenId, { deliveryRiderId: 601 });
    const [ra, rb, re] = await Promise.all([updA, updB, updEven]);
    for (const [label, r] of [['A odd', ra], ['B odd', rb], ['B even', re]]) {
      log(`  ${label}: writeNode=${r.meta.writeNode} mode=${r.meta.coordination.mode} locks=${r.meta.coordination.lockNodes.join('+')} ` +
        `lockWaitMs=${r.meta.lockWaitMs} replication=${r.replication.status}${r.replication.code ? '/' + r.replication.code : ''} ` +
        `logged=${r.recovery ? r.recovery.logged : false}@${r.recovery ? r.recovery.logNode : '-'}`);
    }
    check('fragment-originated updates commit while central is down', 'the write succeeds on the fragment, mode degraded',
      `${ra.meta.writeNode}/${rb.meta.writeNode}/${re.meta.writeNode}, ${[ra, rb, re].map((r) => r.meta.coordination.mode).join('/')}`,
      ra.meta.writeNode === 'odd' && rb.meta.writeNode === 'odd' && re.meta.writeNode === 'even' &&
        [ra, rb, re].every((r) => r.meta.coordination.mode === 'degraded'));
    check('propagation to central fails and is reported (no false success)', 'replication failed or queued; never applied',
      [ra, rb, re].map((r) => r.replication.status + (r.replication.code ? '/' + r.replication.code : '')).join(', '),
      [ra, rb, re].every((r) => r.replication.status !== 'applied'));
    check('every missed write is logged for central', 'recovery.logged = true, target central',
      [ra, rb, re].map((r) => `${r.recovery && r.recovery.logged}->${r.recovery && r.recovery.targetNode}`).join(', '),
      [ra, rb, re].every((r) => r.recovery && r.recovery.logged && r.recovery.targetNode === 'central'));
    check('concurrent writers from two app instances are serialized on the fragment lock', `B waits >= ${HOLD_MS * 0.75} ms and sees A's rider 501`,
      `B waited ${rb.meta.lockWaitMs} ms, B.before rider=${rb.before.deliveryRiderId}`,
      rb.meta.lockWaitMs >= HOLD_MS * 0.75 && rb.before.deliveryRiderId === 501);

    const createErr = await appA.coordinator
      .createOrder({ orderNumber: `${tag}DOWN`, userId: 1, deliveryDate: '2026-12-10', deliveryRiderId: 1 })
      .catch((e) => e);
    check('creates are refused with a clear response while central is down', '503 CENTRAL_UNAVAILABLE',
      `${createErr.status} ${createErr.code}`, createErr.status === 503 && createErr.code === 'CENTRAL_UNAVAILABLE');

    const orderNoErr = await appA.coordinator
      .updateOrder(oddId, { orderNumber: `${tag}RENAME-FAIL` }, { servingNode: 'odd' })
      .catch((e) => e);
    check('orderNumber changes are refused while central is down', '503 CENTRAL_UNAVAILABLE',
      `${orderNoErr.status} ${orderNoErr.code}`, orderNoErr.status === 503 && orderNoErr.code === 'CENTRAL_UNAVAILABLE');

    const rollbackErr = await appA.coordinator
      .updateOrder(evenId, { deliveryRiderId: 9999 }, {
        servingNode: 'even',
        hooks: { afterWrite: async () => { throw new Error('INJECTED_ABORT'); } },
      })
      .catch((e) => e);
    const evenDuringAbortCheck = await readRow(admin, 'even', evenId);
    check('aborted/rolled-back fragment write leaves no Orders or outbox mutation', 'rollback error; even rider stays 601',
      `${rollbackErr.message}; even rider=${evenDuringAbortCheck && evenDuringAbortCheck.deliveryRiderId}`,
      rollbackErr instanceof Error && evenDuringAbortCheck && evenDuringAbortCheck.deliveryRiderId === 601);

    const delDegraded = await appB.coordinator.deleteOrder(oddDeleteId, { servingNode: 'odd' });
    check('degraded delete removes order from fragment and logs missed delete for central', 'delete on odd logged->central',
      `${delDegraded.meta.writeNode}, logged=${delDegraded.recovery && delDegraded.recovery.logged}->${delDegraded.recovery && delDegraded.recovery.targetNode}`,
      delDegraded.meta.writeNode === 'odd' && delDegraded.recovery && delDegraded.recovery.logged && delDegraded.recovery.targetNode === 'central');

    const readOdd = await appA.reader.getOrder(oddId);
    const readEven = await appA.reader.getOrder(evenId);
    check('healthy data stays readable during the outage', 'served from the fragments with the new values',
      `odd from ${readOdd.source} ${fmt(readOdd.order)}; even from ${readEven.source} ${fmt(readEven.order)}`,
      readOdd.source === 'odd' && readOdd.order.deliveryRiderId === 501 && readOdd.order.userId === 502 &&
        readEven.source === 'even' && readEven.order.deliveryRiderId === 601);

    const pendingDuring = (await logEntries(admin, ids, { skipUnreachable: true })).filter((e) => e.status === 'pending');
    log(`  RecoveryLog pending during outage (read directly from the fragment outboxes): ${pendingDuring.map((e) => `${e.logNode}#${e.seq} ${e.op} order ${e.id} -> ${e.target} (${e.reason})`).join('; ')}`);
    check('missed writes are durably recorded during the outage', '4 pending entries (3 updates + 1 delete) targeting central on the fragment outboxes',
      `${pendingDuring.length} pending: ${pendingDuring.map((e) => `${e.logNode}->${e.target}`).join(', ')}`,
      pendingDuring.length === 4 && pendingDuring.every((e) => e.target === 'central' && e.logNode !== 'central'));

    // 4. Central returns, still missing the writes.
    try {
      if (options.outage === 'docker') {
        compose('start', log);
      } else {
        log(`>>> Start Node 1's MySQL now. Waiting up to ${WAIT_LIMIT_MS / 1000} s for it to come back...`);
      }
      await waitFor(admin, 'central', true, log);
      centralStopped = false;
    } catch (restoreErr) {
      restorationOk = false;
      check('central service restarted and reachable', 'central reachable', restoreErr.message, false);
      throw restoreErr;
    }
    const centralBefore = { odd: await readRow(admin, 'central', oddId), even: await readRow(admin, 'central', evenId) };
    check('central missed the writes (before catch-up)', 'central still rider=10 user=100 on both orders',
      `odd ${fmt(centralBefore.odd)}; even ${fmt(centralBefore.even)}`,
      centralBefore.odd.deliveryRiderId === 10 && centralBefore.odd.userId === 100 && centralBefore.even.deliveryRiderId === 10);

    // 5. FR-2 catch-up.
    log(`-- FR-2: replay into central (${stamp()})`);
    const replay = await appA.recovery.replayPendingOperations({ targetNode: 'central' });
    const s = replay.results[0];
    log(`  replay summary: status=${s.status} applied=${s.applied} alreadyApplied=${s.alreadyApplied} stale=${s.skippedStale} failed=${s.failed}`);

    // 6. Independent reconciliation.
    const after = {};
    for (const [label, id, frag, wrong] of [['odd', oddId, 'odd', 'even'], ['even', evenId, 'even', 'odd']]) {
      after[label] = {
        central: await readRow(admin, 'central', id),
        fragment: await readRow(admin, frag, id),
        wrong: await readRow(admin, wrong, id),
      };
    }
    const delAfterCentral = await readRow(admin, 'central', oddDeleteId);
    const delAfterFrag = await readRow(admin, 'odd', oddDeleteId);
    check('central caught up: all 5 fields equal, wrong fragments empty, deleted order gone',
      'odd rider=501 user=502; even rider=601; wrong=null; deleted=null',
      `odd central ${fmt(after.odd.central)} / odd ${fmt(after.odd.fragment)}; even central ${fmt(after.even.central)} / even ${fmt(after.even.fragment)}; del=(${delAfterCentral === null}/${delAfterFrag === null})`,
      sameFiveFields(after.odd.central, after.odd.fragment) &&
        sameFiveFields(after.even.central, after.even.fragment) &&
        after.odd.wrong === null && after.even.wrong === null &&
        delAfterCentral === null && delAfterFrag === null &&
        after.odd.central.deliveryRiderId === 501 && after.odd.central.userId === 502 &&
        after.even.central.deliveryRiderId === 601 && after.even.central.deliveryRiderId !== 9999);
    const pendingAfter = (await logEntries(admin, ids)).filter((e) => e.status === 'pending');
    const appliedAfter = (await logEntries(admin, ids)).filter((e) => e.target === 'central');
    check('missed-write accounting: nothing left pending, every entry applied (not skipped)', '0 pending; all entries for central applied',
      `${pendingAfter.length} pending; ${appliedAfter.map((e) => e.status).join(',')}`,
      pendingAfter.length === 0 && appliedAfter.length >= 4 && appliedAfter.every((e) => e.status === 'applied'));
    reconciliationCompleted = true;
  } catch (err) {
    check('run completed without an unexpected error', 'no error', `${err.code || err.name}: ${err.message}`, false);
  } finally {
    if (centralStopped && options.outage === 'docker') {
      try {
        compose('start', log);
        await waitFor(admin, 'central', true, log);
      } catch (err) {
        restorationOk = false;
        log(`!! could not restart central: ${err.message}`);
      }
    }
    const reconciled = reconciliationCompleted && checks.length > 0 && checks.every((c) => c.pass);
    try {
      cleanupResult = await cleanup(admin, ids, {
        runTag: tag,
        reconciled,
        restorationOk,
        preserveDir: OUT_DIR,
      });
      if (!cleanupResult.ok) {
        check(
          'post-run restoration and scoped fixture cleanup verified',
          'reconciled, settled logs, and scoped fixtures removed',
          cleanupResult.reason || 'cleanup did not succeed',
          false
        );
      }
    } catch (err) {
      check('post-run restoration and scoped fixture cleanup verified', 'no cleanup error', err.message, false);
    }
    await Promise.all([appA.close(), appB.close(), admin.close()]);
  }

  const passed = restorationOk && Boolean(cleanupResult && cleanupResult.ok) && checks.every((c) => c.pass);
  log(`== Run ${runNo} ${passed ? 'PASS' : 'FAIL'} (${checks.filter((c) => c.pass).length}/${checks.length} checks) finished ${stamp()} ==`);
  return { lines, checks, passed, cleanupResult };
}

function gitCommit() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function writeRunReport(runNo, options, result) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `fr1_fr2_${options.target}_run${runNo}.txt`);
  const header = [
    `# Recovery test FR-1 / FR-2 — Run ${runNo} (${options.target.toUpperCase()}${options.target === 'local' ? ', Docker Compose; not cloud evidence' : ''})`,
    `# Script: npm run test:recovery:central (scripts/recovery/central-outage.js) | commit ${gitCommit()} | outage: ${options.outage === 'docker' ? 'docker compose stop/start node1-central (real failure)' : 'Node 1 MySQL stopped/started by the operator'}`,
    '# FR-1: fragment writes while Node 1 is down; their propagation to Node 1 fails and is logged.',
    '# FR-2: Node 1 returns, missed writes are replayed; copies reconciled by direct reads.',
    '# Redaction: no hostnames or credentials are printed.',
    `# Result: ${result.passed ? 'PASS' : 'FAIL'} (${result.checks.filter((c) => c.pass).length}/${result.checks.length} checks)`,
    '',
    '## Checks (expected vs actual)',
    ...result.checks.map((c) => `- [${c.pass ? 'PASS' : 'FAIL'}] ${c.name}\n    expected: ${c.expected}\n    actual:   ${c.actual}`),
    '',
    '## Trace',
  ];
  fs.writeFileSync(file, `${[...header, ...result.lines].join('\n')}\n`);
  return path.relative(REPO_ROOT, file);
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  const config = loadConfig();
  assertAuthorizedTarget(config, options);
  let allPassed = true;
  for (let runNo = 1; runNo <= options.runs; runNo += 1) {
    const result = await runCentralOutageScenario(runNo, options, config);
    console.log(`wrote ${writeRunReport(runNo, options, result)}`);
    allPassed = allPassed && result.passed;
  }
  console.log(allPassed ? 'CENTRAL_OUTAGE_RUNS_PASSED' : 'CENTRAL_OUTAGE_RUNS_FAILED');
  if (!allPassed) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`central-outage: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { parseOptions, runCentralOutageScenario, cleanup };
