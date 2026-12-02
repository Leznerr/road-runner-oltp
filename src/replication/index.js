'use strict';

const { performance } = require('node:perf_hooks');
const { VALID_NODE_IDS, BOUNDS } = require('../config/constants');
const {
  getRecordPlacement,
  sanitizeDatabaseError,
  validateOrderId,
  withTransactionOnManager,
} = require('../db');

/**
 * Role C — two-way replication between Node 1 (central) and its fragments.
 *
 * Topology: every order has exactly two copies, Node 1 and its parity fragment
 * (odd ids on Node 2, even ids on Node 3). A write commits first on one copy (the
 * write node chosen by the transaction coordinator) and is then propagated to the
 * other copy by `replicateMutation`:
 *   - central -> fragment when the write committed on Node 1;
 *   - fragment -> central when the write committed on Node 2 or Node 3.
 *
 * Propagation is synchronous and eager with respect to the client: the coordinator
 * calls it after the local COMMIT and before it releases the global per-order lock,
 * so writes to the same order are propagated in the same order they committed and
 * no second writer can interleave between a commit and its propagation.
 *
 * Apply rules (all run in one local transaction on the target copy):
 *   insert  upsert the full row image (a retry of the same insert is a no-op).
 *   update  apply only the columns this write changed (column delta from the
 *           before/after images). Columns the write did not touch are left alone,
 *           so a stale source copy can never roll back a newer value on the target.
 *           If the target is missing the row, the full after image is inserted.
 *           If the target already holds the new values, nothing is written.
 *   delete  delete by id; deleting a row that is already gone is success.
 * Every rule is idempotent, so Role D can replay a logged mutation safely.
 *
 * Throwing means "not propagated": the coordinator keeps the source commit and
 * reports `replication.status = 'failed'` for recovery to replay.
 *
 * This module never takes `rr:*` global locks: it always runs inside the caller's
 * critical section (see docs/CONCURRENCY_DESIGN.md §4.2).
 */

const REPLICATION_ISOLATION_LEVEL = 'READ COMMITTED';
const ORDER_COLUMNS = Object.freeze(['id', 'orderNumber', 'userId', 'deliveryDate', 'deliveryRiderId']);
const MUTABLE_COLUMNS = Object.freeze(ORDER_COLUMNS.filter((c) => c !== 'id'));
const SELECT_COLUMNS = ORDER_COLUMNS.map((c) => `\`${c}\``).join(', ');
const OPS = new Set(['insert', 'update', 'delete']);
const EVENT_LOG_SIZE = 200;

class ReplicationError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ReplicationError';
    this.code = code;
  }
}

/** Central replicates to the row's parity fragment; a fragment replicates to central. */
function resolveTargetNode(id, sourceNode) {
  const placement = getRecordPlacement(id);
  if (sourceNode === 'central') {
    return placement.fragmentNode;
  }
  if (sourceNode === placement.fragmentNode) {
    return 'central';
  }
  throw new ReplicationError(
    `Order ${id} does not belong to fragment ${sourceNode}`,
    'REPLICATION_WRONG_FRAGMENT'
  );
}

function assertRowImage(row, id, label) {
  if (!row || typeof row !== 'object') {
    throw new ReplicationError(`Mutation for order ${id} is missing its ${label} image`, 'REPLICATION_INVALID');
  }
  if (Number(row.id) !== id) {
    throw new ReplicationError(`The ${label} image does not match order ${id}`, 'REPLICATION_INVALID');
  }
  for (const column of MUTABLE_COLUMNS) {
    if (row[column] === undefined || row[column] === null) {
      throw new ReplicationError(`The ${label} image lacks column ${column}`, 'REPLICATION_INVALID');
    }
  }
}

function validateMutation(mutation) {
  if (!mutation || typeof mutation !== 'object' || !OPS.has(mutation.op)) {
    throw new ReplicationError('Mutation must have op insert, update or delete', 'REPLICATION_INVALID');
  }
  if (!VALID_NODE_IDS.includes(mutation.sourceNode)) {
    throw new ReplicationError('Mutation has an invalid sourceNode', 'REPLICATION_INVALID');
  }
  const id = validateOrderId(mutation.id);
  if (mutation.op === 'insert' || mutation.op === 'update') {
    assertRowImage(mutation.after, id, 'after');
  }
  if (mutation.op === 'update') {
    assertRowImage(mutation.before, id, 'before');
  }
  return id;
}

function sameValue(a, b) {
  return String(a) === String(b);
}

/** Columns whose value this write changed (before -> after). */
function changedColumns(before, after) {
  return MUTABLE_COLUMNS.filter((c) => !sameValue(before[c], after[c]));
}

/** Columns where the target copy disagrees with the source's after image. */
function differingColumns(targetRow, after) {
  return MUTABLE_COLUMNS.filter((c) => !sameValue(targetRow[c], after[c]));
}

async function selectForUpdate(conn, id) {
  const [rows] = await conn.execute(`SELECT ${SELECT_COLUMNS} FROM Orders WHERE id = ? FOR UPDATE`, [id]);
  return rows[0] || null;
}

