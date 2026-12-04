'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { VALID_NODE_IDS } = require('../config/constants');
const {
  getRecordPlacement,
  validateOrderId,
  withTransactionOnConnection,
  withTransactionOnManager,
} = require('../db');
const { badRequest, serviceUnavailable } = require('../http/errors');

/**
 * Role D — global failure recovery (store-and-forward redo log).
 *
 * Facilities:
 *   - `RecoveryLog` outbox table on every node (sql/04_recovery_log.sql).
 *   - logMissedWrite(): durably records a write that committed on its source node
 *     but did not reach the other copy. Called by the transaction coordinator while
 *     it still holds the global `rr:*` locks, so log order follows lock-grant order.
 *   - replayPendingOperations(): restart/catch-up. Applies pending redo records to
 *     a recovered target in log order, idempotently, under the same global
 *     per-order lock that live writers use (strict 2PL on Node 1).
 *
 * Recovery algorithm (per target node T):
 *   1. Probe T. If unreachable, stop; nothing changes.
 *   2. Collect pending records for T from every reachable outbox; order them by
 *      created_at, then outbox seq.
 *   3. For each record: take GET_LOCK('rr:order:<id>') on Node 1, read T's row,
 *      classify it (already applied / apply / stale), apply the after-image with an
 *      idempotent upsert or delete, then mark the record applied.
 *   4. On the first failure, record attempts/last_error and stop processing T so
 *      later records never overtake an earlier one.
 *
 * Apply and mark-applied touch two databases and are not atomic. That is safe
 * because apply is idempotent: a crash between them only re-applies the same
 * after-image on the next run.
 */

const TABLE = 'RecoveryLog';
const SCHEMA_SQL = fs.readFileSync(
  path.resolve(__dirname, '../../sql/04_recovery_log.sql'),
  'utf8'
);
// Start at the statement itself (line-anchored), not at a mention inside the header comment.
const CREATE_TABLE_SQL = SCHEMA_SQL.slice(SCHEMA_SQL.search(/^CREATE TABLE/m));
const VALID_OPS = new Set(['insert', 'update', 'delete']);
const ORDER_COLUMNS = Object.freeze([
  'id',
  'orderNumber',
  'userId',
  'deliveryDate',
  'deliveryRiderId',
]);
const PROBE_TIMEOUT_MS = 2000;
const DEFAULT_BATCH_LIMIT = 500;
const DEFAULT_INTERVAL_MS = 15000;

function toRow(raw) {
  if (!raw) return null;
  return {
    id: Number(raw.id),
    orderNumber: String(raw.orderNumber),
    userId: Number(raw.userId),
    deliveryDate: String(raw.deliveryDate).slice(0, 10),
    deliveryRiderId: Number(raw.deliveryRiderId),
  };
}

