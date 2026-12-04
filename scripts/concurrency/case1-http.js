#!/usr/bin/env node
'use strict';

/**
 * Issue #20 (#MCO2-09) Case 1 HTTP runner against the three live deployed app instances.
 * Performs strictly read-only overlapping GET requests across central, odd, and even apps
 * (so it safely executes in NODE_ENV=production without modifying Orders data).
 */

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { parseArgs } = require('node:util');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUT_DIR = path.join(REPO_ROOT, 'validation', 'concurrency');
const NODE_KEYS = Object.freeze(['central', 'odd', 'even']);
const DEFAULT_TIMEOUT_MS = 10000;

function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      target: { type: 'string', default: 'local' },
      repeat: { type: 'string', default: '5' },
      'timeout-ms': { type: 'string', default: String(DEFAULT_TIMEOUT_MS) },
      'central-url': { type: 'string', default: 'http://127.0.0.1:3001' },
      'odd-url': { type: 'string', default: 'http://127.0.0.1:3002' },
      'even-url': { type: 'string', default: 'http://127.0.0.1:3003' },
      'odd-id': { type: 'string', default: '1' },
      'even-id': { type: 'string', default: '2' },
    },
    strict: true,
  });
  if (!['local', 'cloud'].includes(values.target)) throw new Error('--target must be local or cloud');
  const repeat = Number.parseInt(values.repeat, 10);
  if (!Number.isSafeInteger(repeat) || repeat < 1 || repeat > 100) throw new Error('--repeat must be 1..100');
  const timeoutMs = Number.parseInt(values['timeout-ms'], 10);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 60000) {
    throw new Error('--timeout-ms must be 500..60000');
  }
  const oddId = Number.parseInt(values['odd-id'], 10);
  const evenId = Number.parseInt(values['even-id'], 10);
  if (!Number.isSafeInteger(oddId) || oddId % 2 !== 1) throw new Error('--odd-id must be a positive odd integer');
  if (!Number.isSafeInteger(evenId) || evenId % 2 !== 0 || evenId < 2) throw new Error('--even-id must be a positive even integer');

  const urls = {
    central: new URL(values['central-url']).origin,
    odd: new URL(values['odd-url']).origin,
    even: new URL(values['even-url']).origin,
  };
  if (new Set(Object.values(urls)).size !== NODE_KEYS.length) {
    throw new Error('Case 1 HTTP verification requires three distinct application endpoints (central, odd, even)');
  }
  return { target: values.target, repeat, timeoutMs, urls, oddId, evenId };
}

function gitCommit() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function validateHealthIdentities(urls, healthByNode) {
  if (new Set(Object.values(urls)).size !== NODE_KEYS.length) {
    throw new Error('Case 1 HTTP verification requires three distinct application endpoints');
  }
  const verified = {};
  const seenIds = new Set();
  for (const node of NODE_KEYS) {
    const res = healthByNode[node];
    if (!res || res.status !== 200) {
      throw new Error(`${node} app /health returned ${res ? res.status : 'missing'}`);
    }
    const reportedId = res.body?.application?.nodeId;
    if (reportedId !== node) {
      throw new Error(`${node} app (${urls[node]}) reported application.nodeId=${reportedId}, expected ${node}`);
    }
    if (seenIds.has(reportedId)) {
      throw new Error(`Duplicate application identity reported: ${reportedId}`);
    }
    seenIds.add(reportedId);
    verified[node] = { url: urls[node], status: res.body.status, nodeId: reportedId };
  }
  return verified;
}

function measureOverlap(responses) {
  const maxStartRelMs = Math.max(...responses.map((r) => r.startRelMs));
  const minEndRelMs = Math.min(...responses.map((r) => r.endRelMs));
  const overlapWindowMs = Math.round((minEndRelMs - maxStartRelMs) * 100) / 100;
  return {
    maxStartRelMs: Math.round(maxStartRelMs * 100) / 100,
    minEndRelMs: Math.round(minEndRelMs * 100) / 100,
    overlapWindowMs,
    overlapped: maxStartRelMs < minEndRelMs,
  };
}

