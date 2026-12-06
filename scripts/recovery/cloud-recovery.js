#!/usr/bin/env node
'use strict';

/**
 * Automated CCS Cloud Recovery Suite for Issue #23 (FR-1, FR-2, FR-3, FR-4).
 *
 * Drives the three live deployed web apps (over SSH tunnels or APP_URL_*) and
 * executes real `systemctl stop/start mysql` outages across the three CCS Cloud
 * VMs while keeping remote app commit b1ad49b and canonical data untouched.
 *
 * Usage:
 *   node scripts/recovery/cloud-recovery.js --allow-remote --ssh-host <vm-ssh-host> [--runs-12 3] [--runs-34 4]
 */

const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const RECOVERY_DIR = path.join(REPO_ROOT, 'validation', 'recovery');
const ISSUE23_DIR = path.join(REPO_ROOT, 'validation', 'cloud', 'issue23');
const FIXTURE_PREFIX = 'MCO2-I23-';
const FIVE_FIELDS = Object.freeze(['id', 'orderNumber', 'userId', 'deliveryDate', 'deliveryRiderId']);

const DEFAULT_APPS = Object.freeze({
  central: process.env.APP_URL_CENTRAL || 'http://127.0.0.1:3001',
  odd: process.env.APP_URL_ODD || 'http://127.0.0.1:3002',
  even: process.env.APP_URL_EVEN || 'http://127.0.0.1:3003',
});

const DEFAULT_SSH_PORTS = Object.freeze({
  central: 20247,
  odd: 20248,
  even: 20249,
});

const REMOTE_HELPER_PATH = '/tmp/rr_i23_helper.js';

const REMOTE_HELPER_SOURCE = `'use strict';
const { loadConfig } = require('/opt/road-runner-oltp/src/config');
const { createPoolManager, getRecordPlacement } = require('/opt/road-runner-oltp/src/db');
const { createReplicationManager } = require('/opt/road-runner-oltp/src/replication');
const { createRecoveryManager } = require('/opt/road-runner-oltp/src/recovery');
const { createTransactionCoordinator } = require('/opt/road-runner-oltp/src/transactions');

const quiet = { log() {}, error() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const normRow = (r) => r ? { id: Number(r.id), orderNumber: r.orderNumber, userId: Number(r.userId), deliveryDate: String(r.deliveryDate).slice(0, 10), deliveryRiderId: Number(r.deliveryRiderId) } : null;

async function readRows(pm, nodes, ids) {
  const out = {};
  for (const n of nodes) {
    out[n] = {};
    for (const id of ids) {
      const [rows] = await pm.execute(n, 'SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM Orders WHERE id = ?', [id]);
      out[n][id] = normRow(rows[0]);
    }
  }
  return out;
}

async function readLogs(pm, nodes, ids) {
  const out = [];
  if (!ids.length) return out;
  const list = ids.map(Number).join(',');
  for (const n of nodes) {
    const [rows] = await pm.query(n, \`SELECT seq, op, order_id, source_node, target_node, reason, status, attempts, last_error FROM RecoveryLog WHERE order_id IN (\${list}) ORDER BY seq\`);
    for (const r of rows) {
      out.push({ logNode: n, seq: Number(r.seq), op: r.op, id: Number(r.order_id), sourceNode: r.source_node, targetNode: r.target_node, reason: r.reason, status: r.status, attempts: Number(r.attempts || 0), lastError: r.last_error || null });
    }
  }
  return out;
}

(async () => {
  const payload = JSON.parse(Buffer.from(process.argv[2], 'base64').toString('utf8'));
  const cfg = loadConfig();
  const pm = createPoolManager({ ...cfg, nodeId: payload.nodeId || cfg.nodeId });
  try {
    if (payload.cmd === 'snapshot') {
      const rows = await readRows(pm, payload.nodes, payload.ids);
      const logs = await readLogs(pm, payload.logNodes || payload.nodes, payload.ids);
      console.log(JSON.stringify({ rows, logs }));
    } else if (payload.cmd === 'overlap_update') {
      const recA = createRecoveryManager({ config: { ...cfg, nodeId: payload.nodeA }, poolManager: pm, logger: quiet });
      const recB = createRecoveryManager({ config: { ...cfg, nodeId: payload.nodeB }, poolManager: pm, logger: quiet });
      const repA = createReplicationManager({ config: { ...cfg, nodeId: payload.nodeA }, poolManager: pm });
      const repB = createReplicationManager({ config: { ...cfg, nodeId: payload.nodeB }, poolManager: pm });
      const cA = createTransactionCoordinator({ config: { ...cfg, nodeId: payload.nodeA }, poolManager: pm, replicationManager: repA, recoveryManager: recA });
      const cB = createTransactionCoordinator({ config: { ...cfg, nodeId: payload.nodeB }, poolManager: pm, replicationManager: repB, recoveryManager: recB });
      let hit;
      const reached = new Promise((res) => { hit = res; });
      const pA = cA.updateOrder(payload.id, payload.patchA, { hooks: { afterWrite: async () => { hit(); await sleep(payload.holdMs || 400); } } });
      await reached;
      const pB = cB.updateOrder(payload.id, payload.patchB);
      const [ra, rb] = await Promise.all([pA, pB]);
      console.log(JSON.stringify({ ra, rb }));
    } else if (payload.cmd === 'rollback_test') {
      const rec = createRecoveryManager({ config: { ...cfg, nodeId: payload.nodeId }, poolManager: pm, logger: quiet });
      const rep = createReplicationManager({ config: { ...cfg, nodeId: payload.nodeId }, poolManager: pm });
      const coord = createTransactionCoordinator({ config: { ...cfg, nodeId: payload.nodeId }, poolManager: pm, replicationManager: rep, recoveryManager: rec });
      const logsBefore = await readLogs(pm, payload.checkNodes, [payload.id]);
      let errorMsg = null;
      try {
        await coord.updateOrder(payload.id, { deliveryRiderId: 9999 }, { hooks: { afterWrite: async () => { throw new Error('INJECTED_ROLLBACK'); } } });
      } catch (e) {
        errorMsg = e.message;
      }
      const rows = await readRows(pm, payload.checkNodes, [payload.id]);
      const logs = await readLogs(pm, payload.checkNodes, [payload.id]);
      console.log(JSON.stringify({ errorMsg, rows, logs, logsBeforeCount: logsBefore.length, logsAfterCount: logs.length }));
    } else if (payload.cmd === 'hold_lock') {
      const conn = await pm.acquireConnection('central');
      try {
        const lockName = 'rr:order:' + Number(payload.id);
        const [[g]] = await conn.execute('SELECT GET_LOCK(?, 5) AS acquired', [lockName]);
        console.log('LOCK_HELD:' + g.acquired);
        await sleep(payload.ms || 7500);
        await conn.execute('SELECT RELEASE_LOCK(?) AS released', [lockName]);
        console.log('LOCK_RELEASED');
      } finally {
        conn.release();
      }
    } else if (payload.cmd === 'cleanup_verified') {
      const safeIds = (Array.isArray(payload.ids) ? payload.ids : []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
      const runTag = typeof payload.runTag === 'string' ? payload.runTag : '';
      if (runTag.trim().length < 6) {
        throw new Error('cleanup_verified requires a unique runTag (>= 6 chars)');
      }
      const idList = safeIds.join(',');
      const settlementEntries = [];
      const unreachableNodes = [];
      const ownershipMismatches = [];
      const parseOrderNo = (raw) => {
        if (!raw) return null;
        try {
          const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
          return obj && typeof obj.orderNumber === 'string' ? obj.orderNumber : null;
        } catch {
          return null;
        }
      };
      if (safeIds.length > 0) {
        for (const n of ['central', 'odd', 'even']) {
          try {
            const [rows] = await pm.query(n, \`SELECT seq, op, order_id, before_json, after_json, source_node, target_node, reason, status, attempts, last_error FROM RecoveryLog WHERE order_id IN (\${idList}) ORDER BY seq\`);
            for (const r of rows) {
              const orderNumber = parseOrderNo(r.after_json) || parseOrderNo(r.before_json);
              if (!orderNumber || !orderNumber.startsWith(runTag)) {
                ownershipMismatches.push({ table: 'RecoveryLog', nodeKey: n, seq: Number(r.seq), orderId: Number(r.order_id), orderNumber: orderNumber || null });
              }
              settlementEntries.push({ logNode: n, seq: Number(r.seq), op: r.op, id: Number(r.order_id), orderNumber, sourceNode: r.source_node, targetNode: r.target_node, reason: r.reason || null, status: r.status, attempts: Number(r.attempts || 0), lastError: r.last_error || null });
            }
            const [ordRows] = await pm.query(n, \`SELECT id, orderNumber FROM Orders WHERE id IN (\${idList})\`);
            for (const o of ordRows) {
              if (typeof o.orderNumber !== 'string' || !o.orderNumber.startsWith(runTag)) {
                ownershipMismatches.push({ table: 'Orders', nodeKey: n, orderId: Number(o.id), orderNumber: o.orderNumber || null });
              }
            }
          } catch (err) {
            unreachableNodes.push({ nodeKey: n, code: err.code || err.name, message: err.message });
          }
        }
      }
      const unresolved = settlementEntries.filter((e) => e.status !== 'applied');
      const reasons = [];
      if (payload.restorationOk !== true) reasons.push('service restoration failed');
      if (payload.reconciled !== true) reasons.push('reconciliation checks did not pass');
      if (unreachableNodes.length > 0) reasons.push('unreachable nodes: ' + unreachableNodes.map((u) => u.nodeKey).join(', '));
      if (unresolved.length > 0) reasons.push(unresolved.length + ' unresolved RecoveryLog entry(s) preserved');
      if (ownershipMismatches.length > 0) reasons.push(ownershipMismatches.length + ' fixture ownership mismatch(es) for ' + runTag);
      if (reasons.length > 0) {
        console.log(JSON.stringify({ ok: false, cleaned: false, preserved: true, reason: reasons.join('; '), settlement: { entries: settlementEntries, unresolved, unreachableNodes, ownershipMismatches } }));
      } else {
        const likePrefix = runTag + '%';
        for (const n of ['central', 'odd', 'even']) {
          if (safeIds.length > 0) {
            await pm.query(n, \`DELETE FROM RecoveryLog WHERE order_id IN (\${idList})\`);
            await pm.execute(n, \`DELETE FROM Orders WHERE id IN (\${idList}) AND orderNumber LIKE ?\`, [likePrefix]);
            const [[lo]] = await pm.execute(n, \`SELECT COUNT(*) AS n FROM Orders WHERE id IN (\${idList}) OR orderNumber LIKE ?\`, [likePrefix]);
            const [[ll]] = await pm.query(n, \`SELECT COUNT(*) AS n FROM RecoveryLog WHERE order_id IN (\${idList})\`);
            if (Number(lo.n) > 0 || Number(ll.n) > 0) {
              throw new Error('Residual scoped rows remained on ' + n);
            }
          }
        }
        const [[alloc]] = await pm.execute('central', 'SELECT nextId FROM OrderIdAllocator WHERE name = ?', ['Orders']);
        console.log(JSON.stringify({ ok: true, cleaned: true, preserved: false, deletedIds: safeIds, nextId: Number(alloc.nextId) }));
      }
    } else {
      throw new Error('Unknown cmd: ' + payload.cmd);
    }
  } finally {
    await pm.close();
  }
})().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
`;

