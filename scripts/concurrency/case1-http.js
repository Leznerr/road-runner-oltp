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

function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      target: { type: 'string', default: 'local' },
      repeat: { type: 'string', default: '5' },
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
  const oddId = Number.parseInt(values['odd-id'], 10);
  const evenId = Number.parseInt(values['even-id'], 10);
  if (!Number.isSafeInteger(oddId) || oddId % 2 !== 1) throw new Error('--odd-id must be a positive odd integer');
  if (!Number.isSafeInteger(evenId) || evenId % 2 !== 0 || evenId < 2) throw new Error('--even-id must be a positive even integer');
  return {
    target: values.target,
    repeat,
    urls: {
      central: values['central-url'].replace(/\/$/, ''),
      odd: values['odd-url'].replace(/\/$/, ''),
      even: values['even-url'].replace(/\/$/, ''),
    },
    oddId,
    evenId,
  };
}

function gitCommit() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

async function fetchJson(url) {
  const startedWall = new Date().toISOString();
  const t0 = performance.now();
  const res = await fetch(url, { headers: { Connection: 'close', 'Cache-Control': 'no-store' } });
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

async function runPair(urls, nodes, orderId, label, trial) {
  const expectedRes = await fetchJson(`${urls.central}/api/orders/${orderId}`);
  assert.equal(expectedRes.status, 200, `Baseline read failed for order ${orderId}`);
  const expected = expectedRes.body;

  const responses = await Promise.all(
    nodes.map((node) => fetchJson(`${urls[node]}/api/orders/${orderId}`).then((r) => ({ node, ...r })))
  );
  const maxStart = Math.max(...responses.map((r) => r.startRelMs));
  const minEnd = Math.min(...responses.map((r) => r.endRelMs));
  const overlapped = maxStart < minEnd;
  const allMatch = responses.every((r) => r.status === 200 && sameOrder(r.body, expected));

  return {
    trial,
    label,
    crossNodeApp: new Set(nodes).size > 1,
    orderId,
    expected,
    overlapped,
    overlapWindowMs: Math.round((minEnd - maxStart) * 100) / 100,
    allMatch,
    requests: responses.map((r) => ({
      appNode: r.node,
      status: r.status,
      sourceHeader: r.sourceHeader,
      freshnessHeader: r.freshnessHeader,
      startedWall: r.startedWall,
      endedWall: r.endedWall,
      durationMs: r.durationMs,
      order: r.body,
    })),
  };
}

async function main() {
  const opts = parseOptions(process.argv.slice(2));
  const health = {};
  for (const [node, url] of Object.entries(opts.urls)) {
    const h = await fetchJson(`${url}/health`);
    assert.equal(h.status, 200, `${node} app /health returned ${h.status}`);
    health[node] = { status: h.body.status, nodeId: h.body.application?.nodeId };
  }

  const runs = [];
  const scenarios = [
    { label: 'central + odd apps reading odd order', nodes: ['central', 'odd'], orderId: opts.oddId },
    { label: 'central + even apps reading even order', nodes: ['central', 'even'], orderId: opts.evenId },
    { label: 'odd + even apps reading odd order', nodes: ['odd', 'even'], orderId: opts.oddId },
    { label: 'same-app control (central + central)', nodes: ['central', 'central'], orderId: opts.oddId },
  ];

  for (const s of scenarios) {
    for (let trial = 1; trial <= opts.repeat; trial += 1) {
      runs.push(await runPair(opts.urls, s.nodes, s.orderId, s.label, trial));
    }
  }

  const report = {
    caseNumber: 1,
    mode: 'deployed_app_http',
    target: opts.target,
    commit: gitCommit(),
    generatedAt: new Date().toISOString(),
    repeat: opts.repeat,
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
    `- **Generated:** ${report.generatedAt} | **Commit:** \`${report.commit}\``,
    `- **Mode:** Overlapping live Express app HTTP \`GET /api/orders/:id\` reads (separate from SQL harness isolation sweeps)`,
    `- **Summary:** ${report.summary.totalRuns} pairs (${report.summary.crossAppRuns} cross-app, ${report.summary.overlappedRuns} strictly overlapped in wall-clock window), all matched expected 5-field rows: \`${report.summary.allMatched}\``,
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
  console.log(JSON.stringify({ status: 'PASS', jsonPath, mdPath, summary: report.summary }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
