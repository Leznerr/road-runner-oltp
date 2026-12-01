'use strict';

const fs = require('node:fs');
const mysql = require('mysql2/promise');
const { BOUNDS, DB_NODES } = require('../config/constants');
const { loadConfig, validateDatabaseTlsSettings } = require('../config');
const { DatabaseError, sanitizeDatabaseError } = require('./errors');
const { assertNodeKey } = require('./topology');

/**
 * Validates TLS policy and builds mysql2 SSL profile options.
 * Reuses config validation so direct pool callers cannot bypass remote TLS or
 * verify_identity DNS-hostname restrictions. Never sets rejectUnauthorized: false.
 */
function buildSslOptions(dbConfig, prefixOrKey = 'DB') {
  const verifiedCaPath = validateDatabaseTlsSettings(dbConfig, prefixOrKey);
  if (dbConfig.tlsMode === 'disabled') {
    return undefined;
  }
  const ca = fs.readFileSync(verifiedCaPath, 'utf8');
  if (dbConfig.tlsMode === 'verify_ca') {
    return {
      ca,
      rejectUnauthorized: true,
      verifyIdentity: false,
    };
  }
  if (dbConfig.tlsMode === 'verify_identity') {
    return {
      ca,
      rejectUnauthorized: true,
      verifyIdentity: true,
    };
  }
  throw new DatabaseError(`Unsupported TLS mode configured: ${dbConfig.tlsMode}`);
}

/**
 * Builds mysql2 pool options with a bounded queueLimit.
 * Note: queueLimit caps the number of queued acquisition requests to bound memory,
 * not wall-clock acquisition duration. Upcoming HTTP health and request endpoints
 * must enforce explicit acquisition/probe time bounds where needed.
 */
function buildPoolOptions(dbConfig, poolConfig, prefixOrKey = 'DB') {
  const options = {
    host: dbConfig.host,
    port: dbConfig.port,
    database: dbConfig.database,
    user: dbConfig.user,
    password: dbConfig.password,
    connectionLimit: poolConfig.connectionLimit,
    waitForConnections: true,
    queueLimit: poolConfig.queueLimit,
    maxIdle: poolConfig.connectionLimit,
    idleTimeout: 60000,
    connectTimeout: poolConfig.connectTimeoutMs,
    enableKeepAlive: true,
    dateStrings: ['DATE'],
    multipleStatements: false,
    namedPlaceholders: false,
  };

  const ssl = buildSslOptions(dbConfig, prefixOrKey);
  if (ssl) {
    options.ssl = ssl;
  }
  return options;
}

function collectSecrets(config) {
  return DB_NODES.map((n) => config.databases[n.key].password).filter(Boolean);
}

function resolveQueryTimeoutMs(options, defaultTimeoutMs) {
  if (!options || options.timeoutMs === undefined) {
    return defaultTimeoutMs;
  }
  if (options.timeoutMs === 0 || options.timeoutMs === null) {
    return 0;
  }
  if (
    typeof options.timeoutMs !== 'number' ||
    !Number.isSafeInteger(options.timeoutMs) ||
    options.timeoutMs < 1
  ) {
    throw new DatabaseError('Query timeoutMs must be a positive integer or 0', {
      code: 'INVALID_QUERY_OPTIONS',
    });
  }
  return options.timeoutMs;
}

/**
 * Resolves the acquisition deadline: undefined -> configured default,
 * 0/null -> unbounded (wait for a free connection indefinitely).
 */
function resolveAcquireTimeoutMs(options, defaultTimeoutMs) {
  if (!options || options.timeoutMs === undefined) {
    return defaultTimeoutMs;
  }
  if (options.timeoutMs === 0 || options.timeoutMs === null) {
    return 0;
  }
  if (
    typeof options.timeoutMs !== 'number' ||
    !Number.isSafeInteger(options.timeoutMs) ||
    options.timeoutMs < 1
  ) {
    throw new DatabaseError('Acquire timeoutMs must be a positive integer or 0', {
      code: 'INVALID_QUERY_OPTIONS',
    });
  }
  return options.timeoutMs;
}

/**
 * Creates a manager holding three independent lazy mysql2/promise pools
 * for central, odd, and even databases.
 */