function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'allow-remote': { type: 'boolean', default: false },
      'ssh-host': { type: 'string', default: process.env.CCS_SSH_HOST || '' },
      'ssh-user': { type: 'string', default: 'root' },
      'runs-12': { type: 'string', default: '3' },
      'runs-34': { type: 'string', default: '4' },
    },
    strict: true,
  });
  if (!values['allow-remote']) {
    throw new Error('--allow-remote is required for real CCS Cloud outage testing.');
  }
  if (!values['ssh-host']) {
    throw new Error('--ssh-host (or CCS_SSH_HOST) is required for remote systemd control.');
  }
  const runs12 = Number(values['runs-12']);
  const runs34 = Number(values['runs-34']);
  if (!Number.isInteger(runs12) || runs12 < 1 || runs12 > 10) throw new Error('--runs-12 must be 1..10');
  if (!Number.isInteger(runs34) || runs34 < 1 || runs34 > 10) throw new Error('--runs-34 must be 1..10');
  return {
    sshHost: values['ssh-host'],
    sshUser: values['ssh-user'],
    runs12,
    runs34,
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function stamp() {
  return new Date().toISOString();
}

function sshTarget(opts, nodeKey) {
  return `${opts.sshUser}@${opts.sshHost}`;
}

function sshExec(opts, nodeKey, command) {
  return execFileSync(
    'ssh',
    ['-p', String(DEFAULT_SSH_PORTS[nodeKey]), sshTarget(opts, nodeKey), command],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();
}

function installRemoteHelper(opts) {
  const b64 = Buffer.from(REMOTE_HELPER_SOURCE, 'utf8').toString('base64');
  sshExec(
    opts,
    'central',
    `node -e "require('fs').writeFileSync('${REMOTE_HELPER_PATH}', Buffer.from('${b64}','base64'))"`
  );
}

function removeRemoteHelper(opts) {
  try {
    sshExec(opts, 'central', `rm -f ${REMOTE_HELPER_PATH}`);
  } catch {
    // ignore cleanup error
  }
}

function remoteHelper(opts, payload) {
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const out = sshExec(
    opts,
    'central',
    `APP_ENV_FILE=/etc/roadrunner/roadrunner.env NODE_ENV=development node ${REMOTE_HELPER_PATH} ${b64}`
  );
  return JSON.parse(out);
}

function spawnRemoteLockHold(opts, id, ms = 7500) {
  const b64 = Buffer.from(JSON.stringify({ cmd: 'hold_lock', id, ms }), 'utf8').toString('base64');
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', [
      '-p',
      String(DEFAULT_SSH_PORTS.central),
      sshTarget(opts, 'central'),
      `APP_ENV_FILE=/etc/roadrunner/roadrunner.env NODE_ENV=development node ${REMOTE_HELPER_PATH} ${b64}`,
    ]);
    let settled = false;
    let out = '';
    const donePromise = new Promise((resDone) => {
      child.on('exit', () => resDone(out));
    });
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      if (!settled && out.includes('LOCK_HELD:1')) {
        settled = true;
        resolve({ waitExit: donePromise, raw: () => out });
      }
    });
    child.stderr.on('data', (chunk) => {
      out += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (!settled) reject(err);
    });
    setTimeout(() => {
      if (!settled) reject(new Error(`Timed out waiting for remote GET_LOCK on order ${id}: ${out}`));
    }, 8000);
  });
}

function mysqlControl(opts, nodeKey, action) {
  const status = sshExec(opts, nodeKey, `systemctl ${action} mysql >/dev/null 2>&1; systemctl is-active mysql || true`);
  const expected = action === 'stop' ? 'inactive' : 'active';
  if (status !== expected) {
    throw new Error(`systemctl ${action} mysql on ${nodeKey} resulted in state "${status}" (expected "${expected}")`);
  }
  return status;
}

