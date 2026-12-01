'use strict';

const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { VALID_NODE_IDS, DEFAULT_TX_ISOLATION_LEVEL, BOUNDS } = require('../config/constants');
const {
  DatabaseError,
  getRecordPlacement,
  isConnectionTainted,
  normalizeIsolationLevel,
  sanitizeDatabaseError,
  validateOrderId,
  withTransactionOnManager,
} = require('../db');
const { badRequest, conflict, notFound, serviceUnavailable } = require('../http/errors');

/**
 * Role B — distributed transactions and concurrency control.
 *
 * Algorithm (see docs/CONCURRENCY_DESIGN.md §3): strict two-phase locking with
 * Node 1 (`central`) as the global lock manager.
 *   1. Growing phase: acquire MySQL user-level locks (GET_LOCK) on Node 1 in
 *      lexicographic name order on one pinned connection.
 *   2. Run a local InnoDB transaction on the write node (SELECT ... FOR UPDATE,
 *      then INSERT/UPDATE/DELETE, then COMMIT).
 *   3. Propagate through Role C's `replicateMutation` while still holding the lock.
 *   4. Shrinking phase: RELEASE_LOCK in reverse order.
 *
 * Contract for Role C (`replicationManager.replicateMutation(mutation)`):
 *   - It is invoked while this coordinator holds the global `rr:*` locks. It must not
 *     call GET_LOCK on `rr:*` names (that would self-deadlock against this session).
 *   - It applies the mutation to the other copy idempotently (upsert by id; deleting
 *     a missing row is success) so Role D can replay it safely.
 *   - Throwing means "not propagated"; the local commit stands and the response
 *     reports `replication.status = 'failed'`.
 */

const LOCK_NODE = 'central';
const MAX_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 25;
const RETRYABLE_LOCK_CODES = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);
const WRITE_OPS = new Set(['create', 'update', 'delete']);
const MUTATION_OP = Object.freeze({ create: 'insert', update: 'update', delete: 'delete' });
const ORDER_COLUMNS = Object.freeze([
  'id',
  'orderNumber',
  'userId',
  'deliveryDate',
  'deliveryRiderId',
]);
const MUTABLE_COLUMNS = Object.freeze(ORDER_COLUMNS.filter((c) => c !== 'id'));
const SELECT_COLUMNS = ORDER_COLUMNS.map((c) => `\`${c}\``).join(', ');
const SAFE_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Chooses the node whose copy is written first (docs §3.2).
 * Creates and orderNumber changes go to Node 1, the authority for global ID
 * allocation and orderNumber uniqueness. Other updates and deletes write the
 * serving node's own copy when it holds the row, else Node 1.
 */
function resolveWriteNode(servingNode, placement, op, fields = {}) {
  if (!VALID_NODE_IDS.includes(servingNode)) {
    throw new TypeError(`Invalid serving node: ${servingNode}`);
  }
  if (!WRITE_OPS.has(op)) {
    throw new TypeError(`Invalid write operation: ${op}`);
  }
  if (op === 'create') {
    return LOCK_NODE;
  }
  if (op === 'update' && fields && Object.hasOwn(fields, 'orderNumber')) {
    return LOCK_NODE;
  }
  if (servingNode === LOCK_NODE) {
    return LOCK_NODE;
  }
  return placement && servingNode === placement.fragmentNode ? servingNode : LOCK_NODE;
}

function orderNumberLockName(orderNumber) {
  // Lock names are capped at 64 characters; orderNumber can be 50, so hash it.
  // Lower-casing approximates the case-insensitive utf8mb4_0900_ai_ci collation;
  // the central UNIQUE index remains the final guard.
  const digest = crypto
    .createHash('sha1')
    .update(String(orderNumber).toLowerCase(), 'utf8')
    .digest('hex');
  return `rr:on:${digest}`;
}

/**
 * Returns the global lock names for a write, sorted to give a single global
 * acquisition order (prevents deadlock between writers).
 */
function lockNamesFor(op, id, fields = {}) {
  const names = new Set();
  if (op === 'create') {
    names.add('rr:alloc');
  } else {
    names.add(`rr:order:${validateOrderId(id)}`);
  }
  if ((op === 'create' || op === 'update') && fields && Object.hasOwn(fields, 'orderNumber')) {
    names.add(orderNumberLockName(fields.orderNumber));
  }
  return Object.freeze([...names].sort());
}