function createPoolManager(config, deps = {}) {
  const driver = deps.mysql || mysql;
  const secrets = collectSecrets(config);
  const defaultAcquireTimeoutMs =
    (config.pool && config.pool.acquireTimeoutMs) || BOUNDS.DEFAULT_ACQUIRE_TIMEOUT_MS;
  const pools = new Map();
  let closed = false;

  const preparedOptions = DB_NODES.map((node) => ({
    key: node.key,
    options: buildPoolOptions(config.databases[node.key], config.pool, node.envPrefix),
  }));

  for (const { key, options } of preparedOptions) {
    const pool = driver.createPool(options);
    if (typeof pool.on === 'function') {
      pool.on('error', () => {
        // Prevent unhandled pool emitter errors from crashing the process;
        // operational errors surface cleanly through active query/getConnection promises.
      });
    }
    pools.set(key, pool);
  }

  function ensureOpen(nodeKey) {
    assertNodeKey(nodeKey);
    if (closed) {
      throw new DatabaseError('Database pool manager is closed', {
        nodeKey,
        code: 'POOL_CLOSED',
      });
    }
    return pools.get(nodeKey);
  }

  function assertParams(params, nodeKey) {
    if (params !== undefined && !Array.isArray(params)) {
      throw new DatabaseError('Query parameters must be passed as an array', {
        nodeKey,
        code: 'INVALID_QUERY_PARAMS',
      });
    }
  }

  /**
   * Acquires a pooled connection, waiting at most `timeoutMs` (default
   * DB_ACQUIRE_TIMEOUT_MS; 0 = unbounded). mysql2 pools have no acquire timeout and
   * a queued getConnection() cannot be cancelled, so on timeout the caller gets
   * POOL_ACQUIRE_TIMEOUT and the connection that arrives later is released back
   * to the pool without running any statement on it.
   */
  async function acquireConnection(nodeKey, options = {}) {
    const pool = ensureOpen(nodeKey);
    const timeoutMs = resolveAcquireTimeoutMs(options, defaultAcquireTimeoutMs);
    const pending = pool.getConnection();

    if (timeoutMs === 0) {
      try {
        return await pending;
      } catch (err) {
        throw sanitizeDatabaseError(err, nodeKey, {}, secrets);
      }
    }

    let timer;
    let timedOut = false;
    pending.then(
      (conn) => {
        if (timedOut && conn && typeof conn.release === 'function') {
          conn.release();
        }
      },
      () => {
        // A late failure after the caller already timed out has no one to report to.
      }
    );
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(
          new DatabaseError(
            `[${nodeKey}] Timed out waiting ${timeoutMs} ms for a free database connection`,
            { nodeKey, code: 'POOL_ACQUIRE_TIMEOUT', isTimeout: true, isTransient: true }
          )
        );
      }, timeoutMs);
    });

    try {
      return await Promise.race([pending, deadline]);
    } catch (err) {
      if (err instanceof DatabaseError && err.code === 'POOL_ACQUIRE_TIMEOUT') {
        throw err;
      }
      throw sanitizeDatabaseError(err, nodeKey, {}, secrets);
    } finally {
      clearTimeout(timer);
    }
  }

  async function runOnAcquiredConnection(methodName, nodeKey, sql, params = [], options = {}) {
    ensureOpen(nodeKey);
    assertParams(params, nodeKey);
    const timeoutMs = resolveQueryTimeoutMs(options, config.pool.queryTimeoutMs);
    const querySpec = timeoutMs > 0 ? { sql, timeout: timeoutMs } : { sql };

    const conn = await acquireConnection(nodeKey);
    let destroyOnCleanup = false;
    try {
      return await conn[methodName](querySpec, params);
    } catch (err) {
      // Client-side timeout does not cancel server execution; discard the connection
      // so late packets cannot corrupt subsequent pooled operations.
      if (err && err.code === 'PROTOCOL_SEQUENCE_TIMEOUT') {
        destroyOnCleanup = true;
      }
      throw sanitizeDatabaseError(err, nodeKey, {}, secrets);
    } finally {
      if (destroyOnCleanup) {
        if (typeof conn.destroy === 'function') {
          conn.destroy();
        }
      } else if (typeof conn.release === 'function') {
        conn.release();
      }
    }
  }

  async function execute(nodeKey, sql, params = [], options = {}) {
    return runOnAcquiredConnection('execute', nodeKey, sql, params, options);
  }

  async function query(nodeKey, sql, params = [], options = {}) {
    return runOnAcquiredConnection('query', nodeKey, sql, params, options);
  }

  async function close() {
    if (closed) {
      return;
    }
    closed = true;
    const entries = [...pools.entries()];
    const results = await Promise.allSettled(
      entries.map(([, pool]) => pool.end())
    );
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) {
      throw sanitizeDatabaseError(failed.reason, null, {}, secrets);
    }
  }

  return Object.freeze({
    nodeIds: Object.freeze(DB_NODES.map((n) => n.key)),
    getPool: ensureOpen,
    execute,
    query,
    acquireConnection,
    close,
    isClosed: () => closed,
    secrets: () => [...secrets],
  });
}

let defaultManager = null;

function initPools(configOverride) {
  if (defaultManager && !defaultManager.isClosed()) {
    return defaultManager;
  }
  const config = configOverride || loadConfig();
  defaultManager = createPoolManager(config);
  return defaultManager;
}

function getPoolManager() {
  if (!defaultManager || defaultManager.isClosed()) {
    return initPools();
  }
  return defaultManager;
}

async function closeAllPools() {
  if (!defaultManager) {
    return;
  }
  const manager = defaultManager;
  defaultManager = null;
  await manager.close();
}

module.exports = {
  buildSslOptions,
  buildPoolOptions,
  createPoolManager,
  initPools,
  getPoolManager,
  closeAllPools,
};
