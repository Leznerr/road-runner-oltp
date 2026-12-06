#!/usr/bin/env node
'use strict';

/**
 * Read-only evidence after a Case 3 run and its cleanup:
 *
 *   npm run test:concurrency:postcheck -- [--target cloud --allow-remote] [--apps] [--output-name NAME]
 *
 * Checks that every node's Orders rows sit on the right fragment, that central and each
 * fragment hold identical rows (count + CRC32 checksum of all five fields per parity),
 * that no MCO2-TEST- fixture is left, that the OrderIdAllocator is ahead of every id,
 * that the RecoveryLog has nothing unsettled, and (with --apps) that each app's /health
 * answers with its own nodeId. No host names or URLs are written.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { loadConfig } = require('../../src/config');
const { createPoolManager } = require('../../src/db');
const { createRecoveryManager } = require('../../src/recovery');
const { FIXTURE_PREFIX } = require('./fixtures');
const { OUTPUT_DIR, markdownTable } = require('./report');
const { assertAuthorizedTarget, summarizeRecoveryStatus } = require('./run');
const { resolveAppUrls } = require('./http-writes');

const NODES = Object.freeze(['central', 'odd', 'even']);
const ROW_CHECKSUM =
  "BIT_XOR(CRC32(CONCAT_WS('|', id, orderNumber, userId, DATE_FORMAT(deliveryDate, '%Y-%m-%d'), deliveryRiderId)))";

function parsePostcheckOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      target: { type: 'string', default: 'local' },
      'allow-remote': { type: 'boolean', default: false },
      apps: { type: 'boolean', default: false },
      'output-name': { type: 'string', default: '' },
    },
    strict: true,
  });
  if (!['local', 'cloud'].includes(values.target)) throw new Error('--target must be local or cloud');
  if (values['output-name'] && !/^[a-z0-9_]{1,60}$/.test(values['output-name'])) {
    throw new Error('--output-name must be 1..60 of a-z, 0-9 and _');
  }
  return {
    target: values.target,
    allowRemote: values['allow-remote'],
    apps: values.apps,
    outputName: values['output-name'] || `case3_${values.target}_postcheck`,
  };
}

/** Turns the raw readings into named pass/fail checks. */
function judgePostcheck({ fragments, central, leftovers, allocator, recovery, health }) {
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass, detail });
  for (const node of ['odd', 'even']) {
    const frag = fragments[node];
    const home = central[node];
    add(`${node} fragment holds only ${node} ids`, frag.wrongParity === 0, `${frag.wrongParity} wrong-parity rows`);
    add(
      `central ${node} rows = ${node} fragment rows (all five fields)`,
      frag.count === home.count && String(frag.checksum) === String(home.checksum),
      `central ${home.count} rows / checksum ${home.checksum}; ${node} ${frag.count} rows / checksum ${frag.checksum}`
    );
  }
  add('no test fixtures left', NODES.every((n) => leftovers[n] === 0), NODES.map((n) => `${n} ${leftovers[n]}`).join(', '));
  add(
    'OrderIdAllocator ahead of every id',
    allocator.nextId !== null && allocator.nextId > allocator.maxId,
    `nextId ${allocator.nextId}, max id ${allocator.maxId}`
  );
  add(
    'RecoveryLog settled',
    !recovery.hasFailure,
    `${recovery.pendingOrFailed} unsettled, ${recovery.unresolvedConflicts} unresolved conflicts, ` +
      `${recovery.unreachableLogs.length} unreachable logs, ${recovery.catchingUpNodes.length} catching up`
  );
  for (const h of health || []) {
    add(`${h.node} app healthy`, h.status === 'healthy' && h.nodeId === h.node, `status ${h.status}, nodeId ${h.nodeId}`);
  }
  return { checks, pass: checks.every((c) => c.pass) };
}

