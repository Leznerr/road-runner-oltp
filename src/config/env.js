'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const {
  VALID_NODE_ENVS,
  VALID_NODE_IDS,
  VALID_TLS_MODES,
  VALID_ISOLATION_LEVELS,
  DEFAULT_TX_ISOLATION_LEVEL,
  DB_NODES,
  BOUNDS,
  REDACTED_VALUE,
} = require('./constants');

/**
 * Actionable, secret-free error thrown on invalid application configuration.
 */
class ConfigValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

function readRequiredString(env, name) {
  const raw = env[name];
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ConfigValidationError(`Missing required environment variable: ${name}`);
  }
  return raw.trim();
}

function readEnum(env, name, allowedValues, defaultValue) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') {
    if (defaultValue !== undefined) {
      return defaultValue;
    }
    throw new ConfigValidationError(
      `Missing required environment variable: ${name} (allowed: ${allowedValues.join(', ')})`
    );
  }
  const value = String(raw).trim();
  if (!allowedValues.includes(value)) {
    throw new ConfigValidationError(
      `Invalid ${name}: expected one of [${allowedValues.join(', ')}]`
    );
  }
  return value;
}

function parseValidatedInteger(raw, name, min, max) {
  if (!/^\d+$/.test(raw)) {
    throw new ConfigValidationError(
      `Invalid ${name}: expected an integer between ${min} and ${max}`
    );
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigValidationError(
      `Invalid ${name}: value must be between ${min} and ${max}`
    );
  }
  return value;
}

function readIntInRange(env, name, min, max) {
  const raw = readRequiredString(env, name);
  return parseValidatedInteger(raw, name, min, max);
}

function readOptionalIntInRange(env, name, min, max, defaultValue) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') {
    return defaultValue;
  }
  return parseValidatedInteger(String(raw).trim(), name, min, max);
}

/**
 * Reads an optional transaction isolation level, accepting any case and
 * collapsing repeated whitespace (e.g. "read  committed" -> "READ COMMITTED").
 */
function readIsolationLevel(env, name, defaultValue) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') {
    return defaultValue;
  }
  const normalized = String(raw).trim().replace(/\s+/g, ' ').toUpperCase();
  if (!VALID_ISOLATION_LEVELS.includes(normalized)) {
    throw new ConfigValidationError(
      `Invalid ${name}: expected one of [${VALID_ISOLATION_LEVELS.join(', ')}]`
    );
  }
  return normalized;
}

function readPassword(env, name) {
  const raw = env[name];
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ConfigValidationError(`Missing required credential variable: ${name}`);
  }
  if (/^replace_with_/i.test(raw.trim())) {
    throw new ConfigValidationError(
      `Invalid ${name}: placeholder password must be replaced before startup`
    );
  }
  return raw;
}

function normalizeHostForIpCheck(host) {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '');
}

function isIpAddress(host) {
  return net.isIP(normalizeHostForIpCheck(host)) !== 0;
}

function isLoopbackHost(host) {
  const normalized = normalizeHostForIpCheck(host);
  if (normalized === 'localhost' || normalized === '::1') {
    return true;
  }
  if (!/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(normalized)) {
    return false;
  }
  return normalized.split('.').every((octet) => Number.parseInt(octet, 10) <= 255);
}

function validateReadableCaFile(caPath, varName, baseDir) {
  const resolved = path.isAbsolute(caPath) ? caPath : path.resolve(baseDir, caPath);
  let stats;
  try {
    stats = fs.statSync(resolved);
    fs.accessSync(resolved, fs.constants.R_OK);
  } catch {
    throw new ConfigValidationError(
      `Invalid ${varName}: CA certificate file is missing or unreadable`
    );
  }
  if (!stats.isFile()) {
    throw new ConfigValidationError(
      `Invalid ${varName}: CA certificate path must refer to a regular file`
    );
  }
  return resolved;
}

function validateDatabaseTlsSettings(dbConfig, prefixOrKey, baseDir = process.cwd()) {
  const host = typeof dbConfig.host === 'string' ? dbConfig.host.trim() : '';
  if (!host) {
    throw new ConfigValidationError(`Missing host for ${prefixOrKey}`);
  }
  const tlsMode = dbConfig.tlsMode;
  if (!VALID_TLS_MODES.includes(tlsMode)) {
    throw new ConfigValidationError(
      `Invalid ${prefixOrKey}_TLS_MODE: expected one of [${VALID_TLS_MODES.join(', ')}]`
    );
  }

  if (!isLoopbackHost(host) && tlsMode !== 'verify_identity') {
    throw new ConfigValidationError(
      `Invalid ${prefixOrKey}_TLS_MODE: remote host requires "verify_identity" (cannot disable or downgrade TLS)`
    );
  }

  // mysql2 sets TLS servername=undefined when host is an IP literal, skipping checkServerIdentity.
  // Fail closed rather than permitting a configuration that cannot verify server identity.
  if (tlsMode === 'verify_identity' && isIpAddress(host)) {
    throw new ConfigValidationError(
      `Invalid ${prefixOrKey}_HOST / ${prefixOrKey}_TLS_MODE: "verify_identity" requires a DNS hostname (mysql2 cannot verify server identity for IP literals)`
    );
  }

  if (tlsMode === 'verify_ca' || tlsMode === 'verify_identity') {
    const rawCa = typeof dbConfig.sslCa === 'string' ? dbConfig.sslCa.trim() : '';
    if (!rawCa) {
      throw new ConfigValidationError(`Missing required environment variable: ${prefixOrKey}_SSL_CA`);
    }
    return validateReadableCaFile(rawCa, `${prefixOrKey}_SSL_CA`, baseDir);
  }

  return null;
}

