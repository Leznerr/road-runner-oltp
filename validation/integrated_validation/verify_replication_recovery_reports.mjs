import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { loadConfig } = require('../../src/config');
const { createPoolManager } = require('../../src/db');

const NODES = {
  central: 'http://127.0.0.1:3001',
  odd: 'http://127.0.0.1:3002',
  even: 'http://127.0.0.1:3003',
};

const runTag = `MCO2-VAL18C-${Date.now().toString(36)}`;

async function req(base, reqPath, options = {}) {
  const res = await fetch(`${base}${reqPath}`, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // text/plain report
  }
  return { status: res.status, headers: Object.fromEntries(res.headers.entries()), text, json };
}

async function compose(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['compose', ...args], {
      cwd: path.resolve(import.meta.dirname, '../..'),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`docker compose ${args.join(' ')} exited ${code}: ${stderr || stdout}`));
    });
  });
}

async function waitContainerHealthy(name, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const status = execFileSync(
        'docker',
        ['ps', '--filter', `name=${name}`, '--format', '{{.Status}}'],
        { encoding: 'utf8' }
      ).trim();
      if (status.includes('healthy')) return status;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`Container ${name} did not become healthy within ${timeoutMs}ms`);
}

async function readSqlRow(poolManager, nodeKey, id) {
  const [rows] = await poolManager.execute(
    nodeKey,
    'SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM Orders WHERE id = ?',
    [id]
  );
  return rows[0] ? { ...rows[0] } : null;
}

