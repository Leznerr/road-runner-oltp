#!/usr/bin/env node
'use strict';

/**
 * Issue #21 (#MCO2-10) Case 2 HTTP runner against the three live deployed app instances.
 * Exercises concurrent HTTP writes (PATCH / DELETE) + concurrent GET reads across distinct
 * /health-verified application servers (central, odd, even) in both replication directions:
 *   - central -> fragment (write via central app)
 *   - fragment -> central (write via fragment app)
 * Uses temporary MCO2-TEST-* fixtures and deletes them cleanly when finished.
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
const FIXTURE_PREFIX = 'MCO2-TEST-';

function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      target: { type: 'string', default: 'local' },
      repeat: { type: 'string', default: '3' },
      'timeout-ms': { type: 'string', default: String(DEFAULT_TIMEOUT_MS) },
      'central-url': { type: 'string', default: 'http://127.0.0.1:3001' },
      'odd-url': { type: 'string', default: 'http://127.0.0.1:3002' },
      'even-url': { type: 'string', default: 'http://127.0.0.1:3003' },
    },
    strict: true,
  });
  if (!['local', 'cloud'].includes(values.target)) {
    throw new Error('--target must be local or cloud');
  }
  const repeat = Number.parseInt(values.repeat, 10);
  if (!Number.isSafeInteger(repeat) || repeat < 1 || repeat > 100) {
    throw new Error('--repeat must be 1..100');
  }
  const timeoutMs = Number.parseInt(values['timeout-ms'], 10);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 60000) {
    throw new Error('--timeout-ms must be 500..60000');
  }

  const urls = {
    central: new URL(values['central-url']).origin,
    odd: new URL(values['odd-url']).origin,
    even: new URL(values['even-url']).origin,
  };
  if (new Set(Object.values(urls)).size !== NODE_KEYS.length) {
    throw new Error(
      'Case 2 HTTP verification requires three distinct application endpoints (central, odd, even)'
    );
  }
  return { target: values.target, repeat, timeoutMs, urls };
}

function gitCommit() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim();
  } catch {
    return 'unknown';
  }
}

function validateHealthIdentities(urls, healthByNode) {
  if (new Set(Object.values(urls)).size !== NODE_KEYS.length) {
    throw new Error('Case 2 HTTP verification requires three distinct application endpoints');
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
      throw new Error(
        `${node} app (${urls[node]}) reported application.nodeId=${reportedId}, expected ${node}`
      );
    }
    if (seenIds.has(reportedId)) {
      throw new Error(`Duplicate application identity reported: ${reportedId}`);
    }
    seenIds.add(reportedId);
    verified[node] = {
      url: urls[node],
      status: res.body.status,
      nodeId: reportedId,
    };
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

function sameOrder(a, b) {
  return (
    Boolean(a && b) &&
    Number(a.id) === Number(b.id) &&
    a.orderNumber === b.orderNumber &&
    Number(a.userId) === Number(b.userId) &&
    a.deliveryDate === b.deliveryDate &&
    Number(a.deliveryRiderId) === Number(b.deliveryRiderId)
  );
}

async function fetchJson(url, options = {}) {
  const { method = 'GET', body = undefined, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const startedWall = new Date().toISOString();
  const t0 = performance.now();
  const headers = { Connection: 'close', 'Cache-Control': 'no-store' };
  const init = {
    method,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const rawText = await res.text();
  let parsed = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = { rawText };
    }
  }
  const t1 = performance.now();
  const endedWall = new Date().toISOString();
  return {
    url,
    method,
    status: res.status,
    sourceHeader: res.headers.get('x-read-source'),
    freshnessHeader: res.headers.get('x-read-freshness'),
    startedWall,
    endedWall,
    startRelMs: Math.round(t0 * 100) / 100,
    endRelMs: Math.round(t1 * 100) / 100,
    durationMs: Math.round((t1 - t0) * 100) / 100,
    body: parsed,
  };
}

async function createHttpFixture(urls, desiredParity, runTag, counterRef, timeoutMs) {
  const leftovers = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    counterRef.value += 1;
    const orderNumber = `${FIXTURE_PREFIX}${runTag}-http-${counterRef.value}`.slice(0, 50);
    const created = await fetchJson(`${urls.central}/api/orders`, {
      method: 'POST',
      body: {
        orderNumber,
        userId: 1,
        deliveryDate: '2026-12-01',
        deliveryRiderId: 100,
      },
      timeoutMs,
    });
    assert.equal(created.status, 201, `Fixture create failed with status ${created.status}`);
    assert.equal(
      created.body?.replication?.status,
      'applied',
      `Fixture create replication status=${created.body?.replication?.status}`
    );
    const order = created.body.order;
    const actualParity = order.id % 2 === 1 ? 'odd' : 'even';
    if (actualParity === desiredParity) {
      for (const extraId of leftovers) {
        await fetchJson(`${urls.central}/api/orders/${extraId}`, {
          method: 'DELETE',
          timeoutMs,
        });
      }
      return order;
    }
    leftovers.push(order.id);
  }
  for (const extraId of leftovers) {
    await fetchJson(`${urls.central}/api/orders/${extraId}`, {
      method: 'DELETE',
      timeoutMs,
    });
  }
  throw new Error(`Unable to allocate ${desiredParity} fixture ID after 4 attempts`);
}

async function safeDeleteFixture(urls, id, timeoutMs) {
  const res = await fetchJson(`${urls.central}/api/orders/${id}`, {
    method: 'DELETE',
    timeoutMs,
  });
  return res.status === 200 || res.status === 404;
}

async function runScenario({ urls, scenario, trial, runTag, counterRef, timeoutMs, trackedIds }) {
  const fragmentNode = scenario.parity;
  const otherFragment = fragmentNode === 'odd' ? 'even' : 'odd';
  const expectedWriteNode = scenario.writerRole === 'central' ? 'central' : fragmentNode;
  const expectedTargetNode = scenario.writerRole === 'central' ? fragmentNode : 'central';
  const writerAppNode = scenario.writerRole === 'central' ? 'central' : fragmentNode;
  const readerAppNodes =
    scenario.writerRole === 'central' ? [fragmentNode, 'central'] : ['central', otherFragment];

  const fixture = await createHttpFixture(urls, scenario.parity, runTag, counterRef, timeoutMs);
  trackedIds.add(fixture.id);

  const oldRiderId = Number(fixture.deliveryRiderId);
  const newRiderId = scenario.op === 'update' ? oldRiderId + 500 + trial : null;
  const expectedAfter =
    scenario.op === 'update' ? { ...fixture, deliveryRiderId: newRiderId } : null;

  let writeResult;
  let readResults;
  try {
    const writePromise =
      scenario.op === 'delete'
        ? fetchJson(`${urls[writerAppNode]}/api/orders/${fixture.id}`, {
            method: 'DELETE',
            timeoutMs,
          }).then((r) => ({ role: 'writer', appNode: writerAppNode, ...r }))
        : fetchJson(`${urls[writerAppNode]}/api/orders/${fixture.id}`, {
            method: 'PATCH',
            body: { deliveryRiderId: newRiderId },
            timeoutMs,
          }).then((r) => ({ role: 'writer', appNode: writerAppNode, ...r }));

    const readPromises = readerAppNodes.map((appNode) =>
      fetchJson(`${urls[appNode]}/api/orders/${fixture.id}`, { timeoutMs }).then((r) => ({
        role: 'reader',
        appNode,
        ...r,
      }))
    );

    const settled = await Promise.all([writePromise, ...readPromises]);
    writeResult = settled[0];
    readResults = settled.slice(1);

    const overlap = measureOverlap([writeResult, ...readResults]);
    const writeMeta = writeResult.body?.meta || {};
    const writeRepl = writeResult.body?.replication || {};
    const writerOk =
      writeResult.status === 200 &&
      writeMeta.writeNode === expectedWriteNode &&
      writeRepl.status === 'applied' &&
      writeRepl.targetNode === expectedTargetNode;

    const readersValid = readResults.every((r) => {
      if (scenario.op === 'update') {
        return (
          r.status === 200 &&
          (sameOrder(r.body, fixture) || sameOrder(r.body, expectedAfter))
        );
      }
      return (r.status === 200 && sameOrder(r.body, fixture)) || r.status === 404;
    });

    // Post-write convergence verification across all three live app instances.
    const postReads = await Promise.all(
      NODE_KEYS.map((appNode) =>
        fetchJson(`${urls[appNode]}/api/orders/${fixture.id}`, { timeoutMs }).then((r) => ({
          appNode,
          status: r.status,
          sourceHeader: r.sourceHeader,
          freshnessHeader: r.freshnessHeader,
          body: r.body,
        }))
      )
    );
    const postConverged = postReads.every((pr) =>
      scenario.op === 'update'
        ? pr.status === 200 && sameOrder(pr.body, expectedAfter)
        : pr.status === 404
    );

    return {
      trial,
      op: scenario.op,
      parity: scenario.parity,
      direction: `${expectedWriteNode} -> ${expectedTargetNode}`,
      label: scenario.label,
      orderId: fixture.id,
      overlapped: overlap.overlapped,
      overlapWindowMs: overlap.overlapWindowMs,
      writerOk,
      writer: {
        appNode: writerAppNode,
        status: writeResult.status,
        writeNode: writeMeta.writeNode || null,
        expectedWriteNode,
        replicationStatus: writeRepl.status || null,
        replicatedTo: writeRepl.targetNode || null,
        expectedTargetNode,
        oldValue: oldRiderId,
        newValue: newRiderId,
        startRelMs: writeResult.startRelMs,
        endRelMs: writeResult.endRelMs,
        durationMs: writeResult.durationMs,
      },
      readersValid,
      readers: readResults.map((r) => ({
        appNode: r.appNode,
        status: r.status,
        sourceHeader: r.sourceHeader,
        freshnessHeader: r.freshnessHeader,
        observedState:
          r.status === 404
            ? 'absent'
            : sameOrder(r.body, expectedAfter)
              ? 'new'
              : sameOrder(r.body, fixture)
                ? 'old'
                : 'unexpected',
        deliveryRiderId: r.body && r.body.deliveryRiderId !== undefined ? Number(r.body.deliveryRiderId) : null,
        startRelMs: r.startRelMs,
        endRelMs: r.endRelMs,
        durationMs: r.durationMs,
      })),
      postConverged,
      postReads: postReads.map((pr) => ({
        appNode: pr.appNode,
        status: pr.status,
        sourceHeader: pr.sourceHeader,
        freshnessHeader: pr.freshnessHeader,
        deliveryRiderId: pr.body && pr.body.deliveryRiderId !== undefined ? Number(pr.body.deliveryRiderId) : null,
      })),
      pass: Boolean(writerOk && readersValid && postConverged),
    };
  } finally {
    const cleaned = await safeDeleteFixture(urls, fixture.id, timeoutMs);
    if (cleaned) trackedIds.delete(fixture.id);
  }
}

async function main() {
  const opts = parseOptions(process.argv.slice(2));
  const healthRaw = {};
  for (const node of NODE_KEYS) {
    healthRaw[node] = await fetchJson(`${opts.urls[node]}/health`, { timeoutMs: opts.timeoutMs });
  }
  const health = validateHealthIdentities(opts.urls, healthRaw);

  const scenarios = [];
  for (const parity of ['odd', 'even']) {
    scenarios.push(
      {
        op: 'update',
        parity,
        writerRole: 'central',
        label: `update ${parity} via central (central -> ${parity}) + concurrent GETs`,
      },
      {
        op: 'update',
        parity,
        writerRole: 'fragment',
        label: `update ${parity} via ${parity} (${parity} -> central) + concurrent GETs`,
      },
      {
        op: 'delete',
        parity,
        writerRole: 'central',
        label: `delete ${parity} via central (central -> ${parity}) + concurrent GETs`,
      },
      {
        op: 'delete',
        parity,
        writerRole: 'fragment',
        label: `delete ${parity} via ${parity} (${parity} -> central) + concurrent GETs`,
      }
    );
  }

  const runTag = `${Date.now().toString(36)}-${process.pid.toString(36)}`;
  const counterRef = { value: 0 };
  const trackedIds = new Set();
  const runs = [];

  try {
    for (const scenario of scenarios) {
      for (let trial = 1; trial <= opts.repeat; trial += 1) {
        runs.push(
          await runScenario({
            urls: opts.urls,
            scenario,
            trial,
            runTag,
            counterRef,
            timeoutMs: opts.timeoutMs,
            trackedIds,
          })
        );
      }
    }
  } finally {
    for (const id of [...trackedIds]) {
      const ok = await safeDeleteFixture(opts.urls, id, opts.timeoutMs).catch(() => false);
      if (ok) trackedIds.delete(id);
    }
  }

  const evidenceBoundary =
    'Exercises concurrent HTTP PATCH/DELETE + GET requests through three separate live Express app instances ' +
    '(verified via /health application.nodeId) in both write/replication directions (central -> fragment and ' +
    'fragment -> central) for odd and even orders. SQL-level uncommitted hold and 4-isolation-level matrix checks ' +
    'are measured separately by scripts/concurrency/run.js (--case 2).';

  const summary = {
    totalRuns: runs.length,
    updateRuns: runs.filter((r) => r.op === 'update').length,
    deleteRuns: runs.filter((r) => r.op === 'delete').length,
    writerDirectionsVerified: runs.filter((r) => r.writerOk).length,
    readersValidRuns: runs.filter((r) => r.readersValid).length,
    postConvergedRuns: runs.filter((r) => r.postConverged).length,
    overlappedRuns: runs.filter((r) => r.overlapped).length,
    passedRuns: runs.filter((r) => r.pass).length,
    remainingTrackedFixtures: trackedIds.size,
  };

  const report = {
    caseNumber: 2,
    mode: 'deployed_app_http',
    target: opts.target,
    commit: gitCommit(),
    generatedAt: new Date().toISOString(),
    repeat: opts.repeat,
    timeoutMs: opts.timeoutMs,
    evidenceBoundary,
    health,
    summary,
    runs,
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const jsonPath = path.join(OUT_DIR, `case2_http_${opts.target}.json`);
  const mdPath = path.join(OUT_DIR, `case2_http_${opts.target}.md`);
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n');

  const lines = [
    `# Case 2 HTTP App Verification (${opts.target})`,
    '',
    `- **Generated:** ${report.generatedAt} | **Commit:** \`${report.commit}\` | **Timeout:** ${opts.timeoutMs} ms`,
    `- **Evidence Scope:** ${evidenceBoundary}`,
    `- **Verified App Identities:** \`central\` (${health.central.url}), \`odd\` (${health.odd.url}), \`even\` (${health.even.url})`,
    `- **Summary:** ${summary.passedRuns}/${summary.totalRuns} passed (${summary.updateRuns} update + ${summary.deleteRuns} delete), writer directions verified ${summary.writerDirectionsVerified}/${summary.totalRuns}, post-write 3-node convergence ${summary.postConvergedRuns}/${summary.totalRuns}, HTTP wall-clock overlaps ${summary.overlappedRuns}/${summary.totalRuns}, uncleaned fixtures ${summary.remainingTrackedFixtures}`,
    '',
    '| Scenario | Op | Direction | Trials | Pass | Writer & Replication Applied | Readers Valid | 3-App Post-Converged | Overlapped |',
    '|---|---|---|---:|---:|---:|---:|---:|---:|',
  ];
  for (const s of scenarios) {
    const subset = runs.filter((r) => r.label === s.label);
    lines.push(
      `| ${s.label} | ${s.op} | ${subset[0]?.direction || '—'} | ${subset.length} | ` +
        `${subset.filter((r) => r.pass).length}/${subset.length} | ` +
        `${subset.filter((r) => r.writerOk).length}/${subset.length} | ` +
        `${subset.filter((r) => r.readersValid).length}/${subset.length} | ` +
        `${subset.filter((r) => r.postConverged).length}/${subset.length} | ` +
        `${subset.filter((r) => r.overlapped).length}/${subset.length} |`
    );
  }
  fs.writeFileSync(mdPath, lines.join('\n') + '\n');

  assert.equal(summary.passedRuns, summary.totalRuns, 'One or more Case 2 HTTP trials failed');
  assert.equal(summary.remainingTrackedFixtures, 0, 'Leftover Case 2 HTTP fixtures remained');
  console.log(JSON.stringify({ status: 'PASS', jsonPath, mdPath, summary }, null, 2));
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Case 2 HTTP verification failed: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  parseOptions,
  validateHealthIdentities,
  measureOverlap,
  sameOrder,
};
