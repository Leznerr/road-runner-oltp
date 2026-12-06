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
 * Algorithm (see docs/CONCURRENCY_DESIGN.md §3): strict two-phase locking over a
 * lock set (§3.8).
 *   1. Growing phase: acquire MySQL user-level locks (GET_LOCK) on Node 1 in
 *      lexicographic name order on one pinned connection, then the per-order lock
 *      on the order's fragment on another pinned connection. If Node 1 is
 *      unreachable, updates/deletes of an existing order continue with the
 *      fragment lock alone (degraded mode); creates and orderNumber changes get
 *      503 CENTRAL_UNAVAILABLE. If the fragment is unreachable, Node 1's lock alone
 *      covers a failover write to Node 1.
 *   2. Run a local InnoDB transaction on the write node, on that node's lock
 *      session (SELECT ... FOR UPDATE, then INSERT/UPDATE/DELETE, then COMMIT).
 *   3. Propagate through Role C's `replicateMutation` while still holding the
 *      locks, or log the write for Role D's replay when it cannot be propagated
 *      or older missed writes for the order are still pending.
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
const ORDER_LOCK_PREFIX = 'rr:order:';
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
    names.add(`${ORDER_LOCK_PREFIX}${validateOrderId(id)}`);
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
  // A write holds one lock session per lock node and may briefly need a second
  // connection on a node (replication into that copy, or recovery replay).
  // Capping lock sessions at half of each node's pool guarantees that second
  // connection exists, so lock holders can never starve each other of connections.
  const poolLimit = (config.pool && config.pool.connectionLimit) || 10;
  const lockSessionGates = Object.freeze(
    Object.fromEntries(
      VALID_NODE_IDS.map((nodeKey) => [nodeKey, createAdmissionGate(Math.max(1, Math.floor(poolLimit / 2)))])
    )
  );

  function lockTimeoutError(nodeKey = LOCK_NODE) {
    return conflict(
      'The order is locked by a concurrent transaction; try again',
      { module: 'transactions', nodeKey },
      'LOCK_TIMEOUT'
    );
  }

  function centralUnavailableError() {
    return serviceUnavailable(
      'Node 1 (central) is unavailable. Creating orders and changing order numbers need Node 1; ' +
        'updates and deletes of existing orders still work. Try again when Node 1 recovers.',
      { module: 'transactions', nodeKey: LOCK_NODE },
      'CENTRAL_UNAVAILABLE'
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

  async function releaseLockSession(session) {
    const conn = session.connection;
    if (!session.destroyed) {
      for (const name of [...session.held].reverse()) {
        try {
          await conn.query('SELECT RELEASE_LOCK(?) AS released', [name]);
        } catch {
          // Destroying the session makes the server drop every remaining lock.
          session.markUnusable();
          break;
        }
      }
    }
    if (session.destroyed || isConnectionTainted(conn)) {
      if (typeof conn.destroy === 'function') {
        conn.destroy();
      }
    } else if (typeof conn.release === 'function') {
      conn.release();
    }
    session.leaveGate();
  }

  /**
   * Opens a lock session on one node: a pinned connection holding GET_LOCK on
   * every name, in order. User-level locks belong to the session and survive
   * COMMIT/ROLLBACK, so the same connection later runs that node's transaction.
   * If the connection dies, its locks and any open transaction die with it, so a
   * copy can never be committed by a writer that lost its lock on that copy.
   */
  async function acquireLockSession(nodeKey, names, deadline) {
    const leaveGate = await lockSessionGates[nodeKey].enter(deadline, () => lockTimeoutError(nodeKey));
    let conn;
    try {
      // Waiting for a pooled connection spends the same per-write lock budget.
      conn = await poolManager.acquireConnection(nodeKey, {
        timeoutMs: Math.max(1, Math.ceil(deadline - performance.now())),
      });
    } catch (err) {
      leaveGate();
      throw sanitizeDatabaseError(err, nodeKey, {}, secrets);
    }

    let destroyed = false;
    const session = {
      nodeKey,
      connection: conn,
      held: [],
      leaveGate,
      get destroyed() {
        return destroyed;
      },
      get usable() {
        return !destroyed;
      },
      markUnusable() {
        destroyed = true;
      },
    };

    try {
      for (const name of names) {
        const remainingS = Math.max(0, Math.ceil((deadline - performance.now()) / 1000));
        let rows;
        try {
          [rows] = await conn.query('SELECT GET_LOCK(?, ?) AS granted', [name, remainingS]);
        } catch (err) {
          session.markUnusable();
          throw sanitizeDatabaseError(err, nodeKey, {}, secrets);
        }
        // GET_LOCK returns 1 (granted), 0 (timed out) or NULL (error). Number(null)
        // is 0, so NULL must be checked before coercion.
        const raw = rows && rows[0] ? rows[0].granted : null;
        const granted = raw === null || raw === undefined ? NaN : Number(raw);
        if (granted === 1) {
          session.held.push(name);
          continue;
        }
        if (granted === 0) {
          throw lockTimeoutError(nodeKey);
        }
        session.markUnusable();
        throw serviceUnavailable(
          'The global lock manager could not grant the lock',
          { module: 'transactions', nodeKey },
          'DB_UNAVAILABLE'
        );
      }
    } catch (err) {
      await releaseLockSession(session);
      throw err;
    }
    return session;
  }

  /**
   * Growing/shrinking phases of strict 2PL over a *lock set*: the per-order lock
   * is taken on every reachable node that holds a copy of the order (central,
   * then the order's fragment; a fixed order prevents deadlock). See
   * docs/CONCURRENCY_DESIGN.md §3.8.
   *
   *   - Both reachable: normal mode, both locks.
   *   - Central unreachable before locking: degraded mode, fragment lock only.
   *     Allowed only for writes of an existing order (`rr:order:<id>` alone).
   *     Creates and orderNumber changes (`rr:alloc`, `rr:on:*`) and callers that
   *     pass `requireCentral` get 503 CENTRAL_UNAVAILABLE instead.
   *   - Fragment unreachable: central lock only (failover to Node 1).
   *
   * Under the single-node-failure model any two writers of one order share at
   * least one lock node, so they are serialized even across app instances.
   * "Unreachable" means a connection error before anything ran; a busy pool or a
   * lock timeout never switches modes.
   *
   * `fn` receives `{ lockWaitMs, lockSession, fragmentSession, coordination }`.
   * `lockSession` (central) or `fragmentSession` may be null.
   */
  async function withGlobalLocks(names, fn, opts = {}) {
    const startedAt = performance.now();
    const deadline = startedAt + lockTimeoutMs;
    const orderLock = names.find((n) => n.startsWith(ORDER_LOCK_PREFIX));
    const fragmentNode = orderLock
      ? getRecordPlacement(Number(orderLock.slice(ORDER_LOCK_PREFIX.length))).fragmentNode
      : null;
    const centralRequired =
      Boolean(opts.requireCentral) || !fragmentNode || names.some((n) => n !== orderLock);
    const localSlots = [];
    let central = null;
    let fragment = null;

    try {
      for (const name of names) {
        localSlots.push(await enterLocalQueue(name, deadline));
      }

      try {
        central = await acquireLockSession(LOCK_NODE, names, deadline);
      } catch (err) {
        if (!isUnreachableBeforeBegin(err)) throw err;
        if (centralRequired) throw centralUnavailableError();
      }

      if (fragmentNode) {
        try {
          fragment = await acquireLockSession(fragmentNode, [orderLock], deadline);
        } catch (err) {
          if (!isUnreachableBeforeBegin(err)) throw err;
          if (!central) {
            throw serviceUnavailable(
              'Neither Node 1 nor the order\'s fragment is reachable',
              { module: 'transactions', nodeKey: fragmentNode },
              'DB_UNAVAILABLE'
            );
          }
        }
      }

      const coordination = Object.freeze({
        mode: central ? 'normal' : 'degraded',
        lockNodes: Object.freeze([central && LOCK_NODE, fragment && fragmentNode].filter(Boolean)),
      });
      return await fn({
        lockWaitMs: elapsedMs(startedAt),
        lockSession: central,
        fragmentSession: fragment,
        coordination,
      });
    } finally {
      if (fragment) await releaseLockSession(fragment);
      if (central) await releaseLockSession(central);
      for (const leave of localSlots.reverse()) {
        leave();
      }
    }
  }

  function sessionFor(nodeKey, sessions) {
    if (!sessions) return null;
    if (sessions.lockSession && sessions.lockSession.nodeKey === nodeKey) return sessions.lockSession;
    if (sessions.fragmentSession && sessions.fragmentSession.nodeKey === nodeKey) return sessions.fragmentSession;
    return null;
  }

  /**
   * Local InnoDB transaction on one node with bounded retries. Retries only when
   * a deadlock or lock-wait timeout was followed by a confirmed rollback; never
   * after UNCERTAIN_COMMIT or ROLLBACK_FAILED.
   *
   * The transaction runs on that node's lock session when the write holds one
   * (one connection per node per write); otherwise on a pooled connection.
   *
   * `work` must signal not-found/conflict by return value, not by throwing:
   * the transaction helpers wrap every thrown error as a DatabaseError.
   */
  async function runLocalTx(nodeKey, isolationLevel, work, sessions) {
    const startedAt = performance.now();
    const session = sessionFor(nodeKey, sessions);
    const body = async (conn) => {
      await conn.query('SET SESSION innodb_lock_wait_timeout = ?', [lockTimeoutS]);
      return work(conn, nodeKey);
    };
    for (let attempt = 1; ; attempt += 1) {
      try {
        const value = session
          ? await withTransactionOnConnection(session.connection, nodeKey, isolationLevel, body, {
              secrets,
              onConnectionUnusable: session.markUnusable,
            })
          : await withTransactionOnManager(poolManager, nodeKey, isolationLevel, body);
        return { value, attempts: attempt, txMs: elapsedMs(startedAt) };
      } catch (err) {
        const sessionStillUsable = !session || session.usable;
        if (attempt < MAX_ATTEMPTS && sessionStillUsable && isRetryableLockConflict(err)) {
          await sleep(retryDelayMs(attempt));
          continue;
        }
        throw err;
      }
    }
  }

  /**
   * Picks the copy to write from the planned write node and the locks held:
   * degraded mode (no central lock) writes the fragment; a fragment that could
   * not be locked because it is unreachable sends the write to Node 1.
   */
  function effectiveWriteNode(plannedNode, placement, sessions) {
    if (!sessions.lockSession) {
      return placement.fragmentNode;
    }
    if (plannedNode !== LOCK_NODE && !sessions.fragmentSession && placement) {
      return LOCK_NODE;
    }
    return plannedNode;
  }

  function catchingUpError(nodeKey) {
    return serviceUnavailable(
      'This order is still catching up after a node outage; try again in a few seconds',
      { module: 'transactions', nodeKey },
      'ORDER_CATCHING_UP'
    );
  }

  /** true / false, or null when the recovery log cannot be read. */
  async function isCopyBehind(nodeKey, orderId) {
    if (!recoveryManager || typeof recoveryManager.hasPendingFor !== 'function') {
      return false;
    }
    try {
      return Boolean(await recoveryManager.hasPendingFor(nodeKey, orderId));
    } catch {
      return null;
    }
  }

  /**
   * Chooses the copy to write. With both copies locked, a copy that still has
   * pending missed writes for this order is "behind": writing it would make
   * replay skip those older entries as stale and leave the copies diverged. So
   * the write goes to the up-to-date copy instead, or fails with a retryable 503
   * when it must use Node 1 (orderNumber changes) or neither copy is known to be
   * current. With only one copy lockable (degraded or failover), that copy is
   * written; see the supported limits in docs/CONCURRENCY_DESIGN.md §3.8.
   */
  async function routeWrite(plannedNode, placement, sessions, { centralOnly = false } = {}) {
    const writeNode = effectiveWriteNode(plannedNode, placement, sessions);
    const failover = writeNode === LOCK_NODE && plannedNode !== LOCK_NODE;
    if (!placement || !sessions.lockSession || !sessions.fragmentSession) {
      return { writeNode, failover };
    }
    if ((await isCopyBehind(writeNode, placement.orderId)) === false) {
      return { writeNode, failover };
    }
    const other = writeNode === LOCK_NODE ? placement.fragmentNode : LOCK_NODE;
    if (centralOnly || (await isCopyBehind(other, placement.orderId)) !== false) {
      throw catchingUpError(writeNode);
    }
    return { writeNode: other, failover: false, reroutedFrom: writeNode };
  }

  /**
   * Runs the local transaction on the routed write node. If that node is a
   * fragment that cannot be reached at all (a connection error before BEGIN, so
   * nothing was written there), the write fails over to Node 1, which holds every
   * row, while the central lock is still held. Without the central lock
   * (degraded mode) there is nowhere safe to fail over to, so the error stands.
   * Any other failure is rethrown unchanged: nothing is retried elsewhere once
   * something may have run.
   */
  async function runOnWriteNode(route, isolationLevel, work, sessions) {
    const { writeNode, failover } = route;
    try {
      const tx = await runLocalTx(writeNode, isolationLevel, work, sessions);
      return { ...tx, writeNode, failover, ...(route.reroutedFrom ? { reroutedFrom: route.reroutedFrom } : {}) };
    } catch (err) {
      if (writeNode === LOCK_NODE || !sessions.lockSession || !isUnreachableBeforeBegin(err)) {
        throw err;
      }
      const tx = await runLocalTx(LOCK_NODE, isolationLevel, work, sessions);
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
      const columns = Array.isArray(outcome && outcome.columns)
        ? Object.freeze(outcome.columns.filter((c) => typeof c === 'string'))
        : undefined;
      let divergedColumns = Array.isArray(outcome && outcome.divergedColumns)
        ? outcome.divergedColumns.filter((c) => typeof c === 'string')
        : [];
      if (
        divergedColumns.length > 0 &&
        recoveryManager &&
        typeof recoveryManager.pendingColumnsFor === 'function'
      ) {
        try {
          const explained = await recoveryManager.pendingColumnsFor(mutation.sourceNode, mutation.id);
          divergedColumns = divergedColumns.filter((c) => !explained.has(c));
        } catch {
          // If the outbox cannot be queried, preserve divergedColumns as unexplained.
        }
      }
      if (divergedColumns.length > 0) {
        return Object.freeze({
          status: 'failed',
          code: 'REPLICATION_DIVERGED',
          ...(targetNode ? { targetNode } : {}),
          ...(action ? { action } : {}),
          ...(columns && columns.length > 0 ? { columns } : {}),
          divergedColumns: Object.freeze(divergedColumns),
        });
      }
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

  function canStageInTx() {
    return (
      Boolean(recoveryManager && typeof recoveryManager.stagePendingInTx === 'function') &&
      Boolean(
        replicationManager &&
          typeof replicationManager.replicateMutation === 'function' &&
          replicationManager.status !== 'provisional'
      )
    );
  }

  async function ensureStagingTable(route, sessions) {
    if (!canStageInTx() || typeof recoveryManager.ensureTable !== 'function') return;
    try {
      await recoveryManager.ensureTable(route.writeNode);
    } catch (err) {
      // Allow runOnWriteNode to fail over cleanly if a fragment went down right after routing.
      if (route.writeNode === LOCK_NODE || !sessions.lockSession || !isUnreachableBeforeBegin(err)) {
        throw err;
      }
    }
    if (route.writeNode !== LOCK_NODE && sessions.lockSession) {
      await recoveryManager.ensureTable(LOCK_NODE);
    }
  }

  function peerCopy(sourceNode, orderId) {
    return sourceNode === LOCK_NODE ? getRecordPlacement(orderId).fragmentNode : LOCK_NODE;
  }

  async function stageInTx(conn, { op, id, before, after, assignedColumns }, writeNode) {
    if (!canStageInTx()) return null;
    return recoveryManager.stagePendingInTx(conn, {
      op,
      id,
      before,
      after,
      ...(assignedColumns ? { assignedColumns } : {}),
      sourceNode: writeNode,
      targetNode: peerCopy(writeNode, id),
      reason: 'in_flight',
    });
  }

  /**
   * Role D hook: while the global locks are still held, log any copy this write
   * left behind (fragment failover, degraded mode, failed replication, or a write
   * queued behind older missed writes) for later replay.
   */
  async function recordMissedWrite(mutation, tx, replication, reason) {
    if (!recoveryManager || typeof recoveryManager.recordIfMissed !== 'function') {
      return null;
    }
    return recoveryManager.recordIfMissed({
      mutation,
      failover: tx.failover,
      replication,
      ...(reason ? { reason } : {}),
    });
  }

  /**
   * True when the target copy still has older missed writes for this order.
   * Replicating straight past them would let replay later skip the older entry as
   * stale and leave the copies diverged, so the new write is logged behind them.
   * If the log cannot be read, assume there is a backlog (the safe choice).
   */
  async function mustQueueBehind(targetNode, orderId, staged = null) {
    if (!recoveryManager || typeof recoveryManager.hasPendingFor !== 'function') {
      return false;
    }
    try {
      const opts = staged ? { exclude: staged } : undefined;
      return Boolean(await recoveryManager.hasPendingFor(targetNode, orderId, opts));
    } catch {
      return true;
    }
  }

  /** Propagates a committed write to its other copy, or retains/logs it for replay. */
  async function propagate(mutation, tx, coordination) {
    const targetNode = peerCopy(mutation.sourceNode, mutation.id);
    const staged = tx.value && tx.value.staged ? tx.value.staged : null;
    if (await mustQueueBehind(targetNode, mutation.id, staged)) {
      const replication = Object.freeze({ status: 'pending', code: 'QUEUED_BEHIND_PENDING' });
      if (staged) {
        if (typeof recoveryManager.updateStagedReason === 'function') {
          await recoveryManager.updateStagedReason(staged, 'queued_behind_pending');
        }
        return { replication, recovery: staged };
      }
      const recovery = await recordMissedWrite(mutation, tx, replication, 'queued_behind_pending');
      return { replication, recovery };
    }
    const replication = await replicate(mutation);
    const reason =
      coordination.mode === 'degraded' && replication.status === 'failed'
        ? 'central_unreachable_degraded'
        : undefined;
    if (staged) {
      const missed = Boolean(tx.failover || replication.status === 'failed' || reason);
      if (!missed) {
        const settled =
          typeof recoveryManager.settleStagedPending === 'function'
            ? await recoveryManager.settleStagedPending(staged)
            : false;
        return {
          replication,
          recovery: settled ? null : Object.freeze({ ...staged, settled: false }),
        };
      }
      if (typeof recoveryManager.updateStagedReason === 'function') {
        const finalReason =
          reason ||
          (replication.code === 'REPLICATION_DIVERGED'
            ? 'replication_diverged'
            : tx.failover
              ? 'fragment_unreachable_failover'
              : 'replication_failed');
        await recoveryManager.updateStagedReason(staged, finalReason);
      }
      return { replication, recovery: staged };
    }
    const recovery = await recordMissedWrite(
      mutation,
      tx,
      replication,
      reason || (replication.code === 'REPLICATION_DIVERGED' ? 'replication_diverged' : undefined)
    );
    return { replication, recovery };
  }

  function buildMeta(isolationLevel, lockWaitMs, tx, coordination) {
    return Object.freeze({
      writeNode: tx.writeNode,
      failover: tx.failover,
      isolationLevel,
      attempts: tx.attempts,
      lockWaitMs,
      txMs: tx.txMs,
      coordination,
      ...(tx.reroutedFrom ? { reroutedFrom: tx.reroutedFrom } : {}),
    });
  }

  function servingNodeFor(opts) {
    return (opts && opts.servingNode) || config.nodeId;
  }

  async function createOrder(fields, opts = {}) {
    const isolationLevel = resolveIsolationLevel(opts);
    const writeNode = resolveWriteNode(servingNodeFor(opts), null, 'create', fields);

    return withGlobalLocks(lockNamesFor('create', null, fields), async ({ lockWaitMs, lockSession, fragmentSession, coordination }) => {
      const sessions = { lockSession, fragmentSession };
      const route = await routeWrite(writeNode, null, sessions);
      await ensureStagingTable(route, sessions);
      const tx = await runOnWriteNode(route, isolationLevel, async (conn, actualWriteNode) => {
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
        const staged = await stageInTx(conn, { op: MUTATION_OP.create, id, before: null, after }, actualWriteNode);
        await runHook(opts, 'afterWrite', { op: 'create', id, writeNode: actualWriteNode, after });
        return { after, ...(staged ? { staged } : {}) };
      }, sessions);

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
      const { replication, recovery } = await propagate(mutation, tx, coordination);

      return Object.freeze({
        order: after,
        placement: getRecordPlacement(after.id),
        meta: buildMeta(isolationLevel, lockWaitMs, tx, coordination),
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

    return withGlobalLocks(lockNamesFor('update', id, patch), async ({ lockWaitMs, lockSession, fragmentSession, coordination }) => {
      const sessions = { lockSession, fragmentSession };
      const route = await routeWrite(writeNode, placement, sessions, { centralOnly: columns.includes('orderNumber') });
      await ensureStagingTable(route, sessions);
      const tx = await runOnWriteNode(route, isolationLevel, async (conn, actualWriteNode) => {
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
        const staged = await stageInTx(
          conn,
          { op: MUTATION_OP.update, id, before, after, assignedColumns: columns },
          actualWriteNode
        );
        await runHook(opts, 'afterWrite', { op: 'update', id, writeNode: actualWriteNode, before, after });
        return { before, after, ...(staged ? { staged } : {}) };
      }, sessions);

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
        assignedColumns: columns,
        sourceNode: tx.writeNode,
        committedAt: new Date().toISOString(),
      };
      const { replication, recovery } = await propagate(mutation, tx, coordination);

      return Object.freeze({
        order: after,
        before,
        placement,
        meta: buildMeta(isolationLevel, lockWaitMs, tx, coordination),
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

    return withGlobalLocks(lockNamesFor('delete', id), async ({ lockWaitMs, lockSession, fragmentSession, coordination }) => {
      const sessions = { lockSession, fragmentSession };
      const route = await routeWrite(writeNode, placement, sessions);
      await ensureStagingTable(route, sessions);
      const tx = await runOnWriteNode(route, isolationLevel, async (conn, actualWriteNode) => {
        const before = await selectOrder(conn, id, { forUpdate: true });
        if (!before) {
          return { notFound: true };
        }
        await conn.execute('DELETE FROM Orders WHERE id = ?', [id]);
        const staged = await stageInTx(conn, { op: MUTATION_OP.delete, id, before, after: null }, actualWriteNode);
        await runHook(opts, 'afterWrite', { op: 'delete', id, writeNode: actualWriteNode, before });
        return { before, ...(staged ? { staged } : {}) };
      }, sessions);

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
      const { replication, recovery } = await propagate(mutation, tx, coordination);

      return Object.freeze({
        deleted: before,
        placement,
        meta: buildMeta(isolationLevel, lockWaitMs, tx, coordination),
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
