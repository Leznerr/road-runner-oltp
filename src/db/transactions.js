'use strict';

const { DatabaseError, sanitizeDatabaseError } = require('./errors');
const { getPoolManager } = require('./pools');
const { assertNodeKey } = require('./topology');

const PRIVATE_ISOLATION_MAP = new Map([
  ['READ UNCOMMITTED', 'READ UNCOMMITTED'],
  ['READ COMMITTED', 'READ COMMITTED'],
  ['REPEATABLE READ', 'REPEATABLE READ'],
  ['SERIALIZABLE', 'SERIALIZABLE'],
]);

/**
 * Immutable read-only facade over the four permitted InnoDB isolation levels.
 * Prevents callers from mutating or extending the allowlist via Map mutators.
 */
const ISOLATION_LEVELS = Object.freeze({
  get: (key) => PRIVATE_ISOLATION_MAP.get(key),
  has: (key) => PRIVATE_ISOLATION_MAP.has(key),
  keys: () => PRIVATE_ISOLATION_MAP.keys(),
  values: () => PRIVATE_ISOLATION_MAP.values(),
  entries: () => PRIVATE_ISOLATION_MAP.entries(),
  [Symbol.iterator]: () => PRIVATE_ISOLATION_MAP[Symbol.iterator](),
  get size() {
    return PRIVATE_ISOLATION_MAP.size;
  },
});

function normalizeIsolationLevel(level) {
  if (typeof level !== 'string' || level.trim() === '') {
    throw new DatabaseError(
      'Invalid isolation level: expected one of READ UNCOMMITTED, READ COMMITTED, REPEATABLE READ, SERIALIZABLE',
      { code: 'INVALID_ISOLATION_LEVEL' }
    );
  }
  const normalized = level.trim().replace(/\s+/g, ' ').toUpperCase();
  const canonical = PRIVATE_ISOLATION_MAP.get(normalized);
  if (!canonical) {
    throw new DatabaseError(
      'Invalid isolation level: expected one of READ UNCOMMITTED, READ COMMITTED, REPEATABLE READ, SERIALIZABLE',
      { code: 'INVALID_ISOLATION_LEVEL' }
    );
  }
  return canonical;
}

function isConnectionTainted(conn) {
  const raw = conn && conn.connection;
  if (!raw) {
    return false;
  }
  return Boolean(
    raw._fatalError ||
    raw._protocolError ||
    raw._closing ||
    (raw.stream && raw.stream.destroyed)
  );
}

/**
 * Applies a transaction-scoped isolation level (never SESSION) on a pinned connection.
 */
async function setTransactionIsolation(connection, isolationLevel) {
  const canonical = normalizeIsolationLevel(isolationLevel);
  await connection.query(`SET TRANSACTION ISOLATION LEVEL ${canonical}`);
  return canonical;
}

function validateTransactionRequest(nodeKey, isolationLevel, callback) {
  assertNodeKey(nodeKey);
  const canonicalLevel = normalizeIsolationLevel(isolationLevel);
  if (typeof callback !== 'function') {
    throw new DatabaseError('Transaction callback must be a function', {
      nodeKey,
      code: 'INVALID_TRANSACTION_CALLBACK',
    });
  }
  return canonicalLevel;
}

/**
 * Core transaction protocol on an already-pinned connection. Never releases or
 * destroys `conn`; instead sets `state.shouldDestroy` when the connection must
 * not be reused (uncertain commit, failed rollback, or failure before BEGIN).
 */
