'use strict';

const FIXTURE_PREFIX = 'MCO2-TEST-';

/**
 * Creates one fixture order through the real write path (global ID allocation
 * on central, then replication to the fragment), so every fixture exists on
 * both of its copies before a case starts.
 */
async function createFixture(coordinator, tag) {
  const result = await coordinator.createOrder({
    orderNumber: `${FIXTURE_PREFIX}${tag}`.slice(0, 50),
    userId: 1,
    deliveryDate: '2026-12-01',
    deliveryRiderId: 100,
  });
  if (result.replication.status !== 'applied') {
    throw new Error(
      `Fixture ${result.order.id} was not replicated (status ${result.replication.status}); cases need both copies`
    );
  }
  return result.order;
}

function parityOf(id) {
  return Number(id) % 2 === 1 ? 'odd' : 'even';
}

/**
 * Returns a fresh fixture on the requested fragment ('odd' or 'even'; null = any).
 * IDs are allocated globally, so a fixture of the other parity is kept in
 * `spares` for the next request instead of being wasted.
 */
async function takeFixture(coordinator, spares, parity, nextTag) {
  if (parity && spares[parity] && spares[parity].length > 0) return spares[parity].shift();
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const order = await createFixture(coordinator, nextTag());
    if (!parity || parityOf(order.id) === parity) return order;
    (spares[parityOf(order.id)] ||= []).push(order);
  }
  throw new Error(`Could not allocate a ${parity} fixture after 4 attempts`);
}

/**
 * Removes harness fixtures created by `runTag` from all three nodes (or all
 * `MCO2-TEST-%` fixtures when `runTag` is omitted). Scoping by `runTag` avoids
 * interfering with another member's concurrent experiment fixtures.
 */
async function removeFixtures(poolManager, runTag = null) {
  const pattern = runTag ? `${FIXTURE_PREFIX}${runTag}-%` : `${FIXTURE_PREFIX}%`;
  let removed = 0;
  for (const nodeKey of ['central', 'odd', 'even']) {
    const [result] = await poolManager.execute(
      nodeKey,
      'DELETE FROM Orders WHERE orderNumber LIKE ?',
      [pattern]
    );
    removed += result.affectedRows || 0;
  }
  return removed;
}

async function readCopies(poolManager, placement) {
  const out = {};
  for (const nodeKey of placement.nodes) {
    const [rows] = await poolManager.execute(
      nodeKey,
      'SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM Orders WHERE id = ?',
      [placement.orderId]
    );
    out[nodeKey] = rows[0] ? { ...rows[0] } : null;
  }
  return out;
}

function copiesConverged(copies) {
  const values = Object.values(copies).map((row) => JSON.stringify(row));
  return values.every((v) => v === values[0]);
}

module.exports = {
  FIXTURE_PREFIX,
  createFixture,
  takeFixture,
  parityOf,
  removeFixtures,
  readCopies,
  copiesConverged,
};