async function main() {
  const config = loadConfig();
  const poolManager = createPoolManager(config);
  const report = {
    runTag,
    testedAt: new Date().toISOString(),
    replicationApi: {},
    bidirectionalLive: {},
    fragmentOutageAndRecovery: {},
    centralOutageAndPartialReads: {},
    allNodesOutageReport: {},
    cleanup: {},
  };

  let oddOrderId = null;
  let evenOrderId = null;

  try {
    // 1. Create an odd & an even fixture order (creating via central allocates consecutive IDs)
    const cA = await req(NODES.central, '/api/orders', {
      method: 'POST',
      body: JSON.stringify({
        orderNumber: `${runTag}-1`,
        userId: 101,
        deliveryDate: '2026-12-03',
        deliveryRiderId: 301,
      }),
    });
    assert.equal(cA.status, 201);
    const cB = await req(NODES.odd, '/api/orders', {
      method: 'POST',
      body: JSON.stringify({
        orderNumber: `${runTag}-2`,
        userId: 102,
        deliveryDate: '2026-12-03',
        deliveryRiderId: 302,
      }),
    });
    assert.equal(cB.status, 201);

    for (const o of [cA.json.order, cB.json.order]) {
      if (o.id % 2 === 1) oddOrderId = o.id;
      else evenOrderId = o.id;
    }
    assert.ok(oddOrderId && evenOrderId, 'Expected one odd and one even created fixture');

    // Verify fragment->central and central->fragment bidirectional live replication + /api/replication/events
    const pOdd = await req(NODES.odd, `/api/orders/${oddOrderId}`, {
      method: 'PATCH',
      body: JSON.stringify({ deliveryRiderId: 401 }),
    });
    assert.equal(pOdd.status, 200);
    assert.equal(pOdd.json.meta.writeNode, 'odd');
    assert.equal(pOdd.json.replication.status, 'applied');
    assert.equal(pOdd.json.replication.targetNode, 'central');

    const pEven = await req(NODES.central, `/api/orders/${evenOrderId}`, {
      method: 'PATCH',
      body: JSON.stringify({ deliveryRiderId: 402 }),
    });
    assert.equal(pEven.status, 200);
    assert.equal(pEven.json.meta.writeNode, 'central');
    assert.equal(pEven.json.replication.status, 'applied');
    assert.equal(pEven.json.replication.targetNode, 'even');

    const sqlOddCentral = await readSqlRow(poolManager, 'central', oddOrderId);
    const sqlOddFrag = await readSqlRow(poolManager, 'odd', oddOrderId);
    assert.deepEqual(sqlOddCentral, sqlOddFrag);
    assert.equal(sqlOddCentral.deliveryRiderId, 401);

    const repOddEvents = await req(NODES.odd, '/api/replication/events');
    const repCentralEvents = await req(NODES.central, '/api/replication/events');
    assert.equal(repOddEvents.status, 200);
    assert.equal(repCentralEvents.status, 200);
    assert.ok(
      repOddEvents.json.events.some((e) => e.id === oddOrderId && e.sourceNode === 'odd' && e.targetNode === 'central' && e.status === 'applied')
    );
    assert.ok(
      repCentralEvents.json.events.some((e) => e.id === evenOrderId && e.sourceNode === 'central' && e.targetNode === 'even' && e.status === 'applied')
    );
    report.bidirectionalLive = {
      oddOrderId,
      evenOrderId,
      oddDirection: `${pOdd.json.meta.writeNode}->${pOdd.json.replication.targetNode}`,
      evenDirection: `${pEven.json.meta.writeNode}->${pEven.json.replication.targetNode}`,
    };
    report.replicationApi = {
      oddEventsCount: repOddEvents.json.events.length,
      centralEventsCount: repCentralEvents.json.events.length,
    };

    // 2. Fragment outage (stop node2-odd): central failover write, replication failed, missed-write log, report warning, then recovery replay
    await compose(['stop', 'node2-odd']);
    const failWrite = await req(NODES.odd, `/api/orders/${oddOrderId}`, {
      method: 'PATCH',
      body: JSON.stringify({ userId: 505 }),
    });
    assert.equal(failWrite.status, 200);
    assert.equal(failWrite.json.meta.writeNode, 'central');
    assert.equal(failWrite.json.meta.failover, true);
    assert.equal(failWrite.json.replication.status, 'failed');

    const recStatusDuringOddDown = await req(NODES.central, '/api/recovery/status');
    assert.equal(recStatusDuringOddDown.status, 200);
    const centralLogDuring = recStatusDuringOddDown.json.logs.find((l) => l.logNode === 'central');
    assert.ok(
      centralLogDuring.counts.some((c) => c.targetNode === 'odd' && c.status === 'pending' && c.count >= 1),
      'Expected pending RecoveryLog entry targeting odd'
    );

    const repSummaryOddDown = await req(NODES.central, '/api/reports?type=summary');
    assert.equal(repSummaryOddDown.status, 200);
    assert.match(repSummaryOddDown.text, /Unavailable nodes: odd/);
    const repIntegrityOddDown = await req(NODES.central, '/api/reports?type=integrity');
    assert.equal(repIntegrityOddDown.status, 200);
    assert.match(repIntegrityOddDown.text, /CENTRAL vs ODD\r?\nMissing, extra and mismatched rows: UNKNOWN \(one or both nodes unavailable\)/);

    const oddEventsAfterFail = await req(NODES.odd, '/api/replication/events');
    assert.ok(oddEventsAfterFail.json.events.some((e) => e.id === oddOrderId && e.status === 'failed'));

    // Restore node2-odd and replay
    await compose(['start', 'node2-odd']);
    await waitContainerHealthy('roadrunner-node2-odd-1');
    const replayOdd = await req(NODES.central, '/api/recovery/replay?target=odd', { method: 'POST' });
    assert.equal(replayOdd.status, 200);
    const oddReplayResult = replayOdd.json.results.find((r) => r.targetNode === 'odd');
    assert.equal(oddReplayResult.failed, 0);

    const sqlOddCentralAfter = await readSqlRow(poolManager, 'central', oddOrderId);
    const sqlOddFragAfter = await readSqlRow(poolManager, 'odd', oddOrderId);
    assert.deepEqual(sqlOddCentralAfter, sqlOddFragAfter);
    assert.equal(sqlOddFragAfter.userId, 505);

    const statusAfterOddReplay = await req(NODES.central, '/api/recovery/status');
    const pendingOddAfter = statusAfterOddReplay.json.logs.reduce(
      (sum, l) =>
        sum +
        l.counts
          .filter((c) => c.targetNode === 'odd' && (c.status === 'pending' || c.status === 'failed'))
          .reduce((s, c) => s + c.count, 0),
      0
    );
    assert.equal(pendingOddAfter, 0, 'Expected zero pending/failed RecoveryLog entries for odd after restore');

    report.fragmentOutageAndRecovery = {
      failoverWriteNode: failWrite.json.meta.writeNode,
      replicationStatus: failWrite.json.replication.status,
      manualReplayApplied: oddReplayResult.applied,
      replayedBeforeManualCall: oddReplayResult.applied === 0,
      pendingOddAfter,
      reconciledUserId: sqlOddFragAfter.userId,
    };

    // 3. Central outage (stop node1-central): fragment-originated degraded write + transparent search fallback + partial missing fragment
    await compose(['stop', 'node1-central']);
    const degradedWrite = await req(NODES.odd, `/api/orders/${oddOrderId}`, {
      method: 'PATCH',
      body: JSON.stringify({ deliveryRiderId: 606 }),
    });
    assert.equal(degradedWrite.status, 200);
    assert.equal(degradedWrite.json.meta.writeNode, 'odd');
    assert.equal(degradedWrite.json.replication.status, 'failed');

    const fallbackListBoth = await req(NODES.even, `/api/orders?orderNumber=${encodeURIComponent(runTag)}`);
    assert.equal(fallbackListBoth.status, 200);
    assert.equal(fallbackListBoth.headers['x-read-source'], 'fragments');
    assert.equal(fallbackListBoth.headers['x-read-missing'], undefined);
    assert.equal(fallbackListBoth.json.length, 2);

    const repSummaryCentralDown = await req(NODES.odd, '/api/reports?type=summary');
    assert.equal(repSummaryCentralDown.status, 200);
    assert.match(repSummaryCentralDown.text, /Unavailable nodes: central/);
    assert.match(repSummaryCentralDown.text, /Logical data source: odd \+ even fragments/);
    assert.match(repSummaryCentralDown.text, /INCONCLUSIVE/);

    // Stop node2-odd as well -> partial reads with X-Read-Missing: odd & PARTIAL KEYSPACE report
    await compose(['stop', 'node2-odd']);
    const partialList = await req(NODES.even, `/api/orders?orderNumber=${encodeURIComponent(runTag)}`);
    assert.equal(partialList.status, 200);
    assert.equal(partialList.headers['x-read-source'], 'fragments');
    assert.equal(partialList.headers['x-read-missing'], 'odd');
    assert.equal(partialList.json.length, 1);
    assert.equal(partialList.json[0].id, evenOrderId);

    const partialReport = await req(NODES.even, '/api/reports?type=summary');
    assert.equal(partialReport.status, 200);
    assert.match(partialReport.text, /PARTIAL KEYSPACE/);

    // Stop node3-even too -> all 3 unreachable -> sanitized 503 DB_UNAVAILABLE
    await compose(['stop', 'node3-even']);
    const downReport = await req(NODES.even, '/api/reports?type=summary');
    assert.equal(downReport.status, 503);
    assert.equal(downReport.json.error.code, 'DB_UNAVAILABLE');
    report.allNodesOutageReport = { status: downReport.status, code: downReport.json.error.code };

    // Restore all 3 nodes and replay missed write to central
    await compose(['start', 'node1-central', 'node2-odd', 'node3-even']);
    await Promise.all([
      waitContainerHealthy('roadrunner-node1-central-1'),
      waitContainerHealthy('roadrunner-node2-odd-1'),
      waitContainerHealthy('roadrunner-node3-even-1'),
    ]);

    const replayCentral = await req(NODES.odd, '/api/recovery/replay?target=central', { method: 'POST' });
    assert.equal(replayCentral.status, 200);
    const cResult = replayCentral.json.results.find((r) => r.targetNode === 'central');
    assert.ok(cResult.failed === 0);

    // Check convergence (periodic recovery may have already replayed during startup, so applied + alreadyApplied >= 1)
    const sqlCentralFinal = await readSqlRow(poolManager, 'central', oddOrderId);
    const sqlOddFinal = await readSqlRow(poolManager, 'odd', oddOrderId);
    assert.deepEqual(sqlCentralFinal, sqlOddFinal);
    assert.equal(sqlCentralFinal.deliveryRiderId, 606);

    const postStatus = await req(NODES.central, '/api/recovery/status');
    assert.equal(postStatus.status, 200);
    const pendingAfter = postStatus.json.logs.reduce(
      (sum, l) => sum + l.counts.filter((c) => c.status === 'pending' || c.status === 'failed').reduce((s, c) => s + c.count, 0),
      0
    );
    assert.equal(pendingAfter, 0, 'Expected zero pending/failed RecoveryLog entries after replay');

    report.centralOutageAndPartialReads = {
      degradedWriteNode: degradedWrite.json.meta.writeNode,
      fallbackHeaderSource: fallbackListBoth.headers['x-read-source'],
      partialMissingHeader: partialList.headers['x-read-missing'],
      replayCentralStatus: cResult.status,
      reconciledDeliveryRiderId: sqlCentralFinal.deliveryRiderId,
      pendingAfterReplay: pendingAfter,
    };
  } finally {
    // Ensure all nodes are up before cleanup
    try {
      await compose(['start', 'node1-central', 'node2-odd', 'node3-even']);
      await Promise.all([
        waitContainerHealthy('roadrunner-node1-central-1'),
        waitContainerHealthy('roadrunner-node2-odd-1'),
        waitContainerHealthy('roadrunner-node3-even-1'),
      ]);
    } catch {
      // best-effort restore
    }

    for (const id of [oddOrderId, evenOrderId].filter(Boolean)) {
      await req(NODES.central, `/api/orders/${id}`, { method: 'DELETE' }).catch(() => {});
    }
    report.cleanup = { deletedIds: [oddOrderId, evenOrderId].filter(Boolean) };
    await poolManager.close();
  }

  fs.writeFileSync(
    path.resolve(import.meta.dirname, 'replication_recovery_reports_e2e.json'),
    JSON.stringify(report, null, 2) + '\n'
  );
  console.log(JSON.stringify({ status: 'PASS', report }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
