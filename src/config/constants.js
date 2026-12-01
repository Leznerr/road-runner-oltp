'use strict';

/**
 * Valid runtime environments, distributed node identities, and pool bounds.
 * Kept independent of concurrency, replication, and recovery algorithm settings.
 */
const VALID_NODE_ENVS = Object.freeze(['development', 'test', 'production']);
const VALID_NODE_IDS = Object.freeze(['central', 'odd', 'even']);
const VALID_TLS_MODES = Object.freeze(['disabled', 'verify_ca', 'verify_identity']);

const VALID_ISOLATION_LEVELS = Object.freeze([
  'READ UNCOMMITTED',
  'READ COMMITTED',
  'REPEATABLE READ',
  'SERIALIZABLE',
]);
const DEFAULT_TX_ISOLATION_LEVEL = 'READ COMMITTED';

const DB_NODES = Object.freeze([
  Object.freeze({ key: 'central', envPrefix: 'DB_CENTRAL' }),
  Object.freeze({ key: 'odd', envPrefix: 'DB_ODD' }),
  Object.freeze({ key: 'even', envPrefix: 'DB_EVEN' }),
]);

const BOUNDS = Object.freeze({
  PORT_MIN: 1,
  PORT_MAX: 65535,
  POOL_LIMIT_MIN: 1,
  POOL_LIMIT_MAX: 100,
  QUEUE_LIMIT_MIN: 1,
  QUEUE_LIMIT_MAX: 500,
  DEFAULT_QUEUE_LIMIT: 50,
  CONNECT_TIMEOUT_MIN_MS: 500,
  CONNECT_TIMEOUT_MAX_MS: 60000,
  QUERY_TIMEOUT_MIN_MS: 500,
  QUERY_TIMEOUT_MAX_MS: 300000,
  DEFAULT_QUERY_TIMEOUT_MS: 10000,
  ACQUIRE_TIMEOUT_MIN_MS: 100,
  ACQUIRE_TIMEOUT_MAX_MS: 60000,
  DEFAULT_ACQUIRE_TIMEOUT_MS: 5000,
  LOCK_TIMEOUT_MIN_S: 1,
  LOCK_TIMEOUT_MAX_S: 30,
  DEFAULT_LOCK_TIMEOUT_S: 5,
});

const REDACTED_VALUE = '[REDACTED]';

module.exports = {
  VALID_NODE_ENVS,
  VALID_NODE_IDS,
  VALID_TLS_MODES,
  VALID_ISOLATION_LEVELS,
  DEFAULT_TX_ISOLATION_LEVEL,
  DB_NODES,
  BOUNDS,
  REDACTED_VALUE,
};
