import assert from 'node:assert/strict';

const NODES = {
  central: 'http://127.0.0.1:3001',
  odd: 'http://127.0.0.1:3002',
  even: 'http://127.0.0.1:3003',
};

const runTag = `MCO2-VAL18-${Date.now().toString(36)}`;
const createdIds = [];

async function req(base, path, options = {}) {
  const startedAt = Date.now();
  const res = await fetch(`${base}${path}`, {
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
    // text/plain for reports
  }
  return { status: res.status, headers: res.headers, text, json, ms: Date.now() - startedAt };
}

async function main() {
  const evidence = { runTag, health: {}, crud: {}, transparent: {}, reports: {}, concurrency: {}, cleanup: {} };

  // 1. 5D: Node Health across all 3 instances
  for (const [id, base] of Object.entries(NODES)) {
    const r = await req(base, '/health');
    assert.equal(r.status, 200, `${id} /health expected 200, got ${r.status}`);
    assert.equal(r.json.status, 'healthy');
    assert.equal(r.json.application.nodeId, id);
    assert.equal(r.json.nodes.length, 3);
    evidence.health[id] = { status: r.status, nodeId: r.json.application.nodeId, durationMs: r.json.durationMs };
  }

  // 2. 5A: CRUD across all 3 instances
  const unwrap = (j) => (j && j.order ? j.order : j);

  const c1 = await req(NODES.central, '/api/orders', {
    method: 'POST',
    body: JSON.stringify({ orderNumber: `${runTag}-C1`, userId: 101, deliveryDate: '2026-12-03', deliveryRiderId: 501 }),
  });
  assert.equal(c1.status, 201, `Create on central failed: ${c1.text}`);
  const o1 = unwrap(c1.json);
  assert.ok(Number.isInteger(o1.id), `Expected integer id in ${c1.text}`);
  createdIds.push(o1.id);

  const c2 = await req(NODES.odd, '/api/orders', {
    method: 'POST',
    body: JSON.stringify({ orderNumber: `${runTag}-O2`, userId: 102, deliveryDate: '2026-12-03', deliveryRiderId: 502 }),
  });
  assert.equal(c2.status, 201, `Create on odd failed: ${c2.text}`);
  const o2 = unwrap(c2.json);
  createdIds.push(o2.id);

  const c3 = await req(NODES.even, '/api/orders', {
    method: 'POST',
    body: JSON.stringify({ orderNumber: `${runTag}-E3`, userId: 103, deliveryDate: '2026-12-03', deliveryRiderId: 503 }),
  });
  assert.equal(c3.status, 201, `Create on even failed: ${c3.text}`);
  const o3 = unwrap(c3.json);
  createdIds.push(o3.id);

  assert.equal(new Set(createdIds).size, 3, 'Created IDs must be globally unique');
  evidence.crud.createdIds = createdIds;

  // Duplicate orderNumber -> 409
  const dup = await req(NODES.odd, '/api/orders', {
    method: 'POST',
    body: JSON.stringify({ orderNumber: `${runTag}-C1`, userId: 101, deliveryDate: '2026-12-03', deliveryRiderId: 501 }),
  });
  assert.equal(dup.status, 409, `Expected 409 duplicate orderNumber, got ${dup.status}`);

  // Invalid input -> 400
  const bad = await req(NODES.even, '/api/orders', {
    method: 'POST',
    body: JSON.stringify({ orderNumber: '', userId: -1 }),
  });
  assert.equal(bad.status, 400);

  // Nonexistent -> 404
  const nf = await req(NODES.central, '/api/orders/999999999');
  assert.equal(nf.status, 404);

  // Retrieve each created order from all 3 instances
  for (const id of createdIds) {
    for (const [nodeId, base] of Object.entries(NODES)) {
      const g = await req(base, `/api/orders/${id}`);
      assert.equal(g.status, 200, `GET /api/orders/${id} on ${nodeId} -> ${g.status}`);
      assert.equal(unwrap(g.json).id, id);
    }
  }

  // Update from different instances
  const patch1 = await req(NODES.even, `/api/orders/${o1.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ deliveryRiderId: 777 }),
  });
  assert.equal(patch1.status, 200);
  assert.equal(unwrap(patch1.json).deliveryRiderId, 777);

  // 3. 5B: Transparent search across all 3 instances
  for (const [nodeId, base] of Object.entries(NODES)) {
    const s = await req(base, `/api/orders?orderNumber=${encodeURIComponent(`${runTag}-C1`)}`);
    assert.equal(s.status, 200);
    const rows = Array.isArray(s.json) ? s.json : s.json.orders || s.json.rows || [];
    assert.equal(rows.length, 1, `Search on ${nodeId} expected 1 row, got ${rows.length}`);
    assert.equal(rows[0].deliveryRiderId, 777);
  }
  evidence.transparent.searchAllNodes = 'PASS';

  // 4. 5C: All 9 normal operational report combinations + invalid report
  for (const [nodeId, base] of Object.entries(NODES)) {
    for (const type of ['summary', 'integrity', 'delivery']) {
      const rep = await req(base, `/api/reports?type=${type}`);
      assert.equal(rep.status, 200, `Report ${type} on ${nodeId} -> ${rep.status}`);
      assert.match(rep.headers.get('content-type') || '', /^text\/plain/);
      assert.ok(rep.text.length > 20, `Empty report ${type} on ${nodeId}`);
    }
    const badRep = await req(base, '/api/reports?type=invalid');
    assert.equal(badRep.status, 400);
  }
  evidence.reports.all9Combinations = 'PASS';

  // 5. 5G: Overlapping cross-app concurrent writes on the same order
  const targetId = o2.id;
  const [wA, wB] = await Promise.all([
    req(NODES.central, `/api/orders/${targetId}`, {
      method: 'PATCH',
      body: JSON.stringify({ userId: 888 }),
    }),
    req(NODES.odd, `/api/orders/${targetId}`, {
      method: 'PATCH',
      body: JSON.stringify({ deliveryRiderId: 999 }),
    }),
  ]);
  assert.equal(wA.status, 200);
  assert.equal(wB.status, 200);
  const afterBoth = await req(NODES.even, `/api/orders/${targetId}`);
  assert.equal(afterBoth.status, 200);
  const afterOrder = unwrap(afterBoth.json);
  assert.equal(afterOrder.userId, 888, 'Lost update on userId!');
  assert.equal(afterOrder.deliveryRiderId, 999, 'Lost update on deliveryRiderId!');
  evidence.concurrency = { targetId, wAMs: wA.ms, wBMs: wB.ms, finalUserId: afterOrder.userId, finalRiderId: afterOrder.deliveryRiderId };

  // 6. Cleanup temporary orders via DELETE and verify 404
  for (const id of createdIds) {
    const del = await req(NODES.central, `/api/orders/${id}`, { method: 'DELETE' });
    assert.equal(del.status, 200, `DELETE /api/orders/${id} -> ${del.status}`);
    const check = await req(NODES.odd, `/api/orders/${id}`);
    assert.equal(check.status, 404, `Deleted order ${id} still readable on odd!`);
  }
  evidence.cleanup = { deletedIds: createdIds, verified404: true };

  console.log(JSON.stringify({ status: 'PASS', evidence }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