function mysqlStartAndReadBefore(opts, nodeKey, ids) {
  const b64 = Buffer.from(JSON.stringify({ cmd: 'snapshot', nodes: [nodeKey], logNodes: nodeKey === 'central' ? ['odd', 'even'] : ['central'], ids }), 'utf8').toString('base64');
  if (nodeKey === 'central') {
    const out = sshExec(
      opts,
      'central',
      `systemctl start mysql && APP_ENV_FILE=/etc/roadrunner/roadrunner.env NODE_ENV=development node ${REMOTE_HELPER_PATH} ${b64}`
    );
    return JSON.parse(out);
  }
  sshExec(opts, nodeKey, 'systemctl start mysql && systemctl is-active mysql');
  return remoteHelper(opts, { cmd: 'snapshot', nodes: [nodeKey], logNodes: ['central'], ids });
}

function apiErrCode(res) {
  if (!res || !res.body) return undefined;
  return (res.body.error && res.body.error.code) || res.body.code;
}

async function httpJson(url, options = {}) {
  const headers = { Connection: 'close', ...(options.headers || {}) };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const started = Date.now();
  const res = await fetch(url, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(options.timeoutMs || 15000),
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return {
    status: res.status,
    durationMs: Date.now() - started,
    headers: {
      readSource: res.headers.get('x-read-source'),
      readFreshness: res.headers.get('x-read-freshness'),
      readMissing: res.headers.get('x-read-missing'),
    },
    body,
  };
}

function sameFiveFields(a, b) {
  if (!a || !b) return a === b;
  return FIVE_FIELDS.every((k) => a[k] === b[k]);
}

async function createParityOrderViaApp(tagPrefix, wantFrag, ids, startIdx = 0) {
  for (let i = startIdx; i < startIdx + 6; i += 1) {
    const res = await httpJson(`${DEFAULT_APPS.central}/api/orders`, {
      method: 'POST',
      body: {
        orderNumber: `${tagPrefix}${i}`,
        userId: 100,
        deliveryDate: '2026-12-10',
        deliveryRiderId: 10,
      },
    });
    if (res.status !== 201 || !res.body || !res.body.order) {
      throw new Error(`POST /api/orders returned ${res.status}: ${JSON.stringify(res.body)}`);
    }
    ids.push(res.body.order.id);
    if (res.body.placement.fragmentNode === wantFrag) {
      return res;
    }
  }
  throw new Error(`Failed to allocate parity ${wantFrag}`);
}

function gitCommit() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function preserveFailedRunSnapshot(runId, payload, outDir = ISSUE23_DIR) {
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `failed_run_${runId}_${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n');
  return path.relative(REPO_ROOT, file);
}

function finalizeCloudRunCleanup({
  opts,
  runId,
  tag,
  ids,
  checks,
  reconciliationCompleted,
  unexpectedError,
  restorationOk,
  extra,
  trace,
  check,
  log,
  remoteHelperFn = remoteHelper,
  preserveDir = ISSUE23_DIR,
}) {
  const reconciled =
    reconciliationCompleted === true &&
    !unexpectedError &&
    checks.length > 0 &&
    checks.every((c) => c.pass);

  let cleanRes;
  try {
    cleanRes = remoteHelperFn(opts, {
      cmd: 'cleanup_verified',
      ids,
      runTag: tag,
      reconciled,
      restorationOk,
    });
  } catch (err) {
    cleanRes = { ok: false, cleaned: false, preserved: true, reason: `cleanup failed: ${err.message}` };
  }
  extra.cleanup = cleanRes;
  if (!cleanRes.ok) {
    const savedAt = preserveFailedRunSnapshot(
      runId,
      {
        preservedAt: stamp(),
        runId,
        runTag: tag,
        ids,
        restorationOk,
        reconciliationCompleted,
        reconciled,
        unexpectedError: unexpectedError
          ? { name: unexpectedError.name, code: unexpectedError.code || null, message: unexpectedError.message }
          : null,
        cleanRes,
        checks,
        trace,
        extra,
      },
      preserveDir
    );
    extra.preservedSnapshot = savedAt;
    check(
      'post-run restoration and scoped fixture cleanup verified',
      'reconciled, settled logs, and scoped fixtures removed',
      `${cleanRes.reason || 'cleanup did not run'} (snapshot: ${savedAt})`,
      false
    );
    return { ...cleanRes, preservedPath: savedAt };
  }
  log(`Cleanup completed (deletedIds=[${ids.join(', ')}], nextId=${cleanRes.nextId})`);
  return cleanRes;
}

async function runFr1Fr2Run(runNo, opts) {
  const deps = opts.deps || {};
  const _createParity = deps.createParityOrderViaApp || createParityOrderViaApp;
  const _remoteHelper = deps.remoteHelper || remoteHelper;
  const _mysqlControl = deps.mysqlControl || mysqlControl;
  const _mysqlStartAndReadBefore = deps.mysqlStartAndReadBefore || mysqlStartAndReadBefore;
  const _httpJson = deps.httpJson || httpJson;
  const _spawnLock = deps.spawnRemoteLockHold || spawnRemoteLockHold;
  const _sleep = deps.sleep || sleep;
  const preserveDir = deps.preserveDir || ISSUE23_DIR;

  const tag = `${FIXTURE_PREFIX}FR12-R${runNo}-${Date.now().toString(36)}-`;
  const ids = [];
  const checks = [];
  const trace = [];
  const log = (msg) => {
    const line = `[${stamp()}] ${msg}`;
    trace.push(line);
    console.log(line);
  };
  const check = (name, expected, actual, pass) => {
    checks.push({ name, expected, actual, pass: Boolean(pass) });
    log(`  [${pass ? 'PASS' : 'FAIL'}] ${name} | expected: ${expected} | actual: ${actual}`);
  };
  let centralDown = false;
  let restorationOk = true;
  let reconciliationCompleted = false;
  let unexpectedError = null;
  let cleanRes = null;
  const startedAt = stamp();
  let extra = {};

  try {
    log(`=== FR-1 / FR-2 Cloud Run ${runNo} started ===`);
    const oddCre = await _createParity(`${tag}O`, 'odd', ids, 0);
    const evenCre = await _createParity(`${tag}E`, 'even', ids, 10);
    const delCre = await _createParity(`${tag}D`, 'odd', ids, 20);
    const oddId = oddCre.body.order.id;
    const evenId = evenCre.body.order.id;
    const delId = delCre.body.order.id;

    const beforeOutage = _remoteHelper(opts, { cmd: 'snapshot', nodes: ['central', 'odd', 'even'], ids: [oddId, evenId, delId] });
    check(
      'pre-outage 5-field baseline equal across central and both fragments',
      'oddId=odd, evenId=even, delId=odd identical on central & home fragment',
      `oddEq=${sameFiveFields(beforeOutage.rows.central[oddId], beforeOutage.rows.odd[oddId])}, evenEq=${sameFiveFields(beforeOutage.rows.central[evenId], beforeOutage.rows.even[evenId])}`,
      sameFiveFields(beforeOutage.rows.central[oddId], beforeOutage.rows.odd[oddId]) &&
        sameFiveFields(beforeOutage.rows.central[evenId], beforeOutage.rows.even[evenId])
    );

    // Stop central MySQL on server0.
    centralDown = true;
    const stopStatus = _mysqlControl(opts, 'central', 'stop');
    log(`central mysql stopped -> systemd=${stopStatus}`);

    // Confirm central DB unreachable while odd/even apps stay up.
    const statusDuring = await _httpJson(`${DEFAULT_APPS.odd}/api/recovery/status`);
    const centralLogReach = statusDuring.body && statusDuring.body.logs.find((l) => l.logNode === 'central');
    check(
      'real outage injected: central unreachable while fragments stay operational',
      'HTTP 200 status, central.reachable=false, odd/even reachable=true',
      `HTTP ${statusDuring.status}, central=${centralLogReach && centralLogReach.reachable}`,
      statusDuring.status === 200 && centralLogReach && centralLogReach.reachable === false
    );

    // Overlapping concurrent updates on oddId (serialized on odd lock) + update on evenId via even app + delete via odd app.
    const overlap = _remoteHelper(opts, {
      cmd: 'overlap_update',
      nodeA: 'odd',
      nodeB: 'odd',
      id: oddId,
      patchA: { deliveryRiderId: 501 },
      patchB: { userId: 502 },
      holdMs: 400,
    });
    const evenHttpPatch = await _httpJson(`${DEFAULT_APPS.even}/api/orders/${evenId}`, {
      method: 'PATCH',
      body: { deliveryRiderId: 601 },
    });
    const oddHttpDel = await _httpJson(`${DEFAULT_APPS.odd}/api/orders/${delId}`, {
      method: 'DELETE',
    });

    check(
      'FR-1 overlapping fragment updates + even HTTP update + odd HTTP delete commit locally in degraded mode',
      'odd A/B degraded serialized >=300ms, even HTTP 200 degraded logged->central, del 200 logged->central',
      `overlap B wait=${overlap.rb.meta.lockWaitMs}ms replA=${overlap.ra.replication.status} replB=${overlap.rb.replication.status}/${overlap.rb.replication.code || ''}; evenHttp=${evenHttpPatch.status}/${evenHttpPatch.body.meta && evenHttpPatch.body.meta.writeNode}/${evenHttpPatch.body.recovery && evenHttpPatch.body.recovery.logged}; del=${oddHttpDel.status}/${oddHttpDel.body.recovery && oddHttpDel.body.recovery.logged}`,
      overlap.ra.meta.coordination.mode === 'degraded' &&
        overlap.rb.meta.lockWaitMs >= 300 &&
        overlap.rb.before.deliveryRiderId === 501 &&
        evenHttpPatch.status === 200 &&
        evenHttpPatch.body.meta.writeNode === 'even' &&
        evenHttpPatch.body.meta.coordination.mode === 'degraded' &&
        evenHttpPatch.body.replication.status !== 'applied' &&
        evenHttpPatch.body.recovery.logged === true &&
        evenHttpPatch.body.recovery.targetNode === 'central' &&
        oddHttpDel.status === 200 &&
        oddHttpDel.body.recovery.logged === true &&
        oddHttpDel.body.recovery.targetNode === 'central'
    );

    // Creates & orderNumber changes refused with 503 CENTRAL_UNAVAILABLE.
    const createDuring = await _httpJson(`${DEFAULT_APPS.odd}/api/orders`, {
      method: 'POST',
      body: { orderNumber: `${tag}CRE-FAIL`, userId: 1, deliveryDate: '2026-12-10', deliveryRiderId: 1 },
    });
    const renameDuring = await _httpJson(`${DEFAULT_APPS.even}/api/orders/${evenId}`, {
      method: 'PATCH',
      body: { orderNumber: `${tag}REN-FAIL` },
    });
    check(
      'FR-1 creates and orderNumber changes are refused cleanly (503 CENTRAL_UNAVAILABLE)',
      '503/503 CENTRAL_UNAVAILABLE',
      `create=${createDuring.status}/${apiErrCode(createDuring)}, rename=${renameDuring.status}/${apiErrCode(renameDuring)}`,
      createDuring.status === 503 &&
        apiErrCode(createDuring) === 'CENTRAL_UNAVAILABLE' &&
        renameDuring.status === 503 &&
        apiErrCode(renameDuring) === 'CENTRAL_UNAVAILABLE'
    );

    // Transaction rollback/abort check during central outage (zero Orders or RecoveryLog trace).
    const rollbackRes = _remoteHelper(opts, {
      cmd: 'rollback_test',
      nodeId: 'even',
      id: evenId,
      checkNodes: ['even'],
    });
    check(
      'FR-1 rolled-back fragment transaction writes nothing to Orders or RecoveryLog',
      'INJECTED_ROLLBACK, even rider remains 601, logs unchanged',
      `err=${rollbackRes.errorMsg}, evenRider=${rollbackRes.rows.even[evenId].deliveryRiderId}, logs=${rollbackRes.logsBeforeCount}->${rollbackRes.logsAfterCount}`,
      /INJECTED_ROLLBACK/.test(rollbackRes.errorMsg || '') &&
        rollbackRes.rows.even[evenId].deliveryRiderId === 601 &&
        rollbackRes.logsBeforeCount === rollbackRes.logsAfterCount
    );

    // Continued useful web-app reads + unverified freshness warnings during outage.
    const readOddApp = await _httpJson(`${DEFAULT_APPS.odd}/api/orders/${oddId}`);
    const readEvenApp = await _httpJson(`${DEFAULT_APPS.even}/api/orders/${evenId}`);
    const searchCentralApp = await _httpJson(`${DEFAULT_APPS.central}/api/orders?orderNumber=${encodeURIComponent(tag)}&limit=10`);
    check(
      'FR-1 web apps stay usable with accurate freshness warnings (unverified) during central outage',
      'odd/even/fragments return 200 with X-Read-Freshness=unverified and updated values',
      `odd(${readOddApp.status}/${readOddApp.headers.readSource}/${readOddApp.headers.readFreshness}), even(${readEvenApp.status}/${readEvenApp.headers.readSource}/${readEvenApp.headers.readFreshness}), centralSearch(${searchCentralApp.status}/${searchCentralApp.headers.readSource}/${searchCentralApp.headers.readFreshness})`,
      readOddApp.status === 200 &&
        readOddApp.headers.readSource === 'odd' &&
        readOddApp.headers.readFreshness === 'unverified' &&
        readOddApp.body.deliveryRiderId === 501 &&
        readOddApp.body.userId === 502 &&
        readEvenApp.status === 200 &&
        readEvenApp.headers.readSource === 'even' &&
        readEvenApp.headers.readFreshness === 'unverified' &&
        readEvenApp.body.deliveryRiderId === 601 &&
        searchCentralApp.status === 200 &&
        searchCentralApp.headers.readSource === 'fragments' &&
        searchCentralApp.headers.readFreshness === 'unverified'
    );

    const duringOutbox = _remoteHelper(opts, {
      cmd: 'snapshot',
      nodes: ['odd', 'even'],
      logNodes: ['odd', 'even'],
      ids: [oddId, evenId, delId],
    });
    const pendingDuring = duringOutbox.logs.filter((l) => l.status === 'pending' && l.targetNode === 'central');
    check(
      'FR-1 durable RecoveryLog outbox holds 4 pending missed writes on fragment nodes',
      '4 pending (2 odd updates + 1 odd delete + 1 even update)',
      `${pendingDuring.length} pending`,
      pendingDuring.length === 4
    );

    // Start central MySQL back up and read immediate pre-replay state!
    let preReplay;
    try {
      preReplay = _mysqlStartAndReadBefore(opts, 'central', [oddId, evenId, delId]);
      centralDown = false;
    } catch (restoreErr) {
      restorationOk = false;
      check('central MySQL restored and reachable', 'mysql active and readable', restoreErr.message, false);
      throw restoreErr;
    }
    const preOdd = preReplay.rows.central[oddId];
    const preEven = preReplay.rows.central[evenId];
    const preDel = preReplay.rows.central[delId];
    const autoCaught = preReplay.logs.every((l) => l.status === 'applied');
    check(
      'central restarted; pre-catch-up state observed cleanly',
      'central missed writes (rider=10, user=100, del=present) unless fast auto-loop ran',
      autoCaught
        ? 'auto-loop applied before read'
        : `odd(${preOdd.deliveryRiderId}/${preOdd.userId}), even(${preEven.deliveryRiderId}), del=${preDel !== null}`,
      autoCaught || (preOdd.deliveryRiderId === 10 && preOdd.userId === 100 && preEven.deliveryRiderId === 10 && preDel !== null)
    );

    // On Run 2 (if not already caught up by background loop), demonstrate real LOCK_TIMEOUT interruption -> resumption!
    let interruptionTrace = null;
    if (runNo === 2 && !autoCaught) {
      const hold = await _spawnLock(opts, evenId, 7500);
      const interruptedReplay = await _httpJson(`${DEFAULT_APPS.central}/api/recovery/replay?target=central`, { method: 'POST' });
      const r0 = interruptedReplay.body && interruptedReplay.body.results && interruptedReplay.body.results[0];
      const duringInterruptLogs = _remoteHelper(opts, { cmd: 'snapshot', nodes: ['central'], logNodes: ['odd', 'even'], ids: [evenId] });
      await hold.waitExit;
      const resumedReplay = await _httpJson(`${DEFAULT_APPS.central}/api/recovery/replay?target=central`, { method: 'POST' });
      const r1 = resumedReplay.body && resumedReplay.body.results && resumedReplay.body.results[0];
      interruptionTrace = { interrupted: r0, duringInterruptLogs: duringInterruptLogs.logs, resumed: r1 };
      check(
        'FR-2 recovery interruption (LOCK_TIMEOUT on evenId) preserves pending entry cleanly and resumes to completion',
        'interrupted stopped_on_error (failed=1, remaining>=1, attempts>=1) then resumed completed (failed=0, remaining=0)',
        `int=${r0.status}/failed=${r0.failed}/rem=${r0.remaining}/applied=${r0.applied}; resumed=${r1.status}/applied=${r1.applied}/failed=${r1.failed}/rem=${r1.remaining}`,
        r0 &&
          r0.status === 'stopped_on_error' &&
          r0.failed === 1 &&
          r0.remaining >= 1 &&
          duringInterruptLogs.logs.some((l) => l.attempts >= 1 && l.status === 'pending') &&
          r1 &&
          r1.status === 'completed' &&
          r1.failed === 0 &&
          r1.remaining === 0
      );
    } else {
      const replayRes = await _httpJson(`${DEFAULT_APPS.central}/api/recovery/replay?target=central`, { method: 'POST' });
      const s = replayRes.body && replayRes.body.results && replayRes.body.results[0];
      log(`FR-2 replay HTTP ${replayRes.status}: ${JSON.stringify(s)}`);
    }

    // Wait briefly if any background loop was finishing, then inspect final state across all 3 nodes.
    await _sleep(300);
    const afterAll = _remoteHelper(opts, { cmd: 'snapshot', nodes: ['central', 'odd', 'even'], logNodes: ['central', 'odd', 'even'], ids: [oddId, evenId, delId] });
    const afterHttpOdd = await _httpJson(`${DEFAULT_APPS.central}/api/orders/${oddId}`);
    const afterHttpEven = await _httpJson(`${DEFAULT_APPS.central}/api/orders/${evenId}`);
    check(
      'FR-2 all 5 fields equal on central & home fragments, wrong fragments empty, deleted order gone, aborted 9999 absent, freshness current',
      'odd=501/502, even=601, del=null, wrong=null, freshness=current',
      `oddEq=${sameFiveFields(afterAll.rows.central[oddId], afterAll.rows.odd[oddId])}, evenEq=${sameFiveFields(afterAll.rows.central[evenId], afterAll.rows.even[evenId])}, wrongNull=${afterAll.rows.even[oddId] === null && afterAll.rows.odd[evenId] === null}, delNull=${afterAll.rows.central[delId] === null && afterAll.rows.odd[delId] === null}, fresh=${afterHttpOdd.headers.readFreshness}/${afterHttpEven.headers.readFreshness}`,
      sameFiveFields(afterAll.rows.central[oddId], afterAll.rows.odd[oddId]) &&
        sameFiveFields(afterAll.rows.central[evenId], afterAll.rows.even[evenId]) &&
        afterAll.rows.central[oddId].deliveryRiderId === 501 &&
        afterAll.rows.central[oddId].userId === 502 &&
        afterAll.rows.central[evenId].deliveryRiderId === 601 &&
        afterAll.rows.even[oddId] === null &&
        afterAll.rows.odd[evenId] === null &&
        afterAll.rows.central[delId] === null &&
        afterAll.rows.odd[delId] === null &&
        afterHttpOdd.headers.readFreshness === 'current' &&
        afterHttpEven.headers.readFreshness === 'current'
    );

    const pendingAfter = afterAll.logs.filter((l) => l.status === 'pending' || l.status === 'skipped_stale');
    const appliedAfter = afterAll.logs.filter((l) => l.targetNode === 'central' && l.status === 'applied');
    check(
      'FR-2 complete outbox accounting: 0 pending, 0 skipped, all entries applied',
      '0 pending/skipped; >=4 applied',
      `unsettled=${pendingAfter.length}; applied=${appliedAfter.length}`,
      pendingAfter.length === 0 && appliedAfter.length >= 4
    );

    extra = {
      ids: { oddId, evenId, delId },
      beforeOutage: beforeOutage.rows,
      duringPendingOutbox: pendingDuring,
      preReplayRows: preReplay.rows,
      afterAllRows: afterAll.rows,
      afterAllLogs: afterAll.logs,
      interruptionTrace,
    };
    reconciliationCompleted = true;
  } catch (err) {
    unexpectedError = err;
    check(
      'experiment completed without unexpected exception',
      'no unexpected error',
      `${err.code || err.name || 'Error'}: ${err.message}`,
      false
    );
  } finally {
    if (centralDown) {
      try {
        _mysqlControl(opts, 'central', 'start');
        centralDown = false;
      } catch (e) {
        restorationOk = false;
        log(`!! emergency central mysql start failed: ${e.message}`);
      }
    }
    cleanRes = finalizeCloudRunCleanup({
      opts,
      runId: `FR12-CLOUD-RUN${runNo}`,
      tag,
      ids,
      checks,
      reconciliationCompleted,
      unexpectedError,
      restorationOk,
      extra,
      trace,
      check,
      log,
      remoteHelperFn: _remoteHelper,
      preserveDir,
    });
  }

  const passed =
    reconciliationCompleted &&
    !unexpectedError &&
    restorationOk &&
    Boolean(cleanRes && cleanRes.ok) &&
    checks.every((c) => c.pass);
  const finishedAt = stamp();
  const record = {
    runId: `FR12-CLOUD-RUN${runNo}`,
    cases: ['FR-1', 'FR-2'],
    target: 'cloud',
    runNo,
    startedAt,
    finishedAt,
    passed,
    checks,
    trace,
    extra,
  };
  if (unexpectedError) {
    unexpectedError.failedRecord = record;
    throw unexpectedError;
  }
  return record;
}

async function runFr3Fr4Run(runNo, opts) {
  const deps = opts.deps || {};
  const _createParity = deps.createParityOrderViaApp || createParityOrderViaApp;
  const _remoteHelper = deps.remoteHelper || remoteHelper;
  const _mysqlControl = deps.mysqlControl || mysqlControl;
  const _mysqlStartAndReadBefore = deps.mysqlStartAndReadBefore || mysqlStartAndReadBefore;
  const _httpJson = deps.httpJson || httpJson;
  const _spawnLock = deps.spawnRemoteLockHold || spawnRemoteLockHold;
  const _sleep = deps.sleep || sleep;
  const preserveDir = deps.preserveDir || ISSUE23_DIR;

  const frag = runNo % 2 === 1 ? 'odd' : 'even';
  const wrongFrag = frag === 'odd' ? 'even' : 'odd';
  const fragApp = DEFAULT_APPS[frag];
  const tag = `${FIXTURE_PREFIX}FR34-R${runNo}-${Date.now().toString(36)}-`;
  const ids = [];
  const checks = [];
  const trace = [];
  const log = (msg) => {
    const line = `[${stamp()}] ${msg}`;
    trace.push(line);
    console.log(line);
  };
  const check = (name, expected, actual, pass) => {
    checks.push({ name, expected, actual, pass: Boolean(pass) });
    log(`  [${pass ? 'PASS' : 'FAIL'}] ${name} | expected: ${expected} | actual: ${actual}`);
  };
  let fragDown = false;
  let restorationOk = true;
  let reconciliationCompleted = false;
  let unexpectedError = null;
  let cleanRes = null;
  const startedAt = stamp();
  let extra = {};

  try {
    log(`=== FR-3 / FR-4 Cloud Run ${runNo} (fragment=${frag}) started ===`);
    const updCre = await _createParity(`${tag}U`, frag, ids, 0);
    const delCre = await _createParity(`${tag}D`, frag, ids, 10);
    const updId = updCre.body.order.id;
    const delId = delCre.body.order.id;

    const beforeOutage = _remoteHelper(opts, { cmd: 'snapshot', nodes: ['central', frag], ids: [updId, delId] });
    check(
      `pre-outage 5-field baseline equal across central and ${frag}`,
      'updId and delId identical on central & home fragment',
      `updEq=${sameFiveFields(beforeOutage.rows.central[updId], beforeOutage.rows[frag][updId])}, delEq=${sameFiveFields(beforeOutage.rows.central[delId], beforeOutage.rows[frag][delId])}`,
      sameFiveFields(beforeOutage.rows.central[updId], beforeOutage.rows[frag][updId]) &&
        sameFiveFields(beforeOutage.rows.central[delId], beforeOutage.rows[frag][delId])
    );

    // Stop target fragment MySQL.
    fragDown = true;
    const stopStatus = _mysqlControl(opts, frag, 'stop');
    log(`${frag} mysql stopped -> systemd=${stopStatus}`);

    const statusDuring = await _httpJson(`${DEFAULT_APPS.central}/api/recovery/status`);
    const downLogNode = statusDuring.body && statusDuring.body.logs.find((l) => l.logNode === frag);
    check(
      `real outage injected: ${frag} unreachable while central & apps stay operational`,
      `HTTP 200 status, ${frag}.reachable=false`,
      `HTTP ${statusDuring.status}, ${frag}=${downLogNode && downLogNode.reachable}`,
      statusDuring.status === 200 && downLogNode && downLogNode.reachable === false
    );

    // FR-3 INSERT targeting the down fragment parity via live HTTP POST on central.
    const insRes = await _createParity(`${tag}I`, frag, ids, 20);
    const insId = insRes.body.order.id;
    check(
      `FR-3 live HTTP INSERT targeting down ${frag} commits on central, reports failed propagation & logs missed insert`,
      `201 writeNode=central replication!=applied recovery.logged=true->${frag}`,
      `HTTP ${insRes.status} id=${insId} writeNode=${insRes.body.meta.writeNode} repl=${insRes.body.replication.status} logged=${insRes.body.recovery && insRes.body.recovery.logged}->${insRes.body.recovery && insRes.body.recovery.targetNode}`,
      insRes.status === 201 &&
        insRes.body.meta.writeNode === 'central' &&
        insRes.body.replication.status !== 'applied' &&
        insRes.body.recovery &&
        insRes.body.recovery.logged === true &&
        insRes.body.recovery.targetNode === frag
    );

    // FR-3 live HTTP FAILOVER PATCH sent through the DOWN fragment's own web app + overlapping concurrent writer + FAILOVER DELETE!
    const failoverUpd = await _httpJson(`${fragApp}/api/orders/${updId}`, {
      method: 'PATCH',
      body: { deliveryRiderId: 701 },
    });
    const overlap = _remoteHelper(opts, {
      cmd: 'overlap_update',
      nodeA: frag,
      nodeB: 'central',
      id: updId,
      patchA: { deliveryRiderId: 703 },
      patchB: { userId: 704 },
      holdMs: 400,
    });
    const failoverDel = await _httpJson(`${fragApp}/api/orders/${delId}`, {
      method: 'DELETE',
    });
    check(
      `FR-3 failover UPDATE & DELETE through ${frag} app + overlapping central writes succeed on central and queue behind pending outbox`,
      `failover=true writeNode=central; overlap wait>=300ms QUEUED_BEHIND_PENDING; del failover=true logged->${frag}`,
      `upd=${failoverUpd.status}/${failoverUpd.body.meta.failover}/${failoverUpd.body.meta.writeNode}; overlapB wait=${overlap.rb.meta.lockWaitMs}ms repl=${overlap.rb.replication.status}/${overlap.rb.replication.code || ''}; del=${failoverDel.status}/${failoverDel.body.meta.failover}/${failoverDel.body.recovery && failoverDel.body.recovery.logged}`,
      failoverUpd.status === 200 &&
        failoverUpd.body.meta.failover === true &&
        failoverUpd.body.meta.writeNode === 'central' &&
        failoverUpd.body.recovery.logged === true &&
        overlap.rb.meta.lockWaitMs >= 300 &&
        overlap.rb.before.deliveryRiderId === 703 &&
        failoverDel.status === 200 &&
        failoverDel.body.meta.failover === true &&
        failoverDel.body.recovery.logged === true &&
        failoverDel.body.recovery.targetNode === frag
    );

    // Aborted / rolled-back write check during fragment outage.
    const dupErr = await _httpJson(`${DEFAULT_APPS.central}/api/orders`, {
      method: 'POST',
      body: { orderNumber: `${tag}I20`, userId: 1, deliveryDate: '2026-12-10', deliveryRiderId: 1 },
    });
    const rollbackRes = _remoteHelper(opts, {
      cmd: 'rollback_test',
      nodeId: 'central',
      id: updId,
      checkNodes: ['central'],
    });
    check(
      'FR-3 duplicate create (409) & rolled-back write leave no 9999 row or extra outbox entry',
      'dup 409 CONFLICT, rollback INJECTED_ROLLBACK, rider stays 703 user 704, logs unchanged',
      `dup=${dupErr.status}/${apiErrCode(dupErr)}; rb=${rollbackRes.errorMsg}; rider=${rollbackRes.rows.central[updId].deliveryRiderId}; logs=${rollbackRes.logsBeforeCount}->${rollbackRes.logsAfterCount}`,
      dupErr.status === 409 &&
        /INJECTED_ROLLBACK/.test(rollbackRes.errorMsg || '') &&
        rollbackRes.rows.central[updId].deliveryRiderId === 703 &&
        rollbackRes.rows.central[updId].userId === 704 &&
        rollbackRes.logsBeforeCount === rollbackRes.logsAfterCount
    );

    // Live HTTP reads from down fragment app & central serve central row with X-Read-Freshness=unverified
    // (because catchUpStatus(['central']) cannot verify the down fragment's own outbox while it is unreachable).
    const readFromDownApp = await _httpJson(`${fragApp}/api/orders/${updId}`);
    const readInsFromCentral = await _httpJson(`${DEFAULT_APPS.central}/api/orders/${insId}`);
    check(
      `FR-3 reads stay available via central with X-Read-Freshness=unverified while ${frag} outbox is unreachable`,
      'HTTP 200, X-Read-Source=central, X-Read-Freshness=unverified, rider=703 user=704',
      `downApp(${readFromDownApp.status}/${readFromDownApp.headers.readSource}/${readFromDownApp.headers.readFreshness}), ins(${readInsFromCentral.status}/${readInsFromCentral.headers.readSource}/${readInsFromCentral.headers.readFreshness})`,
      readFromDownApp.status === 200 &&
        readFromDownApp.headers.readSource === 'central' &&
        readFromDownApp.headers.readFreshness === 'unverified' &&
        readFromDownApp.body.deliveryRiderId === 703 &&
        readFromDownApp.body.userId === 704 &&
        readInsFromCentral.status === 200 &&
        readInsFromCentral.headers.readSource === 'central' &&
        readInsFromCentral.headers.readFreshness === 'unverified'
    );

    const duringOutbox = _remoteHelper(opts, { cmd: 'snapshot', nodes: ['central'], logNodes: ['central'], ids: [insId, updId, delId] });
    const pendingDuring = duringOutbox.logs.filter((l) => l.status === 'pending' && l.targetNode === frag);
    check(
      `FR-3 central RecoveryLog durably holds insert, updates, and delete targeting ${frag}`,
      `>= 5 pending entries targeting ${frag}`,
      `${pendingDuring.length} pending`,
      pendingDuring.length >= 5
    );

    // For runs 2 & 3, pre-hold GET_LOCK on updId on central BEFORE starting fragment MySQL so replay deterministically hits interruption!
    let lockHold = null;
    if (runNo === 2 || runNo === 3) {
      lockHold = await _spawnLock(opts, updId, 8000);
    }

    let preReplay;
    try {
      preReplay = _mysqlStartAndReadBefore(opts, frag, [insId, updId, delId]);
      fragDown = false;
    } catch (restoreErr) {
      restorationOk = false;
      check(`${frag} MySQL restored and reachable`, 'mysql active and readable', restoreErr.message, false);
      throw restoreErr;
    }
    const preIns = preReplay.rows[frag][insId];
    const preUpd = preReplay.rows[frag][updId];
    const preDel = preReplay.rows[frag][delId];
    const preInsPending = preReplay.logs.some((l) => l.id === insId && l.status === 'pending');
    const preUpdPending = preReplay.logs.some((l) => l.id === updId && l.status === 'pending');
    const preDelPending = preReplay.logs.some((l) => l.id === delId && l.status === 'pending');
    const autoLoopHitBeforeSnapshot = !preInsPending || !preUpdPending || !preDelPending;
    check(
      `${frag} restarted; pre-catch-up state observed`,
      'pending outbox entries correspond to unapplied fragment rows (or documented periodic auto-loop catch-up)',
      `pending(ins/upd/del)=${preInsPending}/${preUpdPending}/${preDelPending}, preRows(ins=${preIns !== null}, updRider=${preUpd && preUpd.deliveryRiderId}, del=${preDel !== null}), autoLoopPartial=${autoLoopHitBeforeSnapshot}`,
      (!preInsPending || preIns === null) &&
        (!preUpdPending || (preUpd && preUpd.deliveryRiderId === 10)) &&
        (!preDelPending || preDel !== null)
    );

    let interruptionTrace = null;
    if (lockHold) {
      const interruptedReplay = await _httpJson(`${DEFAULT_APPS.central}/api/recovery/replay?target=${frag}`, { method: 'POST' });
      const r0 = interruptedReplay.body && interruptedReplay.body.results && interruptedReplay.body.results[0];
      const duringInterruptLogs = _remoteHelper(opts, { cmd: 'snapshot', nodes: ['central'], logNodes: ['central'], ids: [insId, updId, delId] });
      await lockHold.waitExit;
      const resumedReplay = await _httpJson(`${DEFAULT_APPS.central}/api/recovery/replay?target=${frag}`, { method: 'POST' });
      const r1 = resumedReplay.body && resumedReplay.body.results && resumedReplay.body.results[0];
      interruptionTrace = { interrupted: r0, duringInterruptLogs: duringInterruptLogs.logs, resumed: r1 };
      check(
        `FR-4 recovery interruption (LOCK_TIMEOUT on ${updId}) stops safely, keeps remaining pending, and resumes to completion`,
        'stopped_on_error (failed=1, remaining>=1, attempts>=1) then completed (failed=0, remaining=0)',
        `int=${r0.status}/failed=${r0.failed}/rem=${r0.remaining}/applied=${r0.applied}; resumed=${r1.status}/applied=${r1.applied}/failed=${r1.failed}/rem=${r1.remaining}`,
        r0 &&
          r0.status === 'stopped_on_error' &&
          r0.failed === 1 &&
          r0.remaining >= 1 &&
          duringInterruptLogs.logs.some((l) => l.id === updId && l.attempts >= 1 && l.status === 'pending') &&
          r1 &&
          r1.status === 'completed' &&
          r1.failed === 0 &&
          r1.remaining === 0
      );
    } else {
      const replayRes = await _httpJson(`${DEFAULT_APPS.central}/api/recovery/replay?target=${frag}`, { method: 'POST' });
      const s = replayRes.body && replayRes.body.results && replayRes.body.results[0];
      log(`FR-4 replay HTTP ${replayRes.status}: ${JSON.stringify(s)}`);
    }

    await _sleep(300);
    const afterAll = _remoteHelper(opts, { cmd: 'snapshot', nodes: ['central', 'odd', 'even'], logNodes: ['central', 'odd', 'even'], ids: [insId, updId, delId] });
    const afterHttpUpd = await _httpJson(`${fragApp}/api/orders/${updId}`);
    const afterHttpIns = await _httpJson(`${DEFAULT_APPS.central}/api/orders/${insId}`);
    check(
      `FR-4 ${frag} caught up: 5-field parity for insert & update, wrong fragment empty, deleted absent, aborted absent, freshness current`,
      'central == fragment on ins & upd, wrong=null, del=null, freshness=current',
      `insEq=${sameFiveFields(afterAll.rows.central[insId], afterAll.rows[frag][insId])}, updEq=${sameFiveFields(afterAll.rows.central[updId], afterAll.rows[frag][updId])}, wrongNull=${afterAll.rows[wrongFrag][insId] === null && afterAll.rows[wrongFrag][updId] === null}, delNull=${afterAll.rows.central[delId] === null && afterAll.rows[frag][delId] === null}, fresh=${afterHttpUpd.headers.readFreshness}/${afterHttpIns.headers.readFreshness}`,
      sameFiveFields(afterAll.rows.central[insId], afterAll.rows[frag][insId]) &&
        sameFiveFields(afterAll.rows.central[updId], afterAll.rows[frag][updId]) &&
        afterAll.rows[frag][updId].deliveryRiderId === 703 &&
        afterAll.rows[frag][updId].userId === 704 &&
        afterAll.rows[wrongFrag][insId] === null &&
        afterAll.rows[wrongFrag][updId] === null &&
        afterAll.rows.central[delId] === null &&
        afterAll.rows[frag][delId] === null &&
        afterHttpUpd.headers.readFreshness === 'current' &&
        afterHttpIns.headers.readFreshness === 'current'
    );

    const unsettled = afterAll.logs.filter((l) => l.status === 'pending' || l.status === 'skipped_stale');
    const applied = afterAll.logs.filter((l) => l.targetNode === frag && l.status === 'applied');
    check(
      `FR-4 complete outbox accounting for ${frag}: 0 pending, 0 skipped, all entries applied`,
      '0 pending/skipped; >=5 applied',
      `unsettled=${unsettled.length}; applied=${applied.length}`,
      unsettled.length === 0 && applied.length >= 5
    );

    extra = {
      fragment: frag,
      ids: { insId, updId, delId },
      beforeOutage: beforeOutage.rows,
      duringPendingOutbox: pendingDuring,
      preReplayRows: preReplay.rows,
      afterAllRows: afterAll.rows,
      afterAllLogs: afterAll.logs,
      interruptionTrace,
    };
    reconciliationCompleted = true;
  } catch (err) {
    unexpectedError = err;
    check(
      'experiment completed without unexpected exception',
      'no unexpected error',
      `${err.code || err.name || 'Error'}: ${err.message}`,
      false
    );
  } finally {
    if (fragDown) {
      try {
        _mysqlControl(opts, frag, 'start');
        fragDown = false;
      } catch (e) {
        restorationOk = false;
        log(`!! emergency ${frag} mysql start failed: ${e.message}`);
      }
    }
    cleanRes = finalizeCloudRunCleanup({
      opts,
      runId: `FR34-CLOUD-RUN${runNo}`,
      tag,
      ids,
      checks,
      reconciliationCompleted,
      unexpectedError,
      restorationOk,
      extra,
      trace,
      check,
      log,
      remoteHelperFn: _remoteHelper,
      preserveDir,
    });
  }

  const passed =
    reconciliationCompleted &&
    !unexpectedError &&
    restorationOk &&
    Boolean(cleanRes && cleanRes.ok) &&
    checks.every((c) => c.pass);
  const finishedAt = stamp();
  const record = {
    runId: `FR34-CLOUD-RUN${runNo}`,
    cases: ['FR-3', 'FR-4'],
    fragment: frag,
    target: 'cloud',
    runNo,
    startedAt,
    finishedAt,
    passed,
    checks,
    trace,
    extra,
  };
  if (unexpectedError) {
    unexpectedError.failedRecord = record;
    throw unexpectedError;
  }
  return record;
}

function writeTextRecord(record, deployedCommit) {
  fs.mkdirSync(RECOVERY_DIR, { recursive: true });
  const is12 = record.cases.includes('FR-1');
  const file = is12
    ? path.join(RECOVERY_DIR, `fr1_fr2_cloud_run${record.runNo}.txt`)
    : path.join(RECOVERY_DIR, `fr3_fr4_cloud_run${record.runNo}.txt`);
  const lines = [
    `# Recovery test ${record.cases.join(' / ')} — Run ${record.runNo} (CLOUD, CCS Cloud 3-VM deployment)`,
    `# Run ID: ${record.runId} | Harness commit: ${gitCommit()} | Deployed app commit: ${deployedCommit}${record.fragment ? ` | Fragment: ${record.fragment}` : ''}`,
    `# Started: ${record.startedAt} | Finished: ${record.finishedAt} | Outage: real systemd systemctl stop/start mysql`,
    '# Redaction: no hostnames or credentials are printed.',
    `# Result: ${record.passed ? 'PASS' : 'FAIL'} (${record.checks.filter((c) => c.pass).length}/${record.checks.length} checks)`,
    '',
    '## Checks (expected vs actual)',
    ...record.checks.map((c) => `- [${c.pass ? 'PASS' : 'FAIL'}] ${c.name}\n    expected: ${c.expected}\n    actual:   ${c.actual}`),
    '',
    '## Trace',
    ...record.trace,
    '',
  ];
  fs.writeFileSync(file, lines.join('\n'));
  return path.relative(REPO_ROOT, file);
}

