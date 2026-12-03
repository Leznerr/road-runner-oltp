'use strict';

const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { VALID_NODE_IDS, DEFAULT_TX_ISOLATION_LEVEL, BOUNDS } = require('../config/constants');
const {
  DatabaseError,
  ORDER_ID_MAX,
  getRecordPlacement,
  isConnectionTainted,
  normalizeIsolationLevel,
  sanitizeDatabaseError,
  validateOrderId,
  withTransactionOnConnection,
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
 *
 * Order identity rule (docs/CONCURRENCY_DESIGN.md §3.4): an order id, once
 * handed out, is never handed out again. Node 1 keeps a persistent high-water
 * mark (`OrderIdAllocator`) that only moves forward, so deleting the highest
 * order cannot make its id reusable, and a delayed replication or recovery
 * event keyed by id can only ever touch the order it was created for.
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
const ID_ALLOCATOR_TABLE = 'OrderIdAllocator';
const ID_ALLOCATOR_NAME = 'Orders';
const REPLICATION_ACTIONS = new Set(['inserted', 'updated', 'deleted', 'already-applied']);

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

/** A connection-level failure before BEGIN: the node was unreachable and nothing ran there. */
function isUnreachableBeforeBegin(err) {
  return (
    err instanceof DatabaseError &&
    err.isConnectionError &&
    (err.outcome === null || err.outcome === 'FAILED_BEFORE_BEGIN')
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

/**
 * Allocates the next global order id inside the caller's central transaction.
 * Must run under the `rr:alloc` global lock.
 *
 * The id is max(stored high-water mark, MAX(Orders.id) + 1), and the mark is
 * advanced to id + 1 in the same transaction as the INSERT, so:
 *   - ids never go backwards, even after the highest order is deleted;
 *   - a rollback undoes the mark together with the row (no id is consumed);
 *   - a mark seeded too low (or restored from an old backup) self-corrects.
 *
 * Returns `{ id }`, or `{ allocatorMissing: true }` when the allocator table/row
 * has not been migrated, or `{ exhausted: true }` past the INT id space.
 * Signals by return value because thrown errors are wrapped by the tx helpers.
 */
async function allocateNextOrderId(conn) {
  let counterRows;
  try {
    [counterRows] = await conn.execute(
      `SELECT nextId FROM ${ID_ALLOCATOR_TABLE} WHERE name = ? FOR UPDATE`,
      [ID_ALLOCATOR_NAME]
    );
  } catch (err) {
    if (err && err.code === 'ER_NO_SUCH_TABLE') {
      return { allocatorMissing: true };
    }
    throw err;
  }
  if (!counterRows || counterRows.length === 0) {
    return { allocatorMissing: true };
  }
  const [maxRows] = await conn.query('SELECT id FROM Orders ORDER BY id DESC LIMIT 1 FOR UPDATE');
  const afterMax = maxRows.length > 0 ? Number(maxRows[0].id) + 1 : 1;
  const id = Math.max(Number(counterRows[0].nextId), afterMax);
  if (!Number.isSafeInteger(id) || id > ORDER_ID_MAX) {
    return { exhausted: true };
  }
  await conn.execute(`UPDATE ${ID_ALLOCATOR_TABLE} SET nextId = ? WHERE name = ?`, [
    id + 1,
    ID_ALLOCATOR_NAME,
  ]);
  return { id };
}

/**
 * Counting semaphore with a deadline. `enter` resolves to a one-shot leave
 * function, or rejects with `makeTimeoutError()` once `deadline` passes.
 * Waiters are admitted in FIFO order.
 */
function createAdmissionGate(capacity) {
  let available = capacity;
  const waiting = [];

  function makeLeave() {
    let left = false;
    return () => {
      if (left) return;
      left = true;
      const next = waiting.shift();
      if (next) {
        next.admit();
      } else {
        available += 1;
      }
    };
  }

  function enter(deadline, makeTimeoutError) {
    if (available > 0 && waiting.length === 0) {
      available -= 1;
      return Promise.resolve(makeLeave());
    }
    return new Promise((resolve, reject) => {
      const entry = {
        admit() {
          clearTimeout(timer);
          resolve(makeLeave());
        },
      };
      const timer = setTimeout(() => {
        const index = waiting.indexOf(entry);
        if (index >= 0) waiting.splice(index, 1);
        reject(makeTimeoutError());
      }, Math.max(0, deadline - performance.now()));
      waiting.push(entry);
    });
  }

  return Object.freeze({
    enter,
    get inUse() {
      return capacity - available;
    },
  });
}

function createTransactionCoordinator({
  config,
  poolManager,
  replicationManager = null,
  recoveryManager = null,
}) {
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

  const lockTimeoutMs = lockTimeoutS * 1000;
  const localLockQueues = new Map();
  // A write holds one Node 1 lock session and may briefly need a second Node 1
  // connection (replication of a fragment write back to central). Capping lock
  // sessions at half the central pool guarantees that second connection exists,
  // so lock holders can never starve each other of connections.
  const centralPoolLimit = (config.pool && config.pool.connectionLimit) || 10;
  const lockSessionGate = createAdmissionGate(Math.max(1, Math.floor(centralPoolLimit / 2)));

  function lockTimeoutError() {
    return conflict(
      'The order is locked by a concurrent transaction; try again',
      { module: 'transactions', nodeKey: LOCK_NODE },
      'LOCK_TIMEOUT'
    );
  }

  /**
   * In-process FIFO per lock name. Writers in this app instance wait here in memory
   * instead of each parking a Node 1 connection inside GET_LOCK, so a hot order
   * can no longer exhaust the central pool. Cross-instance exclusion still comes
   * from GET_LOCK. Returns a release function, or throws LOCK_TIMEOUT once
   * `deadline` passes (the slot is then handed on, so later writers are not stuck).
   */
  async function enterLocalQueue(name, deadline) {
    const previous = localLockQueues.get(name) || Promise.resolve();
    let leave;
    const slot = new Promise((resolve) => {
      leave = resolve;
    });
    const tail = previous.then(() => slot);
    localLockQueues.set(name, tail);
    tail.then(() => {
      if (localLockQueues.get(name) === tail) localLockQueues.delete(name);
    });

    const remaining = deadline - performance.now();
    let timer;
    const timedOut = await Promise.race([
      previous.then(() => false),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(true), Math.max(0, remaining));
      }),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      leave();
      throw lockTimeoutError();
    }
    return leave;
  }

  /**
   * Growing/shrinking phases of strict 2PL on the Node 1 lock manager.
   * Locks are user-level (GET_LOCK) and belong to the session, so they survive
   * COMMIT/ROLLBACK: `fn` receives the same pinned session (`lockSession`) to run a
   * central transaction on, instead of taking a second central connection. Role C
   * can still write Node 1 rows while the locks are held. A destroyed session
   * releases its locks server-side.
   */
  async function withGlobalLocks(names, fn) {
    const startedAt = performance.now();
    const deadline = startedAt + lockTimeoutMs;
    const localSlots = [];
    let leaveGate = null;
    let conn;
    const held = [];
    let destroy = false;

    try {
      for (const name of names) {
        localSlots.push(await enterLocalQueue(name, deadline));
      }
      leaveGate = await lockSessionGate.enter(deadline, lockTimeoutError);

      try {
        // Waiting for a pooled connection spends the same per-write lock budget.
        conn = await poolManager.acquireConnection(LOCK_NODE, {
          timeoutMs: Math.max(1, Math.ceil(deadline - performance.now())),
        });
      } catch (err) {
        throw sanitizeDatabaseError(err, LOCK_NODE, {}, secrets);
      }

      for (const name of names) {
        const remainingS = Math.max(0, Math.ceil((deadline - performance.now()) / 1000));
        let rows;
        try {
          [rows] = await conn.query('SELECT GET_LOCK(?, ?) AS granted', [name, remainingS]);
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
          throw lockTimeoutError();
        }
        destroy = true;
        throw serviceUnavailable(
          'The global lock manager could not grant the lock',
          { module: 'transactions', nodeKey: LOCK_NODE },
          'DB_UNAVAILABLE'
        );
      }

      const lockSession = {
        connection: conn,
        get usable() {
          return !destroy;
        },
        markUnusable() {
          destroy = true;
        },
      };
      return await fn({ lockWaitMs: elapsedMs(startedAt), lockSession });
    } finally {
      if (conn) {
        if (!destroy) {
          for (const name of held.reverse()) {
            try {
              await conn.query('SELECT RELEASE_LOCK(?) AS released', [name]);
            } catch {
              // Destroying the session makes the server drop every remaining lock.
              destroy = true;
              break;
            }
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
      if (leaveGate) {
        leaveGate();
      }
      for (const leave of localSlots.reverse()) {
        leave();
      }
    }
  }

  /**
   * Local InnoDB transaction on one node with bounded retries. Retries only when
   * a deadlock or lock-wait timeout was followed by a confirmed rollback; never
   * after UNCERTAIN_COMMIT or ROLLBACK_FAILED.
   *
   * Central transactions run on the lock session (one Node 1 connection per write);
   * fragment transactions take a pooled fragment connection.
   *
   * `work` must signal not-found/conflict by return value, not by throwing:
   * the transaction helpers wrap every thrown error as a DatabaseError.
   */
  async function runLocalTx(nodeKey, isolationLevel, work, lockSession) {
    const startedAt = performance.now();
    const onLockSession = nodeKey === LOCK_NODE && lockSession;
    const body = async (conn) => {
      await conn.query('SET SESSION innodb_lock_wait_timeout = ?', [lockTimeoutS]);
      return work(conn);
    };
    for (let attempt = 1; ; attempt += 1) {
      try {
        const value = onLockSession
          ? await withTransactionOnConnection(lockSession.connection, nodeKey, isolationLevel, body, {
              secrets,
              onConnectionUnusable: lockSession.markUnusable,
            })
          : await withTransactionOnManager(poolManager, nodeKey, isolationLevel, body);
        return { value, attempts: attempt, txMs: elapsedMs(startedAt) };
      } catch (err) {
        const sessionStillUsable = !onLockSession || lockSession.usable;
        if (attempt < MAX_ATTEMPTS && sessionStillUsable && isRetryableLockConflict(err)) {
          await sleep(retryDelayMs(attempt));
          continue;
        }
        throw err;
      }
    }
  }

  /**
   * Runs the local transaction on the chosen write node. If that node is a
   * fragment that cannot be reached at all (a connection error before BEGIN, so
   * nothing was written there), the write fails over to Node 1, which holds every
   * row, while the global lock is still held. Replication/recovery later bring
   * the fragment up to date. Any other failure is rethrown unchanged.
   */
  async function runOnWriteNode(writeNode, isolationLevel, work, lockSession) {
    try {
      const tx = await runLocalTx(writeNode, isolationLevel, work, lockSession);
      return { ...tx, writeNode, failover: false };
    } catch (err) {
      if (writeNode === LOCK_NODE || !isUnreachableBeforeBegin(err)) {
        throw err;
      }
      const tx = await runLocalTx(LOCK_NODE, isolationLevel, work, lockSession);
      return { ...tx, writeNode: LOCK_NODE, failover: true };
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
      const action =
        outcome && REPLICATION_ACTIONS.has(outcome.action) ? outcome.action : undefined;
      return Object.freeze({
        status: 'applied',
        ...(targetNode ? { targetNode } : {}),
        ...(action ? { action } : {}),
      });
    } catch (err) {
      const code =
        err && typeof err.code === 'string' && SAFE_CODE_PATTERN.test(err.code)
          ? err.code
          : 'REPLICATION_FAILED';
      return Object.freeze({ status: 'failed', code });
    }
  }

  /**
   * Role D hook: while the global locks are still held, log any copy this write
   * left behind (fragment failover, or failed replication) for later replay.
   */
  async function recordMissedWrite(mutation, tx, replication) {
    if (!recoveryManager || typeof recoveryManager.recordIfMissed !== 'function') {
      return null;
    }
    return recoveryManager.recordIfMissed({ mutation, failover: tx.failover, replication });
  }

  function buildMeta(isolationLevel, lockWaitMs, tx) {
    return Object.freeze({
      writeNode: tx.writeNode,
      failover: tx.failover,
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

    return withGlobalLocks(lockNamesFor('create', null, fields), async ({ lockWaitMs, lockSession }) => {
      const tx = await runOnWriteNode(writeNode, isolationLevel, async (conn) => {
        const [dupRows] = await conn.execute(
          'SELECT id FROM Orders WHERE orderNumber = ? LIMIT 1',
          [fields.orderNumber]
        );
        if (dupRows.length > 0) {
          return { conflict: true };
        }
        const allocation = await allocateNextOrderId(conn);
        if (!allocation.id) {
          return allocation;
        }
        const { id } = allocation;
        await conn.execute(
          `INSERT INTO Orders (${SELECT_COLUMNS}) VALUES (?, ?, ?, ?, ?)`,
          [id, fields.orderNumber, fields.userId, fields.deliveryDate, fields.deliveryRiderId]
        );
        const after = await selectOrder(conn, id);
        await runHook(opts, 'afterWrite', { op: 'create', id, writeNode, after });
        return { after };
      }, lockSession);

      if (tx.value.conflict) {
        throw conflict('An order with this orderNumber already exists', {
          module: 'transactions',
          nodeKey: tx.writeNode,
        });
      }
      if (tx.value.allocatorMissing) {
        throw serviceUnavailable(
          'The global order ID allocator is not initialized on Node 1; run npm run migrate:central',
          { module: 'transactions', nodeKey: tx.writeNode },
          'ID_ALLOCATOR_MISSING'
        );
      }
      if (tx.value.exhausted) {
        throw serviceUnavailable(
          'The global order ID space is exhausted',
          { module: 'transactions', nodeKey: tx.writeNode },
          'ID_SPACE_EXHAUSTED'
        );
      }

      const { after } = tx.value;
      const mutation = {
        op: MUTATION_OP.create,
        id: after.id,
        before: null,
        after,
        sourceNode: tx.writeNode,
        committedAt: new Date().toISOString(),
      };
      const replication = await replicate(mutation);
      const recovery = await recordMissedWrite(mutation, tx, replication);

      return Object.freeze({
        order: after,
        placement: getRecordPlacement(after.id),
        meta: buildMeta(isolationLevel, lockWaitMs, tx),
        replication,
        ...(recovery && { recovery }),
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

    return withGlobalLocks(lockNamesFor('update', id, patch), async ({ lockWaitMs, lockSession }) => {
      const tx = await runOnWriteNode(writeNode, isolationLevel, async (conn) => {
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
      }, lockSession);

      if (tx.value.notFound) {
        throw notFound('Order was not found');
      }
      if (tx.value.conflict) {
        throw conflict('An order with this orderNumber already exists', {
          module: 'transactions',
          nodeKey: tx.writeNode,
        });
      }

      const { before, after } = tx.value;
      const mutation = {
        op: MUTATION_OP.update,
        id,
        before,
        after,
        sourceNode: tx.writeNode,
        committedAt: new Date().toISOString(),
      };
      const replication = await replicate(mutation);
      const recovery = await recordMissedWrite(mutation, tx, replication);

      return Object.freeze({
        order: after,
        before,
        placement,
        meta: buildMeta(isolationLevel, lockWaitMs, tx),
        replication,
        ...(recovery && { recovery }),
      });
    });
  }

  async function deleteOrder(id, opts = {}) {
    validateOrderId(id);
    const isolationLevel = resolveIsolationLevel(opts);
    const placement = getRecordPlacement(id);
    const writeNode = resolveWriteNode(servingNodeFor(opts), placement, 'delete');

    return withGlobalLocks(lockNamesFor('delete', id), async ({ lockWaitMs, lockSession }) => {
      const tx = await runOnWriteNode(writeNode, isolationLevel, async (conn) => {
        const before = await selectOrder(conn, id, { forUpdate: true });
        if (!before) {
          return { notFound: true };
        }
        await conn.execute('DELETE FROM Orders WHERE id = ?', [id]);
        await runHook(opts, 'afterWrite', { op: 'delete', id, writeNode, before });
        return { before };
      }, lockSession);

      if (tx.value.notFound) {
        throw notFound('Order was not found');
      }

      const { before } = tx.value;
      const mutation = {
        op: MUTATION_OP.delete,
        id,
        before,
        after: null,
        sourceNode: tx.writeNode,
        committedAt: new Date().toISOString(),
      };
      const replication = await replicate(mutation);
      const recovery = await recordMissedWrite(mutation, tx, replication);

      return Object.freeze({
        deleted: before,
        placement,
        meta: buildMeta(isolationLevel, lockWaitMs, tx),
        replication,
        ...(recovery && { recovery }),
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
  ID_ALLOCATOR_TABLE,
  ID_ALLOCATOR_NAME,
  resolveWriteNode,
  lockNamesFor,
  isRetryableLockConflict,
  isUnreachableBeforeBegin,
  createTransactionCoordinator,
};