async function readNodes(poolManager) {
  const central = { odd: { count: 0, checksum: '0' }, even: { count: 0, checksum: '0' } };
  const fragments = {};
  const counts = {};
  const leftovers = {};
  for (const node of NODES) {
    const [[total]] = await poolManager.execute(node, 'SELECT COUNT(*) AS n FROM Orders', []);
    counts[node] = Number(total.n);
    const [[left]] = await poolManager.execute(node, 'SELECT COUNT(*) AS n FROM Orders WHERE orderNumber LIKE ?', [`${FIXTURE_PREFIX}%`]);
    leftovers[node] = Number(left.n);
  }
  const [byParity] = await poolManager.execute(
    'central',
    `SELECT MOD(id, 2) AS parity, COUNT(*) AS n, ${ROW_CHECKSUM} AS x FROM Orders GROUP BY MOD(id, 2)`,
    []
  );
  for (const r of byParity) central[Number(r.parity) === 1 ? 'odd' : 'even'] = { count: Number(r.n), checksum: String(r.x) };
  for (const [node, parity] of [['odd', 1], ['even', 0]]) {
    const [[r]] = await poolManager.execute(
      node,
      `SELECT COUNT(*) AS n, COALESCE(${ROW_CHECKSUM}, 0) AS x, COALESCE(SUM(MOD(id, 2) <> ?), 0) AS wrong FROM Orders`,
      [parity]
    );
    fragments[node] = { count: Number(r.n), checksum: String(r.x), wrongParity: Number(r.wrong) };
  }
  const [[alloc]] = await poolManager.execute(
    'central',
    "SELECT (SELECT nextId FROM OrderIdAllocator WHERE name = 'Orders') AS nextId, (SELECT COALESCE(MAX(id), 0) FROM Orders) AS maxId",
    []
  );
  const allocator = { nextId: alloc.nextId === null ? null : Number(alloc.nextId), maxId: Number(alloc.maxId) };
  return { counts, fragments, central, leftovers, allocator };
}

async function readHealth(options) {
  const urls = resolveAppUrls(process.env, options);
  const health = [];
  for (const node of NODES) {
    try {
      const res = await fetch(`${urls[node]}/health`, { signal: AbortSignal.timeout(10000) });
      const body = await res.json();
      health.push({ node, status: body.status || `HTTP ${res.status}`, nodeId: body.application ? body.application.nodeId : null });
    } catch (err) {
      health.push({ node, status: `unreachable (${err.name})`, nodeId: null });
    }
  }
  return health;
}

function writePostcheck(outputName, result) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const base = path.join(OUTPUT_DIR, outputName);
  fs.writeFileSync(`${base}.json`, JSON.stringify(result, null, 2) + '\n');
  fs.writeFileSync(
    `${base}.md`,
    [
      `# Post-run integrity check (${result.target})`,
      '',
      `Checked ${result.checkedAt}, read-only, on fresh connections. Harness commit \`${result.harnessCommit || 'unknown'}\`.`,
      `Orders rows: ${NODES.map((n) => `${n} ${result.counts[n]}`).join(', ')}.`,
      `${result.checks.filter((c) => c.pass).length}/${result.checks.length} checks passed.`,
      '',
      markdownTable(['Check', 'Result', 'Detail'], result.checks.map((c) => [c.name, c.pass ? 'Pass' : 'Fail', c.detail])),
      '',
    ].join('\n')
  );
  return `${base}.md`;
}

function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

async function postcheck(options) {
  const config = loadConfig();
  assertAuthorizedTarget(config, options);
  const poolManager = createPoolManager(config);
  try {
    const readings = await readNodes(poolManager);
    const recoveryManager = createRecoveryManager({ config, poolManager, logger: { log: () => {}, error: () => {} } });
    const status = await recoveryManager.getStatus();
    const catchUp = typeof recoveryManager.catchUpStatus === 'function' ? await recoveryManager.catchUpStatus(NODES) : null;
    const recovery = summarizeRecoveryStatus(status, catchUp);
    const health = options.apps ? await readHealth(options) : null;
    const judged = judgePostcheck({ ...readings, recovery, health });
    const result = { target: options.target, checkedAt: new Date().toISOString(), harnessCommit: gitHead(), ...readings, recovery, health, ...judged };
    const markdownPath = writePostcheck(options.outputName, result);
    console.log(`${judged.checks.filter((c) => c.pass).length}/${judged.checks.length} checks passed; written to ${markdownPath}`);
    for (const c of judged.checks.filter((x) => !x.pass)) console.log(`FAIL ${c.name}: ${c.detail}`);
    if (!judged.pass) process.exitCode = 1;
  } finally {
    await poolManager.close();
  }
}

if (require.main === module) {
  let options;
  try {
    options = parsePostcheckOptions(process.argv.slice(2));
  } catch (err) {
    console.error(`Usage error: ${err.message}`);
    process.exit(2);
  }
  postcheck(options).catch((err) => {
    console.error(`Post-check failed: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { parsePostcheckOptions, judgePostcheck };
