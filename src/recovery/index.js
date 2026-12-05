'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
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
 *      recheck that the outbox record is pending, classify/apply it, and settle
 *      it before releasing the shared locks. Partial conflicts are separate
 *      from full application; settled records are never reapplied.
 *   4. On the first failure, record attempts/last_error and stop processing T so
 *      later records never overtake an earlier one.
 *
 * Target commit and outbox settlement are not atomic across databases. A
 * failed settlement leaves pending work. Retry rechecks the row and rival
 * evidence under the locks; this is not an exactly-once crash-atomic protocol.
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
const MUTABLE_COLUMNS = Object.freeze(ORDER_COLUMNS.filter((c) => c !== 'id'));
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

/** Fields the write assigned; older log entries without the list fall back to the changed fields. */
function assignedColumns(entry) {
  const listed = entry.after && entry.after.assignedColumns;
  if (Array.isArray(listed)) {
    return MUTABLE_COLUMNS.filter((c) => listed.includes(c));
  }
  const before = toRow(entry.before);
  const after = toRow(entry.after);
  if (!before || !after) return [...MUTABLE_COLUMNS];
  return MUTABLE_COLUMNS.filter((c) => before[c] !== after[c]);
}

/** True when `rival` (a write from the other copy) happened after `entry`; ties go to central. */
function isLater(rival, entry) {
  if (rival.createdAt !== entry.createdAt) return rival.createdAt > entry.createdAt;
  return rival.sourceNode === 'central';
}

/**
 * Plans an update replay field by field (docs/REPLICATION_DESIGN.md §3.8).
 * `rivals` are logged updates of the same order made on the target copy.
 * A field is applied when the target still holds the entry's old value or the
 * value of an older rival write; a later rival write to the field wins. An
 * update never re-inserts a missing row: ids are never reused (#31), so the row
 * was deleted.
 */
function planUpdate(entry, current, rivals = []) {
  const assigned = assignedColumns(entry);
  const columns = [];
  const supersededColumns = [];
  const unresolvedColumns = [];
  const alreadyMatchingColumns = [];
  if (!current) {
    return { verdict: 'stale', columns, supersededColumns, unresolvedColumns: assigned, alreadyMatchingColumns };
  }
  const before = toRow(entry.before) || {};
  const after = toRow(entry.after);
  for (const c of assigned) {
    if (current[c] === after[c]) {
      alreadyMatchingColumns.push(c);
      continue;
    }
    const competing = rivals.filter((r) => assignedColumns(r).includes(c));
    if (competing.some((r) => isLater(r, entry))) {
      supersededColumns.push(c);
    } else if (current[c] === before[c] || competing.some((r) => toRow(r.after)[c] === current[c])) {
      columns.push(c);
    } else {
      unresolvedColumns.push(c);
    }
  }
  const lost = supersededColumns.length + unresolvedColumns.length;
  const verdict = lost
    ? (columns.length || alreadyMatchingColumns.length ? 'partial' : 'stale')
    : (columns.length ? 'apply' : 'already_applied');
  return { verdict, columns, supersededColumns, unresolvedColumns, alreadyMatchingColumns };
}

/**
 * Decides what replay must do with one record, given the target's current row.
 * Returns 'already_applied' | 'apply' | 'partial' | 'stale'.
 */
function classifyEntry(entry, current, rivals = []) {
  if (entry.op === 'delete') {
    return current ? 'apply' : 'already_applied';
  }
  if (entry.op === 'insert') {
    if (!current) return 'apply';
    return sameRow(current, entry.after) ? 'already_applied' : 'stale';
  }
  return planUpdate(entry, current, rivals).verdict;
}

function otherCopy(sourceNode, orderId) {
  return sourceNode === 'central' ? getRecordPlacement(orderId).fragmentNode : 'central';
}