async function main() {
  const opts = parseOptions(process.argv.slice(2));
  installRemoteHelper(opts);
  const records = [];
  const rawTranscript = [];
  let deployedCommit = 'unknown';

  try {
    deployedCommit = sshExec(opts, 'central', 'git -C /opt/road-runner-oltp rev-parse --short HEAD');
    console.log(`CCS Cloud deployed commit verified on server0: ${deployedCommit}`);

    for (let r = 1; r <= opts.runs12; r += 1) {
      let rec;
      try {
        rec = await runFr1Fr2Run(r, opts);
      } catch (err) {
        rec = err.failedRecord || { runId: `FR12-CLOUD-RUN${r}`, cases: ['FR-1', 'FR-2'], target: 'cloud', runNo: r, passed: false, checks: [], trace: [err.message], extra: {} };
        process.exitCode = 1;
      }
      records.push(rec);
      const written = writeTextRecord(rec, deployedCommit);
      rawTranscript.push(...rec.trace, `-> wrote ${written}`);
    }

    for (let r = 1; r <= opts.runs34; r += 1) {
      let rec;
      try {
        rec = await runFr3Fr4Run(r, opts);
      } catch (err) {
        rec = err.failedRecord || { runId: `FR34-CLOUD-RUN${r}`, cases: ['FR-3', 'FR-4'], target: 'cloud', runNo: r, passed: false, checks: [], trace: [err.message], extra: {} };
        process.exitCode = 1;
      }
      records.push(rec);
      const written = writeTextRecord(rec, deployedCommit);
      rawTranscript.push(...rec.trace, `-> wrote ${written}`);
    }
  } finally {
    for (const nodeKey of ['central', 'odd', 'even']) {
      try {
        mysqlControl(opts, nodeKey, 'start');
      } catch {
        // ignore if already running
      }
    }
    removeRemoteHelper(opts);
  }

  fs.mkdirSync(ISSUE23_DIR, { recursive: true });
  const caseCounts = { 'FR-1': 0, 'FR-2': 0, 'FR-3': 0, 'FR-4': 0 };
  for (const r of records) {
    if (r.passed) {
      for (const c of r.cases) caseCounts[c] += 1;
    }
  }
  fs.writeFileSync(
    path.join(ISSUE23_DIR, 'recovery_cloud_records.json'),
    JSON.stringify(
      {
        generatedAt: stamp(),
        target: 'cloud',
        harnessCommit: gitCommit(),
        deployedAppCommit: deployedCommit,
        outageMethod: 'systemctl stop/start mysql across server0 (central), server1 (odd), server2 (even)',
        casePassCounts: caseCounts,
        totalCaseRecords: Object.values(caseCounts).reduce((a, b) => a + b, 0),
        allPassed: records.every((r) => r.passed),
        records,
      },
      null,
      2
    ) + '\n'
  );
  fs.writeFileSync(path.join(ISSUE23_DIR, 'cloud_recovery_raw_log.txt'), rawTranscript.join('\n') + '\n');

  const allOk = records.every((r) => r.passed);
  console.log(JSON.stringify({ allPassed: allOk, casePassCounts: caseCounts }));
  if (!allOk) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`cloud-recovery: ${err.stack || err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { parseOptions, finalizeCloudRunCleanup, runFr1Fr2Run, runFr3Fr4Run };