async function insertRow(conn, row) {
  await conn.execute(`INSERT INTO Orders (${SELECT_COLUMNS}) VALUES (?, ?, ?, ?, ?)`, [
    row.id,
    row.orderNumber,
    row.userId,
    row.deliveryDate,
    row.deliveryRiderId,
  ]);
}

async function updateColumns(conn, id, columns, values) {
  const assignments = columns.map((c) => `\`${c}\` = ?`).join(', ');
  await conn.execute(`UPDATE Orders SET ${assignments} WHERE id = ?`, [
    ...columns.map((c) => values[c]),
    id,
  ]);
}

/**
 * Applies one mutation to the target copy. Returns
 * { action, columns, divergedColumns } where action is 'inserted', 'updated',
 * 'deleted' or 'already-applied'. `divergedColumns` lists columns that still
 * differ after an update because the source wrote on an older copy of them
 * (the target keeps its newer value; recovery reconciles the source).
 */
async function applyMutation(conn, id, mutation) {
  if (mutation.op === 'delete') {
    const [result] = await conn.execute('DELETE FROM Orders WHERE id = ?', [id]);
    return { action: result.affectedRows > 0 ? 'deleted' : 'already-applied', columns: [], divergedColumns: [] };
  }

  const { after } = mutation;
  const current = await selectForUpdate(conn, id);

  if (!current) {
    await insertRow(conn, after);
    return { action: 'inserted', columns: [...MUTABLE_COLUMNS], divergedColumns: [] };
  }

  // An insert carries a freshly allocated id: the full image is authoritative.
  // An update only carries the columns it changed.
  const owned = mutation.op === 'insert' ? MUTABLE_COLUMNS : changedColumns(mutation.before, after);
  const pending = owned.filter((c) => !sameValue(current[c], after[c]));

  if (pending.length > 0) {
    await updateColumns(conn, id, pending, after);
  }
  const merged = { ...current };
  for (const c of pending) merged[c] = after[c];

  return {
    action: pending.length > 0 ? 'updated' : 'already-applied',
    columns: pending,
    divergedColumns: differingColumns(merged, after),
  };
}

function createReplicationManager({ config, poolManager }) {
  if (!config || !poolManager) {
    throw new TypeError('createReplicationManager requires config and poolManager');
  }

  const lockWaitTimeoutS =
    (config.transactions && config.transactions.lockTimeoutS) || BOUNDS.DEFAULT_LOCK_TIMEOUT_S;
  const secrets = typeof poolManager.secrets === 'function' ? poolManager.secrets() : [];
  const events = [];
  let sequence = 0;

  function record(event) {
    sequence += 1;
    events.push(Object.freeze({ seq: sequence, ...event }));
    if (events.length > EVENT_LOG_SIZE) {
      events.shift();
    }
  }

  async function replicateMutation(mutation) {
    const startedAt = performance.now();
    let id = null;
    let targetNode = null;
    try {
      id = validateMutation(mutation);
      targetNode = resolveTargetNode(id, mutation.sourceNode);
      const applied = await withTransactionOnManager(
        poolManager,
        targetNode,
        REPLICATION_ISOLATION_LEVEL,
        async (conn) => {
          await conn.query('SET SESSION innodb_lock_wait_timeout = ?', [lockWaitTimeoutS]);
          return applyMutation(conn, id, mutation);
        }
      );
      const outcome = Object.freeze({
        status: 'applied',
        targetNode,
        action: applied.action,
        columns: Object.freeze(applied.columns),
        divergedColumns: Object.freeze(applied.divergedColumns),
      });
      record({
        at: new Date().toISOString(),
        op: mutation.op,
        id,
        sourceNode: mutation.sourceNode,
        targetNode,
        committedAt: mutation.committedAt || null,
        status: 'applied',
        action: applied.action,
        columns: outcome.columns,
        divergedColumns: outcome.divergedColumns,
        durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
      });
      return outcome;
    } catch (rawErr) {
      // Once the target is known the failure is a database failure on that node;
      // normalize it so its code and message are classified and redacted.
      const err = targetNode ? sanitizeDatabaseError(rawErr, targetNode, {}, secrets) : rawErr;
      record({
        at: new Date().toISOString(),
        op: mutation && mutation.op,
        id,
        sourceNode: mutation && mutation.sourceNode,
        targetNode,
        committedAt: (mutation && mutation.committedAt) || null,
        status: 'failed',
        code: (err && err.code) || 'REPLICATION_FAILED',
        durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
      });
      throw err;
    }
  }

  /** Most recent replication attempts made by this app instance, newest first. */
  function recentEvents(limit = 50) {
    return events.slice(-Math.max(1, Math.min(limit, EVENT_LOG_SIZE))).reverse();
  }

  return Object.freeze({
    status: 'active',
    replicateMutation,
    recentEvents,
  });
}

module.exports = {
  REPLICATION_ISOLATION_LEVEL,
  ReplicationError,
  resolveTargetNode,
  changedColumns,
  applyMutation,
  createReplicationManager,
};