function isUnresolvedConflictRow(row) {
  if (!row) return false;
  if (row.op === 'insert') return true;
  const note = typeof row.last_error === 'string' ? row.last_error : '';
  const prefix = note.startsWith('PARTIAL_REPLAY:')
    ? 'PARTIAL_REPLAY:'
    : note.startsWith('STALE_REPLAY:')
      ? 'STALE_REPLAY:'
      : null;
  if (!prefix) return true;
  try {
    const parsed = JSON.parse(note.slice(prefix.length));
    return !Array.isArray(parsed.unresolved) || parsed.unresolved.length > 0;
  } catch {
    return true;
  }
}

function resolveUnloggedStatePath(config) {
  const explicit = config && config.recovery && config.recovery.unloggedStatePath;
  if (typeof explicit === 'string' && explicit.trim()) {
    return explicit.trim();
  }
  const dbs = config && config.databases;
  if (!dbs || !dbs.central || !dbs.central.host) return null;
  const sig = VALID_NODE_IDS.map((k) => {
    const db = dbs[k];
    return db ? `${k}=${db.host}:${db.port}/${db.database}` : k;
  }).join('|');
  const hash = crypto.createHash('sha256').update(sig).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), `roadrunner-recovery-unlogged-${hash}.json`);
}

function createRecoveryManager({ config, poolManager, logger = console }) {
  if (!config || !poolManager) {
    throw new TypeError('createRecoveryManager requires config and poolManager');
  }

  const settings = config.recovery || {};
  const intervalMs = Number.isSafeInteger(settings.intervalMs) ? settings.intervalMs : DEFAULT_INTERVAL_MS;
  const unloggedStatePath = resolveUnloggedStatePath(config);
  const ensured = new Set();
  const running = new Map();
  const unloggedTargets = new Set();
  const pendingUnloggedEntries = [];
  let coordinator = null;
  let timer = null;

  function loadPersistedUnlogged() {
    if (!unloggedStatePath || !fs.existsSync(unloggedStatePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(unloggedStatePath, 'utf8'));
      const entries = Array.isArray(raw && raw.entries) ? raw.entries : [];
      for (const item of entries) {
        if (item && VALID_NODE_IDS.includes(item.targetNode)) {
          pendingUnloggedEntries.push(item);
          unloggedTargets.add(item.targetNode);
        }
      }
      const targets = Array.isArray(raw && raw.targets) ? raw.targets : [];
      for (const target of targets) {
        if (VALID_NODE_IDS.includes(target)) unloggedTargets.add(target);
      }
    } catch (err) {
      logger.error(`[recovery] could not load persisted unlogged state: ${err.message}`);
    }
  }

  function savePersistedUnlogged() {
    if (!unloggedStatePath) return;
    try {
      if (pendingUnloggedEntries.length === 0 && unloggedTargets.size === 0) {
        fs.rmSync(unloggedStatePath, { force: true });
        return;
      }
      fs.mkdirSync(path.dirname(unloggedStatePath), { recursive: true });
      fs.writeFileSync(
        unloggedStatePath,
        JSON.stringify({ targets: [...unloggedTargets], entries: pendingUnloggedEntries }, null, 2) + '\n'
      );
    } catch (err) {
      logger.error(`[recovery] could not persist unlogged state: ${err.message}`);
    }
  }

  loadPersistedUnlogged();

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
    if (otherCopy(entry.sourceNode, entry.id) !== entry.targetNode || otherCopy(entry.targetNode, entry.id) !== entry.sourceNode) {
      throw new TypeError(`logMissedWrite: order ${entry.id} does not live on ${entry.sourceNode} and ${entry.targetNode}`);
    }
  }

  function afterJson(entry) {
    if (!entry.after) return null;
    const row = toRow(entry.after);
    if (entry.op === 'update' && Array.isArray(entry.assignedColumns)) {
      row.assignedColumns = MUTABLE_COLUMNS.filter((c) => entry.assignedColumns.includes(c));
    }
    return JSON.stringify(row);
  }

  function outboxParams(entry, defaultReason = 'replication_failed') {
    return [
      entry.op,
      entry.id,
      entry.before ? JSON.stringify(toRow(entry.before)) : null,
      afterJson(entry),
      entry.sourceNode,
      entry.targetNode,
      String(entry.reason || defaultReason).slice(0, 64),
    ];
  }

  /**
   * Stages a pending recovery entry inside an active source-node InnoDB transaction
   * so committed writes survive post-commit replication or logging failures.
   */
  async function stagePendingInTx(conn, entry) {
    validateEntry(entry);
    const [result] = await conn.execute(
      `INSERT INTO ${TABLE} (op, order_id, before_json, after_json, source_node, target_node, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      outboxParams(entry, 'in_flight')
    );
    return Object.freeze({
      logged: true,
      logNode: entry.sourceNode,
      seq: Number(result.insertId),
      targetNode: entry.targetNode,
    });
  }

  async function settleStagedPending(staged) {
    if (!staged || !staged.logNode || !Number.isSafeInteger(staged.seq)) return false;
    try {
      const [result] = await poolManager.execute(
        staged.logNode,
        `DELETE FROM ${TABLE} WHERE seq = ? AND status = 'pending' AND reason = 'in_flight'`,
        [staged.seq]
      );
      return Number(result.affectedRows) > 0;
    } catch (err) {
      logger.error(`[recovery] could not settle staged entry ${staged.logNode}#${staged.seq}: ${err.message}`);
      return false;
    }
  }

  async function updateStagedReason(staged, reason) {
    if (!staged || !staged.logNode || !Number.isSafeInteger(staged.seq)) return false;
    try {
      await poolManager.execute(
        staged.logNode,
        `UPDATE ${TABLE} SET reason = ? WHERE seq = ? AND status = 'pending'`,
        [String(reason || 'replication_failed').slice(0, 64), staged.seq]
      );
      return true;
    } catch (err) {
      logger.error(`[recovery] could not update staged entry ${staged.logNode}#${staged.seq}: ${err.message}`);
      return false;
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
    const params = outboxParams(entry);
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
      unloggedTargets.add(targetNode);
      pendingUnloggedEntries.push({
        op: mutation.op,
        id: mutation.id,
        before: mutation.before ? toRow(mutation.before) : null,
        after: mutation.after ? { ...toRow(mutation.after), ...(Array.isArray(mutation.assignedColumns) ? { assignedColumns: mutation.assignedColumns } : {}) } : null,
        sourceNode: mutation.sourceNode,
        targetNode,
        errorCode: err.code || 'RECOVERY_LOG_FAILED',
      });
      savePersistedUnlogged();
      logger.error(`[recovery] could not log missed ${mutation.op} for order ${mutation.id}`);
      return Object.freeze({ logged: false, targetNode, code: err.code || 'RECOVERY_LOG_FAILED' });
    }
  }

  async function syncPendingUnlogged() {
    if (pendingUnloggedEntries.length === 0) return;
    const remaining = [];
    for (const item of pendingUnloggedEntries) {
      const candidates = [...new Set([item.sourceNode, 'central'])].filter((n) => n !== item.targetNode);
      const note = `LOGGING_FAILED:${JSON.stringify({ code: item.errorCode || 'RECOVERY_LOG_FAILED' })}`;
      let synced = false;
      for (const logNode of candidates) {
        try {
          await ensureTable(logNode);
          const [insertResult] = await poolManager.execute(
            logNode,
            `INSERT INTO ${TABLE} (op, order_id, before_json, after_json, source_node, target_node, reason)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            outboxParams(item, 'logging_failed')
          );
          const seq = Number(insertResult.insertId);
          await markEntry({ logNode, seq }, 'skipped_stale', note);
          synced = true;
          break;
        } catch {
          // Try next outbox or keep persisted for a later sync attempt.
        }
      }
      if (!synced) remaining.push(item);
    }
    if (remaining.length !== pendingUnloggedEntries.length) {
      pendingUnloggedEntries.length = 0;
      pendingUnloggedEntries.push(...remaining);
      unloggedTargets.clear();
      for (const item of pendingUnloggedEntries) {
        unloggedTargets.add(item.targetNode);
      }
      savePersistedUnlogged();
    }
  }

  /**
   * True if `targetNode` still has a pending missed write for `orderId`. Only the
   * outboxes that can hold such an entry are read: the order's other copy (its
   * source) and Node 1 (the fallback outbox). Throws if one of them cannot be
   * read, so the caller can choose the safe answer.
   */
  async function hasPendingFor(targetNode, orderId, opts = {}) {
    if (!VALID_NODE_IDS.includes(targetNode)) {
      throw new TypeError('hasPendingFor: invalid target node');
    }
    validateOrderId(orderId);
    const exclude = opts && opts.exclude;
    const outboxes = [...new Set([otherCopy(targetNode, orderId), 'central'])].filter(
      (n) => n !== targetNode
    );
    for (const logNode of outboxes) {
      await ensureTable(logNode);
      const excludeSelf =
        exclude && exclude.logNode === logNode && Number.isSafeInteger(exclude.seq);
      const [rows] = await poolManager.execute(
        logNode,
        excludeSelf
          ? `SELECT seq FROM ${TABLE}
              WHERE order_id = ? AND target_node = ? AND status = 'pending' AND seq <> ?
              LIMIT 1`
          : `SELECT seq FROM ${TABLE}
              WHERE order_id = ? AND target_node = ? AND status = 'pending'
              LIMIT 1`,
        excludeSelf ? [orderId, targetNode, exclude.seq] : [orderId, targetNode]
      );
      if (rows.length > 0) return true;
    }
    return false;
  }

  /**
   * Which of `targets` still have pending missed writes (catchingUp) and which could
   * not be confirmed current because an outbox was skipped, unreadable, or holds
   * unresolved recovery conflicts or failed recovery logging (unverified).
   */
  async function catchUpStatus(targets, { skip = [] } = {}) {
    await syncPendingUnlogged();
    const verdicts = await Promise.all(
      targets.map(async (targetNode) => {
        let unknown = unloggedTargets.has(targetNode);
        const found = await Promise.all(
          VALID_NODE_IDS.map(async (logNode) => {
            const canHoldPending = logNode !== targetNode;
            if (skip.includes(logNode)) {
              if (canHoldPending) unknown = true;
              return false;
            }
            try {
              await ensureTable(logNode);
              if (canHoldPending) {
                const [pendingRows] = await poolManager.execute(
                  logNode,
                  `SELECT seq FROM ${TABLE} WHERE target_node = ? AND status = 'pending' LIMIT 1`,
                  [targetNode]
                );
                if (pendingRows.length > 0) return true;
              }
              const [conflictRows] = await poolManager.execute(
                logNode,
                `SELECT op, last_error FROM ${TABLE}
                  WHERE status = 'skipped_stale' AND (target_node = ? OR source_node = ?)`,
                [targetNode, targetNode]
              );
              if (conflictRows.some(isUnresolvedConflictRow)) {
                unknown = true;
              }
              return false;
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
          `SELECT seq, op, order_id, before_json, after_json, source_node, target_node, reason, created_at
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
            reason: r.reason || null,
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

  // Settle successful replay inside the same shared per-order lock.
  async function markEntry(entry, status, errMessage = null, execute = poolManager.execute.bind(poolManager, entry.logNode)) {
    if (status === 'failed') {
      await execute(
        `UPDATE ${TABLE} SET attempts = attempts + 1, last_error = ? WHERE seq = ? AND status = 'pending'`,
        [String(errMessage || 'unknown').slice(0, 255), entry.seq]
      );
      return;
    }
    const [result] = await execute(
      `UPDATE ${TABLE} SET status = ?, attempts = attempts + 1, applied_at = CURRENT_TIMESTAMP(3), last_error = ?
        WHERE seq = ? AND status = 'pending'`,
      [status, errMessage, entry.seq]
    );
    if (result.affectedRows !== 1) {
      throw serviceUnavailable('Recovery entry settlement was not confirmed', { module: 'recovery', nodeKey: entry.logNode }, 'RECOVERY_SETTLEMENT_UNCONFIRMED');
    }
  }

  /** Updates of the same order logged in the opposite direction, in any status. */
  async function readRivals(entry) {
    const outboxes = [...new Set([otherCopy(entry.sourceNode, entry.id), 'central'])].filter(
      (n) => n !== entry.sourceNode
    );
    const rivals = [];
    for (const logNode of outboxes) {
      await ensureTable(logNode);
      const [rows] = await poolManager.execute(
        logNode,
        `SELECT seq, source_node, before_json, after_json, created_at FROM ${TABLE}
          WHERE order_id = ? AND target_node = ? AND op = 'update'`,
        [entry.id, entry.sourceNode]
      );
      for (const r of rows) {
        rivals.push({
          op: 'update',
          sourceNode: r.source_node,
          before: parseJson(r.before_json),
          after: parseJson(r.after_json),
          createdAt: new Date(r.created_at).getTime(),
        });
      }
    }
    return rivals;
  }

  async function applyOne(conn, entry, rivals) {
    const [rows] = await conn.execute(
      'SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM Orders WHERE id = ? FOR UPDATE',
      [entry.id]
    );
    const current = toRow(rows[0]);
    if (entry.op === 'update') {
      const plan = planUpdate(entry, current, rivals);
      const a = toRow(entry.after);
      if (plan.columns.length > 0) {
        await conn.execute(
          `UPDATE Orders SET ${plan.columns.map((c) => `\`${c}\` = ?`).join(', ')} WHERE id = ?`,
          [...plan.columns.map((c) => a[c]), entry.id]
        );
      }
      const extraUnresolved = [];
      const extraSuperseded = [];
      if (current) {
        const afterUpdate = { ...current };
        for (const c of plan.columns) afterUpdate[c] = a[c];
        const assigned = new Set(assignedColumns(entry));
        for (const c of MUTABLE_COLUMNS) {
          if (assigned.has(c) || afterUpdate[c] === a[c]) continue;
          const competing = rivals.filter((r) => assignedColumns(r).includes(c));
          if (competing.some((r) => toRow(r.after)[c] === afterUpdate[c])) {
            extraSuperseded.push(c);
          } else {
            extraUnresolved.push(c);
          }
        }
      }
      const unresolvedColumns = [...plan.unresolvedColumns, ...extraUnresolved];
      const supersededColumns = [...plan.supersededColumns, ...extraSuperseded];
      let outcome;
      if (unresolvedColumns.length > 0) {
        outcome =
          plan.columns.length > 0 || plan.alreadyMatchingColumns.length > 0
            ? 'partially_applied'
            : 'stale';
      } else {
        outcome =
          plan.verdict === 'apply'
            ? 'applied'
            : plan.verdict === 'partial'
              ? 'partially_applied'
              : plan.verdict;
      }
      return {
        outcome,
        appliedColumns: plan.columns,
        supersededColumns,
        unresolvedColumns,
        alreadyMatchingColumns: plan.alreadyMatchingColumns,
      };
    }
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
    // A fetched batch contains candidates; another app may settle one first.
    return coordinator.withGlobalLocks(
      [`rr:order:${entry.id}`],
      async ({ lockSession, fragmentSession, coordination }) => {
        if (coordination && (!lockSession || !fragmentSession)) {
          throw serviceUnavailable('Both order copies must be locked for replay', { module: 'recovery' }, 'RECOVERY_LOCKS_UNAVAILABLE');
        }
        const logSession = entry.logNode === 'central' ? lockSession : fragmentSession;
        const executeLog = logSession
          ? logSession.connection.execute.bind(logSession.connection)
          : poolManager.execute.bind(poolManager, entry.logNode);
        const [logRows] = await executeLog(
          `SELECT status FROM ${TABLE} WHERE seq = ? AND order_id = ? AND target_node = ?`,
          [entry.seq, entry.id, targetNode]
        );
        if (logRows.length === 0 && entry.reason === 'in_flight') {
          return { outcome: 'already_handled', settledStatus: 'applied' };
        }
        if (logRows.length !== 1 || !['pending', 'applied', 'skipped_stale'].includes(logRows[0].status)) {
          throw serviceUnavailable('Recovery entry identity or status could not be verified', { module: 'recovery', nodeKey: entry.logNode }, 'RECOVERY_ENTRY_UNVERIFIED');
        }
        if (logRows[0].status !== 'pending') {
          return { outcome: 'already_handled', settledStatus: logRows[0].status };
        }
        const rivals = entry.op === 'update' ? await readRivals(entry) : [];
        const work = (conn) => applyOne(conn, entry, rivals);
        const session = targetNode === 'central' ? lockSession : fragmentSession;
        const result = session
          ? await withTransactionOnConnection(session.connection, targetNode, isolation, work, {
              onConnectionUnusable: session.markUnusable,
            })
          : await withTransactionOnManager(poolManager, targetNode, isolation, work);
        const details = typeof result === 'string' ? { outcome: result } : result;
        // Keep the three-state schema; partial changes are NOT full applies.
        const partial = details.outcome === 'partially_applied';
        const stale = details.outcome === 'stale';
        const status = partial || stale ? 'skipped_stale' : 'applied';
        const note = partial || stale
          ? (partial ? 'PARTIAL_REPLAY:' : 'STALE_REPLAY:') + JSON.stringify({
              applied: details.appliedColumns || [],
              superseded: details.supersededColumns || [],
              unresolved: details.unresolvedColumns || [],
              matching: details.alreadyMatchingColumns || [],
            })
          : null;
        // Target commit and outbox settlement are separate operations; hold
        // both locks across them and never advance the batch on an error.
        await markEntry(entry, status, note, executeLog);
        return details;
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
      alreadyHandled: 0,
      partiallyApplied: 0,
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
      if (outcome.outcome === 'applied') summary.applied += 1;
      else if (outcome.outcome === 'already_applied') summary.alreadyApplied += 1;
      else if (outcome.outcome === 'already_handled') summary.alreadyHandled += 1;
      else if (outcome.outcome === 'partially_applied') summary.partiallyApplied += 1;
      else summary.skippedStale += 1;
      summary.details.push({ logNode: entry.logNode, seq: entry.seq, op: entry.op, id: entry.id, ...outcome });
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
    await syncPendingUnlogged();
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
    await syncPendingUnlogged();
    const logs = [];
    for (const logNode of VALID_NODE_IDS) {
      try {
        await ensureTable(logNode);
        const [rows] = await poolManager.query(
          logNode,
          `SELECT target_node,
             CASE WHEN status = 'skipped_stale' AND last_error LIKE 'PARTIAL_REPLAY:%'
                  THEN 'partially_applied' ELSE status END AS status, COUNT(*) AS n
             FROM ${TABLE}
             GROUP BY target_node,
               CASE WHEN status = 'skipped_stale' AND last_error LIKE 'PARTIAL_REPLAY:%'
                    THEN 'partially_applied' ELSE status END`,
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
            if (r.applied || r.partiallyApplied || r.skippedStale || r.failed) {
              logger.log(
                `[recovery] ${r.targetNode}: applied=${r.applied} partial=${r.partiallyApplied} stale=${r.skippedStale} failed=${r.failed} status=${r.status}`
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
    ensureTable,
    stagePendingInTx,
    settleStagedPending,
    updateStagedReason,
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