function elapsedMs(startedAt) {
  return Math.round((performance.now() - startedAt) * 100) / 100;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function retryDelayMs(attempt) {
  return RETRY_BASE_DELAY_MS * 2 ** (attempt - 1) + Math.floor(Math.random() * RETRY_BASE_DELAY_MS);
}

function isRetryableLockConflict(err) {
  return (
    err instanceof DatabaseError &&
    RETRYABLE_LOCK_CODES.has(err.code) &&
    err.outcome === 'ROLLED_BACK'
  );
}

function toOrderRow(raw) {
  if (!raw) {
    return null;
  }
  return Object.freeze({
    id: Number(raw.id),
    orderNumber: raw.orderNumber,
    userId: Number(raw.userId),
    deliveryDate: raw.deliveryDate,
    deliveryRiderId: Number(raw.deliveryRiderId),
  });
}

async function selectOrder(conn, id, { forUpdate = false } = {}) {
  const [rows] = await conn.execute(
    `SELECT ${SELECT_COLUMNS} FROM Orders WHERE id = ?${forUpdate ? ' FOR UPDATE' : ''}`,
    [id]
  );
  return toOrderRow(rows[0]);
}

function createTransactionCoordinator({ config, poolManager, replicationManager = null }) {
  if (!config || !poolManager) {
    throw new TypeError('createTransactionCoordinator requires config and poolManager');
  }

  const txSettings = config.transactions || {};
  const defaultIsolationLevel = normalizeIsolationLevel(
    txSettings.isolationLevel || DEFAULT_TX_ISOLATION_LEVEL
  );
  const lockTimeoutS = txSettings.lockTimeoutS || BOUNDS.DEFAULT_LOCK_TIMEOUT_S;
  const hooksEnabled = config.env !== 'production';
  const secrets = typeof poolManager.secrets === 'function' ? poolManager.secrets() : [];

  function resolveIsolationLevel(opts) {
    return opts && opts.isolationLevel
      ? normalizeIsolationLevel(opts.isolationLevel)
      : defaultIsolationLevel;
  }

  async function runHook(opts, name, context) {
    const hook = hooksEnabled && opts && opts.hooks ? opts.hooks[name] : null;
    if (typeof hook === 'function') {
      await hook(context);
    }
  }

  /**
   * Growing/shrinking phases of strict 2PL on the Node 1 lock manager.
   * Locks are user-level (GET_LOCK), so Role C can still write Node 1 rows
   * while they are held. A destroyed session releases its locks server-side.
   */
  async function withGlobalLocks(names, fn) {
    const startedAt = performance.now();
    let conn;
    try {
      conn = await poolManager.acquireConnection(LOCK_NODE);
    } catch (err) {
      throw sanitizeDatabaseError(err, LOCK_NODE, {}, secrets);
    }
    const held = [];
    let destroy = false;

    try {
      for (const name of names) {
        let rows;
        try {
          [rows] = await conn.query('SELECT GET_LOCK(?, ?) AS granted', [name, lockTimeoutS]);
        } catch (err) {
          destroy = true;
          throw sanitizeDatabaseError(err, LOCK_NODE, {}, secrets);
        }
        // GET_LOCK returns 1 (granted), 0 (timed out) or NULL (error). Number(null)
        // is 0, so NULL must be checked before coercion.
        const raw = rows && rows[0] ? rows[0].granted : null;
        const granted = raw === null || raw === undefined ? NaN : Number(raw);
        if (granted === 1) {
          held.push(name);
          continue;
        }
        if (granted === 0) {
          throw conflict(
            'The order is locked by a concurrent transaction; try again',
            { module: 'transactions', nodeKey: LOCK_NODE },
            'LOCK_TIMEOUT'
          );
        }
        destroy = true;
        throw serviceUnavailable(
          'The global lock manager could not grant the lock',
          { module: 'transactions', nodeKey: LOCK_NODE },
          'DB_UNAVAILABLE'
        );
      }

      return await fn({ lockWaitMs: elapsedMs(startedAt) });
    } finally {
      for (const name of held.reverse()) {
        try {
          await conn.query('SELECT RELEASE_LOCK(?) AS released', [name]);
        } catch {
          // Destroying the session makes the server drop every remaining lock.
          destroy = true;
          break;
        }
      }
      if (destroy || isConnectionTainted(conn)) {
        if (typeof conn.destroy === 'function') {
          conn.destroy();
        }
      } else if (typeof conn.release === 'function') {
        conn.release();
      }
    }
  }

  /**
   * Local InnoDB transaction on one node with bounded retries. Retries only when
   * a deadlock or lock-wait timeout was followed by a confirmed rollback; never
   * after UNCERTAIN_COMMIT or ROLLBACK_FAILED.
   *
   * `work` must signal not-found/conflict by return value, not by throwing:
   * withTransactionOnManager wraps every thrown error as a DatabaseError.
   */
  async function runLocalTx(nodeKey, isolationLevel, work) {
    const startedAt = performance.now();
    for (let attempt = 1; ; attempt += 1) {
      try {
        const value = await withTransactionOnManager(
          poolManager,
          nodeKey,
          isolationLevel,
          async (conn) => {
            await conn.query('SET SESSION innodb_lock_wait_timeout = ?', [lockTimeoutS]);
            return work(conn);
          }
        );
        return { value, attempts: attempt, txMs: elapsedMs(startedAt) };
      } catch (err) {
        if (attempt < MAX_ATTEMPTS && isRetryableLockConflict(err)) {
          await sleep(retryDelayMs(attempt));
          continue;
        }
        throw err;
      }
    }
  }

  async function replicate(mutation) {
    if (
      !replicationManager ||
      typeof replicationManager.replicateMutation !== 'function' ||
      replicationManager.status === 'provisional'
    ) {
      return Object.freeze({ status: 'pending' });
    }
    try {
      const outcome = await replicationManager.replicateMutation(mutation);
      const targetNode =
        outcome && VALID_NODE_IDS.includes(outcome.targetNode) ? outcome.targetNode : undefined;
      return Object.freeze(targetNode ? { status: 'applied', targetNode } : { status: 'applied' });
    } catch (err) {
      const code =
        err && typeof err.code === 'string' && SAFE_CODE_PATTERN.test(err.code)
          ? err.code
          : 'REPLICATION_FAILED';
      return Object.freeze({ status: 'failed', code });
    }
  }

  function buildMeta(writeNode, isolationLevel, lockWaitMs, tx) {
    return Object.freeze({
      writeNode,
      isolationLevel,
      attempts: tx.attempts,
      lockWaitMs,
      txMs: tx.txMs,
    });
  }

  function servingNodeFor(opts) {
    return (opts && opts.servingNode) || config.nodeId;
  }

  async function createOrder(fields, opts = {}) {
    const isolationLevel = resolveIsolationLevel(opts);
    const writeNode = resolveWriteNode(servingNodeFor(opts), null, 'create', fields);

    return withGlobalLocks(lockNamesFor('create', null, fields), async ({ lockWaitMs }) => {
      const tx = await runLocalTx(writeNode, isolationLevel, async (conn) => {
        const [dupRows] = await conn.execute(
          'SELECT id FROM Orders WHERE orderNumber = ? LIMIT 1',
          [fields.orderNumber]
        );
        if (dupRows.length > 0) {
          return { conflict: true };
        }
        const [maxRows] = await conn.query(
          'SELECT id FROM Orders ORDER BY id DESC LIMIT 1 FOR UPDATE'
        );
        const id = maxRows.length > 0 ? Number(maxRows[0].id) + 1 : 1;
        await conn.execute(
          `INSERT INTO Orders (${SELECT_COLUMNS}) VALUES (?, ?, ?, ?, ?)`,
          [id, fields.orderNumber, fields.userId, fields.deliveryDate, fields.deliveryRiderId]
        );
        const after = await selectOrder(conn, id);
        await runHook(opts, 'afterWrite', { op: 'create', id, writeNode, after });
        return { after };
      });

      if (tx.value.conflict) {
        throw conflict('An order with this orderNumber already exists', {
          module: 'transactions',
          nodeKey: writeNode,
        });
      }

      const { after } = tx.value;
      const replication = await replicate({
        op: MUTATION_OP.create,
        id: after.id,
        before: null,
        after,
        sourceNode: writeNode,
        committedAt: new Date().toISOString(),
      });

      return Object.freeze({
        order: after,
        placement: getRecordPlacement(after.id),
        meta: buildMeta(writeNode, isolationLevel, lockWaitMs, tx),
        replication,
      });
    });
  }

  async function updateOrder(id, patch, opts = {}) {
    validateOrderId(id);
    const columns = MUTABLE_COLUMNS.filter((c) => patch && Object.hasOwn(patch, c));
    if (columns.length === 0) {
      throw badRequest('Update must change at least one order field', null, 'VALIDATION_ERROR');
    }
    const isolationLevel = resolveIsolationLevel(opts);
    const placement = getRecordPlacement(id);
    const writeNode = resolveWriteNode(servingNodeFor(opts), placement, 'update', patch);

    return withGlobalLocks(lockNamesFor('update', id, patch), async ({ lockWaitMs }) => {
      const tx = await runLocalTx(writeNode, isolationLevel, async (conn) => {
        const before = await selectOrder(conn, id, { forUpdate: true });
        if (!before) {
          return { notFound: true };
        }
        if (columns.includes('orderNumber')) {
          const [dupRows] = await conn.execute(
            'SELECT id FROM Orders WHERE orderNumber = ? AND id <> ? LIMIT 1',
            [patch.orderNumber, id]
          );
          if (dupRows.length > 0) {
            return { conflict: true };
          }
        }
        const assignments = columns.map((c) => `\`${c}\` = ?`).join(', ');
        await conn.execute(`UPDATE Orders SET ${assignments} WHERE id = ?`, [
          ...columns.map((c) => patch[c]),
          id,
        ]);
        const after = await selectOrder(conn, id);
        await runHook(opts, 'afterWrite', { op: 'update', id, writeNode, before, after });
        return { before, after };
      });

      if (tx.value.notFound) {
        throw notFound('Order was not found');
      }
      if (tx.value.conflict) {
        throw conflict('An order with this orderNumber already exists', {
          module: 'transactions',
          nodeKey: writeNode,
        });
      }

      const { before, after } = tx.value;
      const replication = await replicate({
        op: MUTATION_OP.update,
        id,
        before,
        after,
        sourceNode: writeNode,
        committedAt: new Date().toISOString(),
      });

      return Object.freeze({
        order: after,
        before,
        placement,
        meta: buildMeta(writeNode, isolationLevel, lockWaitMs, tx),
        replication,
      });
    });
  }

  async function deleteOrder(id, opts = {}) {
    validateOrderId(id);
    const isolationLevel = resolveIsolationLevel(opts);
    const placement = getRecordPlacement(id);
    const writeNode = resolveWriteNode(servingNodeFor(opts), placement, 'delete');

    return withGlobalLocks(lockNamesFor('delete', id), async ({ lockWaitMs }) => {
      const tx = await runLocalTx(writeNode, isolationLevel, async (conn) => {
        const before = await selectOrder(conn, id, { forUpdate: true });
        if (!before) {
          return { notFound: true };
        }
        await conn.execute('DELETE FROM Orders WHERE id = ?', [id]);
        await runHook(opts, 'afterWrite', { op: 'delete', id, writeNode, before });
        return { before };
      });

      if (tx.value.notFound) {
        throw notFound('Order was not found');
      }

      const { before } = tx.value;
      const replication = await replicate({
        op: MUTATION_OP.delete,
        id,
        before,
        after: null,
        sourceNode: writeNode,
        committedAt: new Date().toISOString(),
      });

      return Object.freeze({
        deleted: before,
        placement,
        meta: buildMeta(writeNode, isolationLevel, lockWaitMs, tx),
        replication,
      });
    });
  }

  /**
   * Plain (non-locking) read of one copy inside a transaction at the requested
   * isolation level. Used by the concurrency test harness.
   */
  async function readOrder(id, { nodeKey, isolationLevel } = {}) {
    validateOrderId(id);
    const level = isolationLevel ? normalizeIsolationLevel(isolationLevel) : defaultIsolationLevel;
    const target = nodeKey || getRecordPlacement(id).fragmentNode;
    return withTransactionOnManager(poolManager, target, level, (conn) => selectOrder(conn, id));
  }

  return Object.freeze({
    status: 'active',
    isolationLevel: defaultIsolationLevel,
    createOrder,
    updateOrder,
    deleteOrder,
    readOrder,
    withGlobalLocks,
  });
}

module.exports = {
  LOCK_NODE,
  MAX_ATTEMPTS,
  ORDER_COLUMNS,
  resolveWriteNode,
  lockNamesFor,
  isRetryableLockConflict,
  createTransactionCoordinator,
};