async function executeTransaction(conn, nodeKey, canonicalLevel, callback, secrets, state) {
  let inTransaction = false;
  let ownCommitUncertain = false;

  try {
    await conn.query(`SET TRANSACTION ISOLATION LEVEL ${canonicalLevel}`);
    await conn.beginTransaction();
    inTransaction = true;

    const result = await callback(conn);

    try {
      await conn.commit();
      inTransaction = false;
      return result;
    } catch (commitErr) {
      ownCommitUncertain = true;
      state.shouldDestroy = true;
      inTransaction = false;
      throw sanitizeDatabaseError(
        commitErr,
        nodeKey,
        {
          outcome: 'UNCERTAIN_COMMIT',
          rollbackConfirmed: false,
          messagePrefix: 'Commit outcome uncertain; automatic retry disabled',
        },
        secrets
      );
    }
  } catch (err) {
    if (ownCommitUncertain) {
      throw err;
    }

    const propagatedUncertain = Boolean(err && err.outcome === 'UNCERTAIN_COMMIT');
    let rollbackConfirmed = false;
    if (inTransaction) {
      try {
        await conn.rollback();
        rollbackConfirmed = true;
      } catch (rollbackErr) {
        state.shouldDestroy = true;
        const rbCode = rollbackErr && rollbackErr.code ? rollbackErr.code : 'UNKNOWN';
        throw sanitizeDatabaseError(
          err,
          nodeKey,
          {
            outcome: propagatedUncertain ? 'UNCERTAIN_COMMIT' : 'ROLLBACK_FAILED',
            outerOutcome: 'ROLLBACK_FAILED',
            rollbackConfirmed: false,
            outerRollbackConfirmed: false,
            messagePrefix: propagatedUncertain
              ? `Propagated commit uncertainty unresolved and outer rollback failed (${rbCode})`
              : `Transaction failed and rollback failed (${rbCode})`,
          },
          secrets
        );
      }
    } else {
      state.shouldDestroy = true;
    }

    throw sanitizeDatabaseError(
      err,
      nodeKey,
      {
        outcome: propagatedUncertain
          ? 'UNCERTAIN_COMMIT'
          : rollbackConfirmed
            ? 'ROLLED_BACK'
            : 'FAILED_BEFORE_BEGIN',
        outerOutcome: rollbackConfirmed ? 'ROLLED_BACK' : 'FAILED_BEFORE_BEGIN',
        rollbackConfirmed: propagatedUncertain ? false : rollbackConfirmed,
        outerRollbackConfirmed: rollbackConfirmed,
      },
      secrets
    );
  }
}

/**
 * Executes `callback(connection)` inside a local InnoDB transaction on one pinned
 * pool connection. Never auto-retries ambiguous commit failures.
 *
 * Callback contract:
 * - Execute all statements on the provided `connection` (do not acquire separate pool connections).
 * - Do not issue manual transaction boundaries (START TRANSACTION, BEGIN, COMMIT, ROLLBACK)
 *   or session-wide isolation changes (SET SESSION TRANSACTION ISOLATION LEVEL).
 * - Do not execute DDL or statements that cause implicit commits in MySQL (CREATE, ALTER,
 *   DROP, TRUNCATE, LOCK TABLES), as they break atomicity and cannot be rolled back.
 */
async function withTransactionOnManager(poolManager, nodeKey, isolationLevel, callback) {
  const canonicalLevel = validateTransactionRequest(nodeKey, isolationLevel, callback);
  const secrets = typeof poolManager.secrets === 'function' ? poolManager.secrets() : [];
  const conn = await poolManager.acquireConnection(nodeKey);
  const state = { shouldDestroy: false };

  try {
    return await executeTransaction(conn, nodeKey, canonicalLevel, callback, secrets, state);
  } finally {
    if (state.shouldDestroy || isConnectionTainted(conn)) {
      if (typeof conn.destroy === 'function') {
        conn.destroy();
      }
    } else if (typeof conn.release === 'function') {
      conn.release();
    }
  }
}

/**
 * Same transaction protocol and callback contract as withTransactionOnManager, but on
 * a connection the caller already holds (e.g. the session that owns GET_LOCK locks,
 * which survive COMMIT/ROLLBACK). Never releases or destroys `conn`; calls
 * `onConnectionUnusable()` when the caller must destroy it instead of reusing it.
 */
async function withTransactionOnConnection(
  conn,
  nodeKey,
  isolationLevel,
  callback,
  { secrets = [], onConnectionUnusable } = {}
) {
  const canonicalLevel = validateTransactionRequest(nodeKey, isolationLevel, callback);
  const state = { shouldDestroy: false };
  try {
    return await executeTransaction(conn, nodeKey, canonicalLevel, callback, secrets, state);
  } finally {
    if ((state.shouldDestroy || isConnectionTainted(conn)) && typeof onConnectionUnusable === 'function') {
      onConnectionUnusable();
    }
  }
}

async function withTransaction(nodeKey, isolationLevel, callback) {
  return withTransactionOnManager(getPoolManager(), nodeKey, isolationLevel, callback);
}

module.exports = {
  ISOLATION_LEVELS,
  normalizeIsolationLevel,
  isConnectionTainted,
  setTransactionIsolation,
  withTransactionOnManager,
  withTransactionOnConnection,
  withTransaction,
};
