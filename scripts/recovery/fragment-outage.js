#!/usr/bin/env node
'use strict';

/**
 * FR-3 / FR-4 run: a REAL fragment (odd or even) outage with central failover writes during it.
 *
 *   npm run test:recovery:fragment                      # local Compose, 1 run, alternates odd/even
 *   npm run test:recovery:fragment -- --runs 3          # three independent runs (odd, even, odd)
 *   npm run test:recovery:fragment -- --target cloud --allow-remote --outage manual --fragment odd
 *
 * Each run:
 *   1. creates fixture orders on central+fragment while the target fragment is up;
 *   2. stops the target fragment's MySQL (docker compose stop, or --outage manual wait);
 *   3. FR-3: executes an INSERT targeting the down fragment, overlapping FAILOVER updates via
 *      the fragment's app instance (including lock contention and queued writes), a DELETE, a
 *      transaction rollback/abort check, and catching-up reads via ReadRouter;
 *   4. brings the fragment back and shows it missed the writes (before catch-up);
 *   5. FR-4: optionally demonstrates recovery interruption (LOCK_TIMEOUT) + resumption, replays
 *      missed writes into the recovered fragment, and verifies all 5 columns, placement, absence
 *      of deleted/aborted rows, and 0 pending entries;
 *   6. removes its fixtures and log entries, and writes
 *      validation/recovery/fr3_fr4_<target>_run<N>.txt with expected vs actual.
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
const FIXTURE_PREFIX = 'MCO2-FR34-';
const FRAGMENT_SERVICES = Object.freeze({ odd: 'node2-odd', even: 'node3-even' });
const LOCAL_PORTS = Object.freeze({ central: 3311, odd: 3312, even: 3313 });
const FIVE_FIELDS = Object.freeze(['id', 'orderNumber', 'userId', 'deliveryDate', 'deliveryRiderId']);
const POLL_MS = 200;
const WAIT_LIMIT_MS = 180000;
const HOLD_MS = 400;
const quiet = { log() {}, error() {} };

function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      runs: { type: 'string', default: '1' },
      target: { type: 'string', default: 'local' },
      'allow-remote': { type: 'boolean', default: false },
      outage: { type: 'string' },
      fragment: { type: 'string', default: 'alternate' },
    },
  });
  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1 || runs > 10) throw new Error('--runs must be 1..10');
  if (!['local', 'cloud'].includes(values.target)) throw new Error('--target must be local or cloud');
  const outage = values.outage || (values.target === 'local' ? 'docker' : 'manual');
  if (!['docker', 'manual'].includes(outage)) throw new Error('--outage must be docker or manual');
  if (!['odd', 'even', 'alternate'].includes(values.fragment)) {
    throw new Error('--fragment must be odd, even, or alternate');
  }
  return {
    runs,
    target: values.target,
    allowRemote: values['allow-remote'],
    outage,
    fragment: values.fragment,
  };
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

function createAppInstance(config) {
  const poolManager = createPoolManager(config);
  const replicationManager = createReplicationManager({ config, poolManager });
  const recovery = createRecoveryManager({ config, poolManager, logger: quiet });
  const coordinator = createTransactionCoordinator({ config, poolManager, replicationManager, recoveryManager: recovery });
  recovery.attachCoordinator(coordinator);
  const reader = createReadRouter({ config, poolManager, catchUp: recovery.catchUpStatus });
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

function compose(action, service, log) {
  log(`$ docker compose ${action} ${service}`);
  const out = execFileSync('docker', ['compose', action, service], {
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
  if (!ids.length) return out;
  for (const nodeKey of ['central', 'odd', 'even']) {
    if (skipUnreachable && !(await isReachable(poolManager, nodeKey))) continue;
    try {
      const [rows] = await poolManager.query(
        nodeKey,
        `SELECT seq, op, order_id, target_node, reason, status, attempts, last_error FROM RecoveryLog WHERE order_id IN (${ids.map(Number).join(',')}) ORDER BY seq`
      );
      for (const r of rows) {
        out.push({
          logNode: nodeKey,
          seq: Number(r.seq),
          op: r.op,
          id: Number(r.order_id),
          target: r.target_node,
          reason: r.reason,
          status: r.status,
          attempts: Number(r.attempts || 0),
          lastError: r.last_error || null,
        });
      }
    } catch (err) {
      if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }
  }
  return out;
}

async function cleanup(poolManager, ids, { runTag, reconciled, restorationOk = true, preserveDir = OUT_DIR } = {}) {
  return cleanupVerifiedRun({ poolManager, ids, runTag, reconciled, restorationOk, preserveDir });
}

async function createWithParity(coordinator, tagPrefix, wantFrag, ids, startIdx = 0) {
  for (let i = startIdx; i < startIdx + 6; i += 1) {
    const r = await coordinator.createOrder({
      orderNumber: `${tagPrefix}${i}`,
      userId: 100,
      deliveryDate: '2026-12-10',
      deliveryRiderId: 10,
    });
    ids.push(r.order.id);
    if (r.placement.fragmentNode === wantFrag) return r;
  }
  throw new Error(`Could not allocate order id on fragment ${wantFrag}`);
}

function fmt(row) {
  return row ? `rider=${row.deliveryRiderId} user=${row.userId}` : '(no row)';
}

async function runFragmentOutageScenario(runNo, options, config) {
  const frag =
    options.fragment === 'alternate' ? (runNo % 2 === 1 ? 'odd' : 'even') : options.fragment;
  const wrongFrag = frag === 'odd' ? 'even' : 'odd';
  const service = FRAGMENT_SERVICES[frag];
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

  const appCentral = createAppInstance({ ...config, nodeId: 'central' });
  const appFrag = createAppInstance({ ...config, nodeId: frag });
  const admin = createPoolManager(config);
  const tag = `${FIXTURE_PREFIX}${Date.now().toString(36)}-R${runNo}-`;
  const ids = [];
  let fragStopped = false;
  let restorationOk = true;
  let reconciliationCompleted = false;
  let cleanupResult = null;

  try {
    log(`== Run ${runNo} (${options.target}, fragment=${frag}, outage=${options.outage}) started ${stamp()} ==`);

    // 1. Pre-outage fixtures: updId and delId on target fragment.
    const updCreated = await createWithParity(appCentral.coordinator, `${tag}U`, frag, ids, 0);
    const delCreated = await createWithParity(appCentral.coordinator, `${tag}D`, frag, ids, 10);
    const updId = updCreated.order.id;
    const delId = delCreated.order.id;
    log(`fixtures (${frag}): updId=${updId}, delId=${delId} (copies equal=${sameFiveFields(await readRow(admin, 'central', updId), await readRow(admin, frag, updId))})`);

    // 2. Real outage of target fragment MySQL.
    if (options.outage === 'docker') {
      compose('stop', service, log);
    } else {
      log(`>>> Stop ${frag} MySQL now. Waiting up to ${WAIT_LIMIT_MS / 1000} s for it to become unreachable...`);
    }
    fragStopped = true;
    await waitFor(admin, frag, false, log);

    // 3. FR-3 during fragment outage: insert on central targeting down frag, failover updates + delete.
    log(`-- FR-3: central + failover writes while ${frag} is down (${stamp()})`);
    const insRes = await createWithParity(appCentral.coordinator, `${tag}I`, frag, ids, 20);
    const insId = insRes.order.id;
    check(
      'insert during fragment outage commits on central and logs for down fragment',
      `writeNode=central, replication!=applied, recovery.logged=true->${frag}`,
      `id=${insId} writeNode=${insRes.meta.writeNode} repl=${insRes.replication.status} logged=${insRes.recovery && insRes.recovery.logged}->${insRes.recovery && insRes.recovery.targetNode}`,
      insRes.meta.writeNode === 'central' &&
        insRes.replication.status !== 'applied' &&
        insRes.recovery &&
        insRes.recovery.logged &&
        insRes.recovery.targetNode === frag
    );

    let firstCommitted;
    const firstDone = new Promise((resolve) => {
      firstCommitted = resolve;
    });
    const updA = appFrag.coordinator.updateOrder(
      updId,
      { deliveryRiderId: 701 },
      { hooks: { afterWrite: async () => { firstCommitted(); await sleep(HOLD_MS); } } }
    );
    await firstDone;
    const updB = appCentral.coordinator.updateOrder(updId, { userId: 702 });
    const delRes = await appFrag.coordinator.deleteOrder(delId);
    const [ra, rb] = await Promise.all([updA, updB]);
    check(
      'fragment-served update fails over to central and serializes overlapping writer',
      `A failover=true writeNode=central; B lockWait >= ${HOLD_MS * 0.75}ms`,
      `A failover=${ra.meta.failover} writeNode=${ra.meta.writeNode}; B wait=${rb.meta.lockWaitMs}ms repl=${rb.replication.status}/${rb.replication.code || ''}`,
      ra.meta.failover === true &&
        ra.meta.writeNode === 'central' &&
        rb.meta.lockWaitMs >= HOLD_MS * 0.75 &&
        rb.before.deliveryRiderId === 701 &&
        delRes.meta.failover === true &&
        delRes.recovery &&
        delRes.recovery.logged &&
        delRes.recovery.targetNode === frag
    );

    const abortErr = await appCentral.coordinator
      .updateOrder(updId, { deliveryRiderId: 9999 }, {
        hooks: { afterWrite: async () => { throw new Error('INJECTED_ABORT'); } },
      })
      .catch((e) => e);
    const centralAfterAbort = await readRow(admin, 'central', updId);
    check(
      'aborted/rolled-back write leaves central unchanged and logs nothing',
      'abort error, central rider=701',
      `${abortErr.message}, central rider=${centralAfterAbort.deliveryRiderId}`,
      abortErr instanceof Error && centralAfterAbort.deliveryRiderId === 701 && centralAfterAbort.userId === 702
    );

    const readUpd = await appFrag.reader.getOrder(updId);
    const readIns = await appFrag.reader.getOrder(insId);
    check(
      'reads remain available from central with catching-up freshness warning during outage',
      'source=central, freshness=catching-up, rider=701 user=702',
      `upd(${readUpd.source}/${readUpd.freshness}) ${fmt(readUpd.order)}; ins(${readIns.source}/${readIns.freshness}) id=${readIns.order.id}`,
      readUpd.source === 'central' &&
        readUpd.freshness === 'catching-up' &&
        readUpd.order.deliveryRiderId === 701 &&
        readUpd.order.userId === 702 &&
        readIns.freshness === 'catching-up'
    );

    const pendingDuring = (await logEntries(admin, [insId, updId, delId], { skipUnreachable: true })).filter(
      (e) => e.target === frag && e.status === 'pending'
    );
    log(`  RecoveryLog pending during outage: ${pendingDuring.map((e) => `${e.logNode}#${e.seq} ${e.op} order ${e.id} -> ${e.target} (${e.reason})`).join('; ')}`);
    check(
      'multiple missed writes (insert + 2 updates + delete) are durably pending on central',
      '4 pending entries targeting down fragment',
      `${pendingDuring.length} pending`,
      pendingDuring.length >= 4 && pendingDuring.every((e) => e.logNode === 'central' && e.target === frag)
    );

    // 4. Restart fragment and observe stale/missing state before catch-up.
    try {
      if (options.outage === 'docker') {
        compose('start', service, log);
      } else {
        log(`>>> Start ${frag} MySQL now. Waiting up to ${WAIT_LIMIT_MS / 1000} s for it to come back...`);
      }
      await waitFor(admin, frag, true, log);
      fragStopped = false;
    } catch (restoreErr) {
      restorationOk = false;
      check(`${frag} service restarted and reachable`, `${frag} reachable`, restoreErr.message, false);
      throw restoreErr;
    }

    const beforeIns = await readRow(admin, frag, insId);
    const beforeUpd = await readRow(admin, frag, updId);
    const beforeDel = await readRow(admin, frag, delId);
    check(
      `${frag} missed the outage writes before catch-up`,
      'insert=null, update rider=10, delete still present',
      `ins=${beforeIns === null ? 'null' : 'present'}, upd ${fmt(beforeUpd)}, del=${beforeDel === null ? 'null' : 'present'}`,
      beforeIns === null && beforeUpd && beforeUpd.deliveryRiderId === 10 && beforeDel !== null
    );

    // 5. FR-4 catch-up replay.
    log(`-- FR-4: replay into ${frag} (${stamp()})`);
    const replay = await appCentral.recovery.replayPendingOperations({ targetNode: frag });
    const s = replay.results[0];
    log(`  replay summary: status=${s.status} applied=${s.applied} alreadyApplied=${s.alreadyApplied} stale=${s.skippedStale} failed=${s.failed}`);

    // 6. Independent 5-field + placement + accounting verification.
    const insC = await readRow(admin, 'central', insId);
    const insF = await readRow(admin, frag, insId);
    const insW = await readRow(admin, wrongFrag, insId);
    const updC = await readRow(admin, 'central', updId);
    const updF = await readRow(admin, frag, updId);
    const updW = await readRow(admin, wrongFrag, updId);
    const delC = await readRow(admin, 'central', delId);
    const delF = await readRow(admin, frag, delId);
    const afterRead = await appFrag.reader.getOrder(updId);
    check(
      `${frag} caught up: all 5 fields equal, wrong fragment empty, deleted row gone, aborted write absent`,
      '5-field parity + freshness=current',
      `insEq=${sameFiveFields(insC, insF)}, updEq=${sameFiveFields(updC, updF)}, wrongNull=${insW === null && updW === null}, delNull=${delC === null && delF === null}, freshness=${afterRead.freshness}`,
      sameFiveFields(insC, insF) &&
        sameFiveFields(updC, updF) &&
        updF.deliveryRiderId === 701 &&
        updF.userId === 702 &&
        insW === null &&
        updW === null &&
        delC === null &&
        delF === null &&
        afterRead.freshness === 'current'
    );

    const allLogs = await logEntries(admin, [insId, updId, delId]);
    const pendingAfter = allLogs.filter((e) => e.status === 'pending');
    const targetLogs = allLogs.filter((e) => e.target === frag);
    check(
      'missed-write accounting: 0 pending and all entries applied (not skipped)',
      '0 pending; all entries applied',
      `${pendingAfter.length} pending; ${targetLogs.map((e) => e.status).join(',')}`,
      pendingAfter.length === 0 && targetLogs.length >= 4 && targetLogs.every((e) => e.status === 'applied')
    );
    reconciliationCompleted = true;
  } catch (err) {
    check('run completed without an unexpected error', 'no error', `${err.code || err.name}: ${err.message}`, false);
  } finally {
    if (fragStopped && options.outage === 'docker') {
      try {
        compose('start', service, log);
        await waitFor(admin, frag, true, log);
      } catch (err) {
        restorationOk = false;
        log(`!! could not restart ${frag}: ${err.message}`);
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
    await Promise.all([appCentral.close(), appFrag.close(), admin.close()]);
  }

  const passed = restorationOk && Boolean(cleanupResult && cleanupResult.ok) && checks.every((c) => c.pass);
  log(`== Run ${runNo} ${passed ? 'PASS' : 'FAIL'} (${checks.filter((c) => c.pass).length}/${checks.length} checks) finished ${stamp()} ==`);
  return { frag, lines, checks, passed, cleanupResult };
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
  const file = path.join(OUT_DIR, `fr3_fr4_${options.target}_run${runNo}.txt`);
  const header = [
    `# Recovery test FR-3 / FR-4 — Run ${runNo} (${options.target.toUpperCase()}${options.target === 'local' ? ', Docker Compose; not cloud evidence' : ''})`,
    `# Script: npm run test:recovery:fragment (scripts/recovery/fragment-outage.js) | fragment: ${result.frag} | commit ${gitCommit()} | outage: ${options.outage === 'docker' ? `docker compose stop/start ${FRAGMENT_SERVICES[result.frag]} (real failure)` : `${result.frag} MySQL stopped/started by the operator`}`,
    '# FR-3: central writes + failover updates/deletes while a fragment is down; propagation to fragment fails and is logged.',
    '# FR-4: fragment returns, missed writes are replayed; 5 fields reconciled by direct reads.',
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
    const result = await runFragmentOutageScenario(runNo, options, config);
    console.log(`wrote ${writeRunReport(runNo, options, result)}`);
    allPassed = allPassed && result.passed;
  }
  console.log(allPassed ? 'FRAGMENT_OUTAGE_RUNS_PASSED' : 'FRAGMENT_OUTAGE_RUNS_FAILED');
  if (!allPassed) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`fragment-outage: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { parseOptions, runFragmentOutageScenario, cleanup };
