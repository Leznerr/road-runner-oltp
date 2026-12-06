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
 * Role C: two-way replication between Node 1 and its parity fragment.
 * Runs inside B's global per-order lock (never takes rr:* locks itself); every
 * apply rule is idempotent, and a throw means the change was not propagated.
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

function changedColumns(before, after) {
  return MUTABLE_COLUMNS.filter((c) => !sameValue(before[c], after[c]));
}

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

/** Applies one mutation to the target copy; returns { action, columns, divergedColumns }. */
async function applyMutation(conn, id, mutation) {
  if (mutation.op === 'delete') {
    const [result] = await conn.execute('DELETE FROM Orders WHERE id = ?', [id]);
    return { action: result.affectedRows > 0 ? 'deleted' : 'already-applied', columns: [], divergedColumns: [] };
  }

  const { after } = mutation;
  const current = await selectForUpdate(conn, id);

  if (!current) {
    // Ids are never reused (#31): a missing row was deleted, so an update must not bring it back.
    if (mutation.op === 'update') {
      throw new ReplicationError(`Order ${id} is missing on the target copy`, 'REPLICATION_TARGET_MISSING');
    }
    await insertRow(conn, after);
    return { action: 'inserted', columns: [...MUTABLE_COLUMNS], divergedColumns: [] };
  }

  // Updates apply changed columns plus any explicitly assigned columns whose target copy drifted.
  const changed = mutation.op === 'insert' ? MUTABLE_COLUMNS : changedColumns(mutation.before, after);
  const owned =
    mutation.op === 'update' && Array.isArray(mutation.assignedColumns)
      ? [...new Set([...changed, ...MUTABLE_COLUMNS.filter((c) => mutation.assignedColumns.includes(c))])]
      : changed;
  const pending = owned.filter((c) => !sameValue(current[c], after[c]));

  if (pending.length > 0) {
    await updateColumns(conn, id, pending, after);
  }
  const merged = { ...current };
  for (const c of pending) merged[c] = after[c];
  const divergedColumns = differingColumns(merged, after);

  if (
    owned.some((c) => !sameValue(merged[c], after[c])) ||
    (pending.length === 0 && divergedColumns.length > 0)
  ) {
    throw new ReplicationError(
      `Order ${id} target copy remains diverged on ${divergedColumns.join(', ')}`,
      'REPLICATION_DIVERGED'
    );
  }

  return {
    action: pending.length > 0 ? 'updated' : 'already-applied',
    columns: pending,
    divergedColumns,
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