function parseDatabaseNodeConfig(env, envPrefix, baseDir) {
  const host = readRequiredString(env, `${envPrefix}_HOST`);
  const port = readIntInRange(env, `${envPrefix}_PORT`, BOUNDS.PORT_MIN, BOUNDS.PORT_MAX);
  const database = readRequiredString(env, `${envPrefix}_NAME`);
  const user = readRequiredString(env, `${envPrefix}_USER`);
  const password = readPassword(env, `${envPrefix}_PASSWORD`);
  const tlsMode = readEnum(env, `${envPrefix}_TLS_MODE`, VALID_TLS_MODES);
  const rawCa = typeof env[`${envPrefix}_SSL_CA`] === 'string' ? env[`${envPrefix}_SSL_CA`] : '';
  const sslCa = validateDatabaseTlsSettings({ host, tlsMode, sslCa: rawCa }, envPrefix, baseDir);

  return Object.freeze({
    host,
    port,
    database,
    user,
    password,
    tlsMode,
    sslCa,
  });
}

/**
 * Loads `.env.app` (unless omitted or overridden by external process.env) via Node's
 * built-in `process.loadEnvFile` and validates all application & pool configuration.
 */
function loadConfig(options = {}) {
  const baseDir = options.baseDir || process.cwd();
  const usingProcessEnv = !options.env;
  const env = options.env || process.env;

  if (usingProcessEnv && options.loadFile !== false) {
    const explicitFile = options.envFile || env.APP_ENV_FILE;
    const targetPath = explicitFile
      ? path.resolve(baseDir, explicitFile)
      : path.resolve(baseDir, '.env.app');

    if (fs.existsSync(targetPath)) {
      process.loadEnvFile(targetPath);
    } else if (explicitFile) {
      throw new ConfigValidationError(
        `Specified application environment file was not found`
      );
    }
  }

  const nodeEnv = readEnum(env, 'NODE_ENV', VALID_NODE_ENVS, 'development');
  const nodeId = readEnum(env, 'NODE_ID', VALID_NODE_IDS);
  const appHost = readRequiredString(env, 'APP_HOST');
  const appPort = readIntInRange(env, 'APP_PORT', BOUNDS.PORT_MIN, BOUNDS.PORT_MAX);
  const connectionLimit = readIntInRange(
    env,
    'DB_POOL_LIMIT',
    BOUNDS.POOL_LIMIT_MIN,
    BOUNDS.POOL_LIMIT_MAX
  );
  const queueLimit = readOptionalIntInRange(
    env,
    'DB_QUEUE_LIMIT',
    BOUNDS.QUEUE_LIMIT_MIN,
    BOUNDS.QUEUE_LIMIT_MAX,
    BOUNDS.DEFAULT_QUEUE_LIMIT
  );
  const connectTimeoutMs = readIntInRange(
    env,
    'DB_CONNECT_TIMEOUT_MS',
    BOUNDS.CONNECT_TIMEOUT_MIN_MS,
    BOUNDS.CONNECT_TIMEOUT_MAX_MS
  );
  const queryTimeoutMs = readOptionalIntInRange(
    env,
    'DB_QUERY_TIMEOUT_MS',
    BOUNDS.QUERY_TIMEOUT_MIN_MS,
    BOUNDS.QUERY_TIMEOUT_MAX_MS,
    BOUNDS.DEFAULT_QUERY_TIMEOUT_MS
  );

  const acquireTimeoutMs = readOptionalIntInRange(
    env,
    'DB_ACQUIRE_TIMEOUT_MS',
    BOUNDS.ACQUIRE_TIMEOUT_MIN_MS,
    BOUNDS.ACQUIRE_TIMEOUT_MAX_MS,
    BOUNDS.DEFAULT_ACQUIRE_TIMEOUT_MS
  );

  const isolationLevel = readIsolationLevel(
    env,
    'TX_ISOLATION_LEVEL',
    DEFAULT_TX_ISOLATION_LEVEL
  );
  const lockTimeoutS = readOptionalIntInRange(
    env,
    'LOCK_TIMEOUT_S',
    BOUNDS.LOCK_TIMEOUT_MIN_S,
    BOUNDS.LOCK_TIMEOUT_MAX_S,
    BOUNDS.DEFAULT_LOCK_TIMEOUT_S
  );

  const databases = {};
  for (const node of DB_NODES) {
    databases[node.key] = parseDatabaseNodeConfig(env, node.envPrefix, baseDir);
  }

  return Object.freeze({
    env: nodeEnv,
    nodeId,
    app: Object.freeze({
      host: appHost,
      port: appPort,
    }),
    pool: Object.freeze({
      connectionLimit,
      queueLimit,
      connectTimeoutMs,
      queryTimeoutMs,
      acquireTimeoutMs,
    }),
    transactions: Object.freeze({
      isolationLevel,
      lockTimeoutS,
    }),
    databases: Object.freeze(databases),
  });
}

/**
 * Returns a deep copy of the validated config with all passwords redacted.
 */
function sanitizeConfig(config) {
  const redactedDatabases = {};
  for (const node of DB_NODES) {
    const entry = config.databases[node.key];
    redactedDatabases[node.key] = {
      ...entry,
      password: REDACTED_VALUE,
    };
  }
  return {
    env: config.env,
    nodeId: config.nodeId,
    app: { ...config.app },
    pool: { ...config.pool },
    transactions: { ...config.transactions },
    databases: redactedDatabases,
  };
}

module.exports = {
  ConfigValidationError,
  isIpAddress,
  isLoopbackHost,
  validateDatabaseTlsSettings,
  loadConfig,
  sanitizeConfig,
};
