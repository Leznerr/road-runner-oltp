'use strict';

const fs = require('node:fs');
const path = require('node:path');

const NODES = Object.freeze(['central', 'odd', 'even']);

function normalizeIds(ids) {
  if (!Array.isArray(ids)) return [];
  const out = [];
  for (const id of ids) {
    const n = Number(id);
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw new Error(`Invalid fixture order id for scoped cleanup: ${id}`);
    }
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

function assertRunTag(runTag) {
  if (typeof runTag !== 'string' || runTag.trim().length < 6) {
    throw new Error(`cleanupVerifiedRun requires a unique runTag (>= 6 chars); received "${runTag}"`);
  }
}

function parseOrderNumberFromJson(raw) {
  if (!raw) return null;
  try {
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return obj && typeof obj.orderNumber === 'string' ? obj.orderNumber : null;
  } catch {
    return null;
  }
}

/**
 * Reads RecoveryLog and surviving Orders rows for `ids` across all nodes
 * without deleting anything. Fails closed when any node is unreachable, any
 * entry is not 'applied', or any Orders/RecoveryLog record is not owned by `runTag`.
 */
async function inspectRunSettlement(poolManager, ids, { runTag = null } = {}) {
  const safeIds = normalizeIds(ids);
  const entries = [];
  const unreachableNodes = [];
  const ownershipMismatches = [];

  if (safeIds.length === 0) {
    return { allSettled: true, entries, unresolved: [], unreachableNodes, ownershipMismatches };
  }

  const idList = safeIds.join(',');
  for (const nodeKey of NODES) {
    try {
      const [rows] = await poolManager.query(
        nodeKey,
        `SELECT seq, op, order_id, before_json, after_json, source_node, target_node, reason, status, attempts, last_error
           FROM RecoveryLog
          WHERE order_id IN (${idList})
          ORDER BY seq`
      );
      for (const r of rows) {
        const orderNumber =
          parseOrderNumberFromJson(r.after_json) || parseOrderNumberFromJson(r.before_json);
        if (runTag && (!orderNumber || !orderNumber.startsWith(runTag))) {
          ownershipMismatches.push({
            table: 'RecoveryLog',
            nodeKey,
            seq: Number(r.seq),
            orderId: Number(r.order_id),
            orderNumber: orderNumber || null,
          });
        }
        entries.push({
          logNode: nodeKey,
          seq: Number(r.seq),
          op: r.op,
          id: Number(r.order_id),
          orderNumber,
          sourceNode: r.source_node,
          targetNode: r.target_node,
          reason: r.reason || null,
          status: r.status,
          attempts: Number(r.attempts || 0),
          lastError: r.last_error || null,
        });
      }
      if (runTag) {
        const [orderRows] = await poolManager.query(
          nodeKey,
          `SELECT id, orderNumber FROM Orders WHERE id IN (${idList})`
        );
        for (const o of orderRows) {
          if (typeof o.orderNumber !== 'string' || !o.orderNumber.startsWith(runTag)) {
            ownershipMismatches.push({
              table: 'Orders',
              nodeKey,
              orderId: Number(o.id),
              orderNumber: o.orderNumber || null,
            });
          }
        }
      }
    } catch (err) {
      if (err.code === 'ER_NO_SUCH_TABLE') continue;
      unreachableNodes.push({ nodeKey, code: err.code || err.name, message: err.message });
    }
  }

  const unresolved = entries.filter((e) => e.status !== 'applied');
  const allSettled =
    unreachableNodes.length === 0 &&
    unresolved.length === 0 &&
    ownershipMismatches.length === 0;
  return { allSettled, entries, unresolved, unreachableNodes, ownershipMismatches };
}

function defaultPreserveEvidence(outDir, runTag, diagnostic) {
  fs.mkdirSync(outDir, { recursive: true });
  const safeName = runTag.replace(/[^A-Za-z0-9_-]/g, '_');
  const file = path.join(outDir, `failed_run_${safeName}.json`);
  fs.writeFileSync(file, JSON.stringify(diagnostic, null, 2) + '\n');
  return file;
}

/**
 * Fail-closed conditional cleanup: deletes ONLY the current run's verified
 * fixture IDs (`ids` + exact `runTag` prefix), and refuses to delete any
 * fixture or RecoveryLog entry unless restoration succeeded, reconciliation
 * passed, and all recovery entries for `ids` are confirmed 'applied'.
 */
async function cleanupVerifiedRun({
  poolManager,
  ids,
  runTag,
  reconciled,
  restorationOk = true,
  preserveFailure = null,
  preserveDir = null,
}) {
  const safeIds = normalizeIds(ids);
  assertRunTag(runTag);

  const settlement = await inspectRunSettlement(poolManager, safeIds, { runTag });
  const reasons = [];
  if (restorationOk !== true) reasons.push('service restoration failed');
  if (reconciled !== true) reasons.push('reconciliation checks did not pass');
  if (settlement.unreachableNodes.length > 0) {
    reasons.push(`unreachable recovery log node(s): ${settlement.unreachableNodes.map((u) => u.nodeKey).join(', ')}`);
  }
  if (settlement.unresolved.length > 0) {
    reasons.push(`${settlement.unresolved.length} unresolved RecoveryLog entry(s) left intact`);
  }
  if (settlement.ownershipMismatches.length > 0) {
    reasons.push(`${settlement.ownershipMismatches.length} fixture ownership mismatch(es) for runTag ${runTag}`);
  }

  const preserve = (diagnostic) => {
    if (typeof preserveFailure === 'function') return preserveFailure(diagnostic);
    if (preserveDir) return defaultPreserveEvidence(preserveDir, runTag, diagnostic);
    return null;
  };

  if (reasons.length > 0) {
    const diagnostic = {
      preservedAt: new Date().toISOString(),
      runTag,
      ids: safeIds,
      restorationOk,
      reconciled,
      reasons,
      settlement,
    };
    const preservedPath = preserve(diagnostic);
    return {
      ok: false,
      cleaned: false,
      preserved: true,
      preservedPath,
      reason: reasons.join('; '),
      settlement,
    };
  }

  try {
    const idList = safeIds.join(',');
    const likePrefix = `${runTag}%`;
    for (const nodeKey of NODES) {
      if (safeIds.length > 0) {
        await poolManager
          .query(nodeKey, `DELETE FROM RecoveryLog WHERE order_id IN (${idList})`)
          .catch((err) => {
            if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
          });
        await poolManager.execute(
          nodeKey,
          `DELETE FROM Orders WHERE id IN (${idList}) AND orderNumber LIKE ?`,
          [likePrefix]
        );
      } else {
        await poolManager.execute(nodeKey, 'DELETE FROM Orders WHERE orderNumber LIKE ?', [likePrefix]);
      }

      if (safeIds.length > 0) {
        const [[leftOrders]] = await poolManager.execute(
          nodeKey,
          `SELECT COUNT(*) AS n FROM Orders WHERE id IN (${idList}) OR orderNumber LIKE ?`,
          [likePrefix]
        );
        if (Number(leftOrders.n) > 0) {
          throw new Error(`Residual fixture rows remained on ${nodeKey} after scoped cleanup (${leftOrders.n})`);
        }
        try {
          const [[leftLogs]] = await poolManager.query(
            nodeKey,
            `SELECT COUNT(*) AS n FROM RecoveryLog WHERE order_id IN (${idList})`
          );
          if (Number(leftLogs.n) > 0) {
            throw new Error(`Residual RecoveryLog rows remained on ${nodeKey} after scoped cleanup (${leftLogs.n})`);
          }
        } catch (err) {
          if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
        }
      }
    }
    return { ok: true, cleaned: true, preserved: false, deletedIds: safeIds, settlement };
  } catch (err) {
    const diagnostic = {
      preservedAt: new Date().toISOString(),
      runTag,
      ids: safeIds,
      restorationOk,
      reconciled,
      reasons: [`cleanup execution error: ${err.message}`],
      settlement,
    };
    const preservedPath = preserve(diagnostic);
    return {
      ok: false,
      cleaned: false,
      preserved: true,
      preservedPath,
      reason: `cleanup execution error: ${err.message}`,
      settlement,
    };
  }
}

module.exports = {
  normalizeIds,
  assertRunTag,
  inspectRunSettlement,
  cleanupVerifiedRun,
};