function parseJson(value) {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function sameRow(a, b) {
  const x = toRow(a);
  const y = toRow(b);
  if (!x || !y) return x === y;
  return ORDER_COLUMNS.every((c) => x[c] === y[c]);
}

/**
 * Decides what replay must do with one record, given the target's current row.
 * Returns 'already_applied' | 'apply' | 'stale'.
 */
function classifyEntry(entry, current) {
  if (entry.op === 'delete') {
    return current ? 'apply' : 'already_applied';
  }
  if (current && sameRow(current, entry.after)) {
    return 'already_applied';
  }
  if (entry.op === 'insert') {
    return current ? 'stale' : 'apply';
  }
  // update: the target must still hold the before-image (or have lost the row,
  // in which case the full after-image restores it).
  if (!current || sameRow(current, entry.before)) {
    return 'apply';
  }
  return 'stale';
}

function otherCopy(sourceNode, orderId) {
  return sourceNode === 'central' ? getRecordPlacement(orderId).fragmentNode : 'central';
}

function createRecoveryManager({ config, poolManager, logger = console }) {
  if (!config || !poolManager) {
    throw new TypeError('createRecoveryManager requires config and poolManager');
  }

  const settings = config.recovery || {};
  const intervalMs = Number.isSafeInteger(settings.intervalMs) ? settings.intervalMs : DEFAULT_INTERVAL_MS;
  const ensured = new Set();
  const running = new Map();
  let coordinator = null;
  let timer = null;

  function attachCoordinator(txCoordinator) {
    if (!txCoordinator || typeof txCoordinator.withGlobalLocks !== 'function') {
      throw new TypeError('attachCoordinator requires a coordinator exposing withGlobalLocks');
    }
    coordinator = txCoordinator;
  }

  async function ensureTable(nodeKey) {
    if (ensured.has(nodeKey)) return;
    const probe = () => poolManager.query(
      nodeKey, `SELECT 1 FROM ${TABLE} LIMIT 1`, [], { timeoutMs: PROBE_TIMEOUT_MS }
    );
    try {
      // A pre-provisioned outbox is usable by a DML-only peer account.
      await probe();
    } catch (err) {
      // Only a confirmed missing table permits the legacy lazy-create path.
      // Never treat a denied read, timeout, or connection failure as absence.
      if (err.code !== 'ER_NO_SUCH_TABLE' && err.errno !== 1146) throw err;
      await poolManager.query(nodeKey, CREATE_TABLE_SQL, [], { timeoutMs: PROBE_TIMEOUT_MS * 2 });
      await probe();
    }
    ensured.add(nodeKey);
  }

  async function isReachable(nodeKey) {
    try {
      await poolManager.query(nodeKey, 'SELECT 1 AS ok', [], { timeoutMs: PROBE_TIMEOUT_MS });
      return true;
    } catch {
      return false;
    }
  }

  function validateEntry(entry) {
    if (!entry || !VALID_OPS.has(entry.op)) {
      throw new TypeError('logMissedWrite: op must be insert, update or delete');
    }
    validateOrderId(entry.id);
    if (!VALID_NODE_IDS.includes(entry.sourceNode) || !VALID_NODE_IDS.includes(entry.targetNode)) {
      throw new TypeError('logMissedWrite: invalid source or target node');
    }
    if (entry.sourceNode === entry.targetNode) {
      throw new TypeError('logMissedWrite: source and target must differ');
    }
    if (entry.op !== 'delete' && !entry.after) {
      throw new TypeError('logMissedWrite: insert/update needs an after-image');
    }
  }

  /**
   * Durably records one missed write. Stored on the source node's outbox, falling
   * back to Node 1. Throws if neither accepts it, so a missed write is never lost
   * silently.
   */
  async function logMissedWrite(entry) {
    validateEntry(entry);
    const candidates = [...new Set([entry.sourceNode, 'central'])].filter(
      (n) => n !== entry.targetNode
    );
    const params = [
      entry.op,
      entry.id,
      entry.before ? JSON.stringify(toRow(entry.before)) : null,
      entry.after ? JSON.stringify(toRow(entry.after)) : null,
      entry.sourceNode,
      entry.targetNode,
      String(entry.reason || 'replication_failed').slice(0, 64),
    ];
    let lastErr = null;
    for (const logNode of candidates) {
      try {
        await ensureTable(logNode);
        const [result] = await poolManager.execute(
          logNode,
          `INSERT INTO ${TABLE} (op, order_id, before_json, after_json, source_node, target_node, reason)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          params
        );
        return Object.freeze({ logged: true, logNode, seq: Number(result.insertId), targetNode: entry.targetNode });
      } catch (err) {
        lastErr = err;
        logger.error(`[recovery] outbox insert on ${logNode} failed: ${err.code || ''} ${err.message}`);
      }
    }
    throw serviceUnavailable(
      'Missed write could not be recorded on any reachable node',
      { module: 'recovery', nodeKey: entry.sourceNode },
      lastErr && lastErr.code === 'DB_UNAVAILABLE' ? 'DB_UNAVAILABLE' : 'SERVICE_UNAVAILABLE'
    );
  }

  /**
   * Coordinator hook: decides whether a committed write left a copy behind and,
   * if so, logs it. Never throws; the write already committed.
   */
  async function recordIfMissed({ mutation, failover, replication, reason }) {
    const failed = replication && replication.status === 'failed';
    // An explicit reason means the coordinator decided the write must be logged
    // (degraded mode, or queued behind older missed writes for the same order).
    if (!failover && !failed && !reason) {
      return null;
    }
    const targetNode = otherCopy(mutation.sourceNode, mutation.id);
    try {
      return await logMissedWrite({
        ...mutation,
        targetNode,
        reason: reason || (failover ? 'fragment_unreachable_failover' : 'replication_failed'),
      });
    } catch (err) {
      logger.error(`[recovery] could not log missed ${mutation.op} for order ${mutation.id}`);
      return Object.freeze({ logged: false, targetNode, code: err.code || 'RECOVERY_LOG_FAILED' });
    }
  }

  /**
   * True if `targetNode` still has a pending missed write for `orderId`. Only the
   * outboxes that can hold such an entry are read: the order's other copy (its
   * source) and Node 1 (the fallback outbox). Throws if one of them cannot be
   * read, so the caller can choose the safe answer.
   */
  async function hasPendingFor(targetNode, orderId) {
    if (!VALID_NODE_IDS.includes(targetNode)) {
      throw new TypeError('hasPendingFor: invalid target node');
    }
    validateOrderId(orderId);
    const outboxes = [...new Set([otherCopy(targetNode, orderId), 'central'])].filter(
      (n) => n !== targetNode
    );
    for (const logNode of outboxes) {
      await ensureTable(logNode);
      const [rows] = await poolManager.execute(
        logNode,
        `SELECT seq FROM ${TABLE}
          WHERE order_id = ? AND target_node = ? AND status = 'pending'
          LIMIT 1`,
        [orderId, targetNode]
      );
      if (rows.length > 0) return true;
    }
    return false;
  }

  /**
   * Which of `targets` still have pending missed writes (catchingUp) and which could
   * not be checked because an outbox was skipped or unreadable (unverified).
   */
  async function catchUpStatus(targets, { skip = [] } = {}) {
    const verdicts = await Promise.all(
      targets.map(async (targetNode) => {
        const outboxes = VALID_NODE_IDS.filter((n) => n !== targetNode);
        let unknown = false;
        const found = await Promise.all(
          outboxes.map(async (logNode) => {
            if (skip.includes(logNode)) {
              unknown = true;
              return false;
            }
            try {
              await ensureTable(logNode);
              const [rows] = await poolManager.execute(
                logNode,
                `SELECT seq FROM ${TABLE} WHERE target_node = ? AND status = 'pending' LIMIT 1`,
                [targetNode]
              );
              return rows.length > 0;
            } catch {
              unknown = true;
              return false;
            }
          })
        );
        if (found.some(Boolean)) return 'catchingUp';
        return unknown ? 'unverified' : 'current';
      })
    );
    return {
      catchingUp: targets.filter((_, i) => verdicts[i] === 'catchingUp'),
      unverified: targets.filter((_, i) => verdicts[i] === 'unverified'),
    };
  }

  async function readPending(targetNode, limit) {
    const entries = [];
    const unreachable = [];
    for (const logNode of VALID_NODE_IDS) {
      if (logNode === targetNode) continue;
      try {
        await ensureTable(logNode);
        const [rows] = await poolManager.query(
          logNode,
          `SELECT seq, op, order_id, before_json, after_json, source_node, target_node, created_at
             FROM ${TABLE}
            WHERE target_node = ? AND status = 'pending'
            ORDER BY seq
            LIMIT ?`,
          [targetNode, limit]
        );
        for (const r of rows) {
          entries.push({
            logNode,
            seq: Number(r.seq),
            op: r.op,
            id: Number(r.order_id),
            before: parseJson(r.before_json),
            after: parseJson(r.after_json),
            sourceNode: r.source_node,
            createdAt: new Date(r.created_at).getTime(),
          });
        }
      } catch {
        unreachable.push(logNode);
      }
    }
    entries.sort((a, b) => a.createdAt - b.createdAt || a.logNode.localeCompare(b.logNode) || a.seq - b.seq);
    return { entries, unreachable };
  }

  async function markEntry(entry, status, errMessage = null) {
    if (status === 'failed') {
      await poolManager.execute(
        entry.logNode,
        `UPDATE ${TABLE} SET attempts = attempts + 1, last_error = ? WHERE seq = ?`,
        [String(errMessage || 'unknown').slice(0, 255), entry.seq]
      );
      return;
    }
    await poolManager.execute(
      entry.logNode,
      `UPDATE ${TABLE} SET status = ?, attempts = attempts + 1, applied_at = CURRENT_TIMESTAMP(3), last_error = NULL
        WHERE seq = ? AND status = 'pending'`,
      [status, entry.seq]
    );
  }

  async function applyOne(conn, entry) {
    const [rows] = await conn.execute(
      'SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM Orders WHERE id = ? FOR UPDATE',
      [entry.id]
    );
    const current = toRow(rows[0]);
    const verdict = classifyEntry(entry, current);
    if (verdict !== 'apply') {
      return verdict;
    }
    if (entry.op === 'delete') {
      await conn.execute('DELETE FROM Orders WHERE id = ?', [entry.id]);
      return 'applied';
    }
    const a = toRow(entry.after);
    await conn.execute(
      `INSERT INTO Orders (id, orderNumber, userId, deliveryDate, deliveryRiderId)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE orderNumber = VALUES(orderNumber), userId = VALUES(userId),
         deliveryDate = VALUES(deliveryDate), deliveryRiderId = VALUES(deliveryRiderId)`,
      [a.id, a.orderNumber, a.userId, a.deliveryDate, a.deliveryRiderId]
    );
    return 'applied';
  }

  async function replayEntry(targetNode, entry) {
    const isolation = 'READ COMMITTED';
    const work = (conn) => applyOne(conn, entry);
    // Replay takes the same lock set as a live write of the order (Node 1, then the
    // order's fragment), so it serializes with normal and degraded-mode writers.
    // It still requires Node 1: replay never runs in degraded mode.
    return coordinator.withGlobalLocks(
      [`rr:order:${entry.id}`],
      async ({ lockSession, fragmentSession }) => {
        // Reuse the target's lock session, like a live write, so replay holds one
        // connection per node and applies on the connection that holds the lock.
        const session = targetNode === 'central' ? lockSession : fragmentSession;
        if (session) {
          return withTransactionOnConnection(session.connection, targetNode, isolation, work, {
            onConnectionUnusable: session.markUnusable,
          });
        }
        return withTransactionOnManager(poolManager, targetNode, isolation, work);
      },
      { requireCentral: true }
    );
  }

  async function replayTarget(targetNode, limit) {
    const summary = {
      targetNode,
      status: 'completed',
      applied: 0,
      alreadyApplied: 0,
      skippedStale: 0,
      failed: 0,
      remaining: 0,
      unreachableLogs: [],
      details: [],
    };
    if (!(await isReachable(targetNode))) {
      return { ...summary, status: 'target_unavailable' };
    }
    if (targetNode !== 'central' && !(await isReachable('central'))) {
      // Replay needs the Node 1 lock manager to serialize with live writers.
      return { ...summary, status: 'lock_manager_unavailable' };
    }
    const { entries, unreachable } = await readPending(targetNode, limit);
    summary.unreachableLogs = unreachable;

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      let outcome;
      try {
        outcome = await replayEntry(targetNode, entry);
      } catch (err) {
        summary.failed += 1;
        summary.status = 'stopped_on_error';
        summary.remaining = entries.length - i;
        summary.details.push({ logNode: entry.logNode, seq: entry.seq, op: entry.op, id: entry.id, outcome: 'failed', code: err.code || 'ERROR' });
        await markEntry(entry, 'failed', err.code || err.message).catch(() => {});
        return summary;
      }
      const status = outcome === 'stale' ? 'skipped_stale' : 'applied';
      await markEntry(entry, status);
      if (outcome === 'applied') summary.applied += 1;
      else if (outcome === 'already_applied') summary.alreadyApplied += 1;
      else summary.skippedStale += 1;
      summary.details.push({ logNode: entry.logNode, seq: entry.seq, op: entry.op, id: entry.id, outcome });
    }
    if (unreachable.length > 0) {
      summary.status = 'partial_logs_unreachable';
    }
    return summary;
  }

  /**
   * Replays pending missed writes for one target (or all targets when omitted).
   * At most one replay per target runs at a time on this app instance.
   */
  async function replayPendingOperations({ targetNode, limit = DEFAULT_BATCH_LIMIT } = {}) {
    if (!coordinator) {
      throw serviceUnavailable('Recovery is not wired to the transaction coordinator', { module: 'recovery' });
    }
    if (targetNode !== undefined && !VALID_NODE_IDS.includes(targetNode)) {
      throw badRequest('target must be one of central, odd, even', null, 'VALIDATION_ERROR');
    }
    const targets = targetNode ? [targetNode] : [...VALID_NODE_IDS];
    const results = [];
    for (const t of targets) {
      if (running.has(t)) {
        results.push(await running.get(t));
        continue;
      }
      const run = replayTarget(t, limit).finally(() => running.delete(t));
      running.set(t, run);
      results.push(await run);
    }
    return Object.freeze({ startedBy: config.nodeId, results });
  }

  async function getStatus() {
    const logs = [];
    for (const logNode of VALID_NODE_IDS) {
      try {
        await ensureTable(logNode);
        const [rows] = await poolManager.query(
          logNode,
          `SELECT target_node, status, COUNT(*) AS n FROM ${TABLE} GROUP BY target_node, status`,
          []
        );
        logs.push({
          logNode,
          reachable: true,
          counts: rows.map((r) => ({ targetNode: r.target_node, status: r.status, count: Number(r.n) })),
        });
      } catch {
        logs.push({ logNode, reachable: false, counts: [] });
      }
    }
    return Object.freeze({ servedBy: config.nodeId, logs });
  }

  /** Startup replay plus a periodic catch-up loop for recovered nodes. */
  function start() {
    if (timer || intervalMs <= 0) return;
    const tick = () => {
      replayPendingOperations()
        .then(({ results }) => {
          for (const r of results) {
            if (r.applied || r.skippedStale || r.failed) {
              logger.log(
                `[recovery] ${r.targetNode}: applied=${r.applied} stale=${r.skippedStale} failed=${r.failed} status=${r.status}`
              );
            }
          }
        })
        .catch((err) => logger.error(`[recovery] replay tick failed: ${err.message}`));
    };
    tick();
    timer = setInterval(tick, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return Object.freeze({
    status: 'active',
    attachCoordinator,
    logMissedWrite,
    recordIfMissed,
    hasPendingFor,
    catchUpStatus,
    replayPendingOperations,
    getStatus,
    start,
    stop,
  });
}

module.exports = {
  createRecoveryManager,
  classifyEntry,
  sameRow,
  otherCopy,
};
