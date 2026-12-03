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
  removeFixtures,
  readCopies,
  copiesConverged,
};