async function fetchJson(url, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const startedWall = new Date().toISOString();
  const t0 = performance.now();
  const res = await fetch(url, {
    headers: { Connection: 'close', 'Cache-Control': 'no-store' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.json();
  const t1 = performance.now();
  const endedWall = new Date().toISOString();
  return {
    url,
    status: res.status,
    sourceHeader: res.headers.get('x-read-source'),
    freshnessHeader: res.headers.get('x-read-freshness'),
    startedWall,
    endedWall,
    startRelMs: Math.round(t0 * 100) / 100,
    endRelMs: Math.round(t1 * 100) / 100,
    durationMs: Math.round((t1 - t0) * 100) / 100,
    body,
  };
}

function sameOrder(a, b) {
  return Boolean(a && b) &&
    Number(a.id) === Number(b.id) &&
    a.orderNumber === b.orderNumber &&
    Number(a.userId) === Number(b.userId) &&
    a.deliveryDate === b.deliveryDate &&
    Number(a.deliveryRiderId) === Number(b.deliveryRiderId);
}

async function runPair(urls, nodes, orderId, label, trial, timeoutMs) {
  const expectedRes = await fetchJson(`${urls.central}/api/orders/${orderId}`, timeoutMs);
  assert.equal(expectedRes.status, 200, `Baseline read failed for order ${orderId}`);
  const expected = expectedRes.body;

  const responses = await Promise.all(
    nodes.map((node) => fetchJson(`${urls[node]}/api/orders/${orderId}`, timeoutMs).then((r) => ({ node, ...r })))
  );
  const overlap = measureOverlap(responses);
  const allMatch = responses.every((r) => r.status === 200 && sameOrder(r.body, expected));

  return {
    trial,
    label,
    crossNodeApp: new Set(nodes).size > 1,
    crossDatabaseIsolationEvidence: false,
    orderId,
    expected,
    overlapped: overlap.overlapped,
    overlapWindowMs: overlap.overlapWindowMs,
    allMatch,
    requests: responses.map((r) => ({
      appNode: r.node,
      status: r.status,
      sourceHeader: r.sourceHeader,
      freshnessHeader: r.freshnessHeader,
      startedWall: r.startedWall,
      endedWall: r.endedWall,
      startRelMs: r.startRelMs,
      endRelMs: r.endRelMs,
      durationMs: r.durationMs,
      order: r.body,
    })),
  };
}

async function main() {
  const opts = parseOptions(process.argv.slice(2));
  const healthRaw = {};
  for (const node of NODE_KEYS) {
    healthRaw[node] = await fetchJson(`${opts.urls[node]}/health`, opts.timeoutMs);
  }
  const health = validateHealthIdentities(opts.urls, healthRaw);

  const runs = [];
  const scenarios = [
    { label: 'central + odd apps reading odd order', nodes: ['central', 'odd'], orderId: opts.oddId },
    { label: 'central + even apps reading even order', nodes: ['central', 'even'], orderId: opts.evenId },
    { label: 'odd + even apps reading odd order', nodes: ['odd', 'even'], orderId: opts.oddId },
    { label: 'same-app control (central + central)', nodes: ['central', 'central'], orderId: opts.oddId },
  ];

  for (const s of scenarios) {
    for (let trial = 1; trial <= opts.repeat; trial += 1) {
      runs.push(await runPair(opts.urls, s.nodes, s.orderId, s.label, trial, opts.timeoutMs));
    }
  }

  const evidenceBoundary =
    'Verifies concurrent HTTP reads through three separate deployed Express application instances ' +
    '(identified via /health application.nodeId). Under healthy operation, all instances route reads to Node 1 ' +
    '(X-Read-Source: central). Cross-database SQL transaction overlap and @@transaction_isolation checks are ' +
    'measured separately by scripts/concurrency/run.js (--case 1).';

  const report = {
    caseNumber: 1,
    mode: 'deployed_app_http',
    target: opts.target,
    commit: gitCommit(),
    generatedAt: new Date().toISOString(),
    repeat: opts.repeat,
    timeoutMs: opts.timeoutMs,
    evidenceBoundary,
    health,
    summary: {
      totalRuns: runs.length,
      allMatched: runs.every((r) => r.allMatch),
      overlappedRuns: runs.filter((r) => r.overlapped).length,
      crossAppRuns: runs.filter((r) => r.crossNodeApp).length,
    },
    runs,
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const jsonPath = path.join(OUT_DIR, `case1_http_${opts.target}.json`);
  const mdPath = path.join(OUT_DIR, `case1_http_${opts.target}.md`);
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n');

  const lines = [
    `# Case 1 HTTP App Verification (${opts.target})`,
    '',
    `- **Generated:** ${report.generatedAt} | **Commit:** \`${report.commit}\` | **Timeout:** ${opts.timeoutMs} ms`,
    `- **Evidence Scope:** ${evidenceBoundary}`,
    `- **Verified App Identities:** \`central\` (${health.central.url}), \`odd\` (${health.odd.url}), \`even\` (${health.even.url})`,
    `- **Summary:** ${report.summary.totalRuns} pairs (${report.summary.crossAppRuns} cross-app, ${report.summary.overlappedRuns} overlapped in wall-clock window), all matched expected 5-field rows: \`${report.summary.allMatched}\``,
    '',
    '| Scenario | Trials | All Match | Strictly Overlapped | Sample Source/Freshness |',
    '|---|---:|---:|---:|---|',
  ];
  for (const s of scenarios) {
    const subset = runs.filter((r) => r.label === s.label);
    const matches = subset.filter((r) => r.allMatch).length;
    const ov = subset.filter((r) => r.overlapped).length;
    const hdr = subset[0].requests.map((r) => `${r.appNode}:${r.sourceHeader}/${r.freshnessHeader}`).join(', ');
    lines.push(`| ${s.label} (id=${s.orderId}) | ${subset.length} | ${matches}/${subset.length} | ${ov}/${subset.length} | ${hdr} |`);
  }
  fs.writeFileSync(mdPath, lines.join('\n') + '\n');
  assert.equal(report.summary.allMatched, true, 'Case 1 HTTP reads returned a mismatched row');
  assert.equal(
    report.summary.overlappedRuns,
    report.summary.totalRuns,
    `Expected all ${report.summary.totalRuns} Case 1 HTTP runs to overlap, observed ${report.summary.overlappedRuns}`
  );
  console.log(JSON.stringify({ status: 'PASS', jsonPath, mdPath, summary: report.summary }, null, 2));
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  parseOptions,
  validateHealthIdentities,
  measureOverlap,
  sameOrder,
};
