'use strict';

const { ConfigValidationError } = require('../config');
const { VALID_NODE_IDS } = require('../config/constants');
const { DatabaseError, TopologyError } = require('../db');

const TRUSTED_HTTP_ERROR = Symbol('trustedHttpError');
const TRUSTED_INTERNAL_TOKEN = Symbol('trustedInternalToken');

const DEFAULT_PUBLIC_MESSAGES = Object.freeze({
  400: 'Invalid request',
  404: 'Requested resource was not found',
  409: 'Request conflicts with the current state of the resource',
  413: 'Request body exceeds the maximum allowed limit',
  501: 'Requested functionality is not implemented yet',
  503: 'Service is temporarily unavailable',
  500: 'An unexpected internal server error occurred',
});

function sanitizeTrustedMessage(message, fallback) {
  if (typeof message !== 'string') {
    return fallback;
  }
  const trimmed = message.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

const ALLOWED_PUBLIC_ERROR_CODES = new Set([
  'BAD_REQUEST',
  'MALFORMED_JSON',
  'NOT_FOUND',
  'CONFLICT',
  'LOCK_TIMEOUT',
  'CENTRAL_UNAVAILABLE',
  'ORDER_CATCHING_UP',
  'ID_ALLOCATOR_MISSING',
  'ID_SPACE_EXHAUSTED',
  'PAYLOAD_TOO_LARGE',
  'NOT_IMPLEMENTED',
  'SERVICE_UNAVAILABLE',
  'DB_UNAVAILABLE',
  'DB_QUERY_TIMEOUT',
  'UNCERTAIN_COMMIT',
  'ROLLBACK_FAILED',
  'TRANSACTION_ROLLED_BACK',
  'FAILED_BEFORE_BEGIN',
  'DATABASE_ERROR',
  'VALIDATION_ERROR',
  'INVALID_TOPOLOGY_INPUT',
  'INTERNAL_SERVER_ERROR',
]);

const ALLOWED_ENDPOINTS = new Set([
  'GET /health',
  'GET /api/orders',
  'GET /api/orders/:id',
  'GET /api/reports',
  'POST /api/orders',
  'PATCH /api/orders/:id',
  'DELETE /api/orders/:id',
  'GET /api/recovery/status',
  'POST /api/recovery/replay',
]);

const ALLOWED_MODULES = new Set([
  'orders',
  'reports',
  'transactions',
  'replication',
  'recovery',
]);

const ALLOWED_TX_OUTCOMES = new Set([
  'ROLLED_BACK',
  'FAILED_BEFORE_BEGIN',
  'ROLLBACK_FAILED',
  'UNCERTAIN_COMMIT',
]);

const ALLOWED_DB_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNRESET',
  'EPIPE',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'PROTOCOL_SEQUENCE_TIMEOUT',
  'ER_CON_COUNT_ERROR',
  'ER_LOCK_DEADLOCK',
  'ER_LOCK_WAIT_TIMEOUT',
  'ER_USER_LOCK_DEADLOCK',
  'ER_DUP_ENTRY',
  'POOL_CLOSED',
  'POOL_QUEUE_LIMIT',
  'POOL_ACQUIRE_TIMEOUT',
  'INVALID_ISOLATION_LEVEL',
  'INVALID_QUERY_PARAMS',
  'INVALID_QUERY_OPTIONS',
  'INVALID_TRANSACTION_CALLBACK',
  'DB_ERROR',
]);

const CONFLICT_DB_ERROR_CODES = new Set([
  'ER_DUP_ENTRY',
  'ER_LOCK_DEADLOCK',
  'ER_LOCK_WAIT_TIMEOUT',
  'ER_USER_LOCK_DEADLOCK',
]);

function sanitizePublicDetails(rawDetails) {
  if (!rawDetails || typeof rawDetails !== 'object') {
    return null;
  }

  const out = {};
  let hasField = false;

  if (typeof rawDetails.endpoint === 'string' && ALLOWED_ENDPOINTS.has(rawDetails.endpoint)) {
    out.endpoint = rawDetails.endpoint;
    hasField = true;
  }

  if (typeof rawDetails.module === 'string' && ALLOWED_MODULES.has(rawDetails.module)) {
    out.module = rawDetails.module;
    hasField = true;
  }

  const rawNode = rawDetails.nodeId ?? rawDetails.nodeKey;
  if (typeof rawNode === 'string' && VALID_NODE_IDS.includes(rawNode)) {
    if (rawDetails.nodeId !== undefined) {
      out.nodeId = rawNode;
    } else {
      out.nodeKey = rawNode;
    }
    hasField = true;
  }

  if (rawDetails.plannedContentType === 'text/plain') {
    out.plannedContentType = 'text/plain';
    hasField = true;
  }

  if (typeof rawDetails.code === 'string' && ALLOWED_DB_ERROR_CODES.has(rawDetails.code)) {
    out.code = rawDetails.code;
    hasField = true;
  }

  if (typeof rawDetails.outcome === 'string' && ALLOWED_TX_OUTCOMES.has(rawDetails.outcome)) {
    out.outcome = rawDetails.outcome;
    hasField = true;
  }

  if (
    typeof rawDetails.outerOutcome === 'string' &&
    ALLOWED_TX_OUTCOMES.has(rawDetails.outerOutcome)
  ) {
    out.outerOutcome = rawDetails.outerOutcome;
    hasField = true;
  }

  for (const boolKey of [
    'rollbackConfirmed',
    'outerRollbackConfirmed',
    'isConnectionError',
    'isTransient',
    'isTimeout',
  ]) {
    if (typeof rawDetails[boolKey] === 'boolean') {
      out[boolKey] = rawDetails[boolKey];
      hasField = true;
    }
  }

  return hasField ? out : null;
}

function sanitizeDatabaseDetails(err) {
  const safe = typeof err.toSafeJSON === 'function' ? err.toSafeJSON() : {};
  return sanitizePublicDetails({
    nodeKey: safe.nodeKey,
    code: safe.code,
    outcome: safe.outcome,
    outerOutcome: safe.outerOutcome,
    rollbackConfirmed: safe.rollbackConfirmed,
    outerRollbackConfirmed: safe.outerRollbackConfirmed,
    isConnectionError: safe.isConnectionError,
    isTransient: safe.isTransient,
    isTimeout: safe.isTimeout,
  });
}

/**
 * Sanitized HTTP error representing strictly allowlisted public error information.
 * Only internal helpers presenting TRUSTED_INTERNAL_TOKEN can construct trusted instances;
 * untrusted exceptions or forged HttpError payloads are filtered through mapToHttpError.
 */
class HttpError extends Error {
  constructor(status, code, message, details = null, trustedToken = null) {
    const safeStatus = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
    const safeCode = ALLOWED_PUBLIC_ERROR_CODES.has(code) ? code : 'INTERNAL_SERVER_ERROR';
    super(message);
    this.name = 'HttpError';
    this.status = safeStatus;
    this.code = safeCode;
    this.details = sanitizePublicDetails(details);
    this[TRUSTED_HTTP_ERROR] = trustedToken === TRUSTED_INTERNAL_TOKEN;
  }

  toResponseBody() {
    const error = {
      code: this.code,
      message: this.message,
    };
    if (this.details && typeof this.details === 'object') {
      error.details = this.details;
    }
    return { error };
  }
}

function badRequest(message, details = null, code = 'BAD_REQUEST') {
  return new HttpError(
    400,
    code,
    sanitizeTrustedMessage(message, DEFAULT_PUBLIC_MESSAGES[400]),
    details,
    TRUSTED_INTERNAL_TOKEN
  );
}

function notFound(message = DEFAULT_PUBLIC_MESSAGES[404]) {
  return new HttpError(
    404,
    'NOT_FOUND',
    sanitizeTrustedMessage(message, DEFAULT_PUBLIC_MESSAGES[404]),
    null,
    TRUSTED_INTERNAL_TOKEN
  );
}

function conflict(message, details = null, code = 'CONFLICT') {
  return new HttpError(
    409,
    code,
    sanitizeTrustedMessage(message, DEFAULT_PUBLIC_MESSAGES[409]),
    details,
    TRUSTED_INTERNAL_TOKEN
  );
}

function payloadTooLarge(message = DEFAULT_PUBLIC_MESSAGES[413]) {
  return new HttpError(
    413,
    'PAYLOAD_TOO_LARGE',
    sanitizeTrustedMessage(message, DEFAULT_PUBLIC_MESSAGES[413]),
    null,
    TRUSTED_INTERNAL_TOKEN
  );
}

function notImplemented(message, details = null) {
  return new HttpError(
    501,
    'NOT_IMPLEMENTED',
    sanitizeTrustedMessage(message, DEFAULT_PUBLIC_MESSAGES[501]),
    details,
    TRUSTED_INTERNAL_TOKEN
  );
}

function serviceUnavailable(message, details = null, code = 'SERVICE_UNAVAILABLE') {
  return new HttpError(
    503,
    code,
    sanitizeTrustedMessage(message, DEFAULT_PUBLIC_MESSAGES[503]),
    details,
    TRUSTED_INTERNAL_TOKEN
  );
}

function mapUntrustedHttpError(err) {
  const status =
    Number.isInteger(err.status) && [400, 404, 409, 413, 500, 501, 503].includes(err.status)
      ? err.status
      : 500;
  const code = ALLOWED_PUBLIC_ERROR_CODES.has(err.code) ? err.code : 'INTERNAL_SERVER_ERROR';
  return new HttpError(
    status,
    code,
    DEFAULT_PUBLIC_MESSAGES[status] || DEFAULT_PUBLIC_MESSAGES[500],
    sanitizePublicDetails(err.details),
    TRUSTED_INTERNAL_TOKEN
  );
}

/**
 * Maps internal/driver exceptions to allowlisted HttpError responses.
 * Prioritizes transaction uncertainty and rollback outcomes ahead of generic
 * connection and timeout classifications.
 */
function mapToHttpError(err) {
  if (err instanceof HttpError) {
    return err[TRUSTED_HTTP_ERROR] ? err : mapUntrustedHttpError(err);
  }

  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return payloadTooLarge();
  }

  if (
    err &&
    (err.type === 'entity.parse.failed' ||
      (err instanceof SyntaxError && err.status === 400))
  ) {
    return badRequest('Request body contains malformed JSON', null, 'MALFORMED_JSON');
  }

  if (err instanceof TopologyError) {
    return badRequest('Invalid topology or order identifier parameter', null, 'VALIDATION_ERROR');
  }

  if (err instanceof ConfigValidationError) {
    return badRequest('Invalid application configuration parameter', null, 'VALIDATION_ERROR');
  }

  if (err instanceof DatabaseError) {
    const safeDetails = sanitizeDatabaseDetails(err);
    const hasConnectivityIssue = Boolean(
      err.isConnectionError ||
        err.isTimeout ||
        err.code === 'POOL_CLOSED' ||
        err.code === 'POOL_QUEUE_LIMIT' ||
        err.code === 'POOL_ACQUIRE_TIMEOUT'
    );

    // 1. Propagated or own uncertain commit takes highest priority
    if (err.outcome === 'UNCERTAIN_COMMIT') {
      const msg =
        err.outerOutcome === 'ROLLBACK_FAILED'
          ? 'Database commit outcome is uncertain and outer rollback could not be confirmed; automatic retry disabled'
          : 'Database commit outcome is uncertain; automatic retry disabled';
      return new HttpError(500, 'UNCERTAIN_COMMIT', msg, safeDetails, TRUSTED_INTERNAL_TOKEN);
    }

    // 2. Rollback failure takes priority over generic connection/timeout errors
    if (err.outcome === 'ROLLBACK_FAILED') {
      return new HttpError(
        500,
        'ROLLBACK_FAILED',
        'Database transaction failed and rollback could not be confirmed',
        safeDetails,
        TRUSTED_INTERNAL_TOKEN
      );
    }

    // 2b. Every pooled connection stayed busy past the acquire deadline: overload,
    //     not a conflict and not a query timeout. Nothing ran on the server.
    if (err.code === 'POOL_ACQUIRE_TIMEOUT') {
      return serviceUnavailable('The database is busy; try again', safeDetails, 'DB_UNAVAILABLE');
    }

    // 3. Write conflicts with a confirmed (or not yet started) transaction:
    //    duplicate unique keys and lock contention that survived bounded retries.
    if (
      CONFLICT_DB_ERROR_CODES.has(err.code) &&
      (err.outcome === null || err.outcome === 'ROLLED_BACK' || err.outcome === 'FAILED_BEFORE_BEGIN')
    ) {
      return conflict(
        err.code === 'ER_DUP_ENTRY'
          ? 'A record with the same unique value already exists'
          : 'The record is locked by a concurrent transaction; try again',
        safeDetails,
        'CONFLICT'
      );
    }

    // 4. Confirmed pre-commit rollback or pre-begin failure
    if (err.outcome === 'ROLLED_BACK') {
      return new HttpError(
        hasConnectivityIssue ? 503 : 500,
        'TRANSACTION_ROLLED_BACK',
        'Database operation failed and transaction was rolled back',
        safeDetails,
        TRUSTED_INTERNAL_TOKEN
      );
    }

    if (err.outcome === 'FAILED_BEFORE_BEGIN') {
      return new HttpError(
        hasConnectivityIssue ? 503 : 500,
        'FAILED_BEFORE_BEGIN',
        'Database transaction failed before starting',
        safeDetails,
        TRUSTED_INTERNAL_TOKEN
      );
    }

    // 5. Generic client-side query timeout (outside classified transaction outcomes)
    if (err.isTimeout) {
      return serviceUnavailable(
        'Database query timeout reached; server-side execution status is unknown',
        safeDetails,
        'DB_QUERY_TIMEOUT'
      );
    }

    // 6. Generic connection / queue unavailability
    if (hasConnectivityIssue) {
      return serviceUnavailable(
        'Target database node is currently unavailable',
        safeDetails,
        'DB_UNAVAILABLE'
      );
    }

    return new HttpError(
      500,
      'DATABASE_ERROR',
      'Database operation failed',
      safeDetails,
      TRUSTED_INTERNAL_TOKEN
    );
  }

  return new HttpError(
    500,
    'INTERNAL_SERVER_ERROR',
    DEFAULT_PUBLIC_MESSAGES[500],
    null,
    TRUSTED_INTERNAL_TOKEN
  );
}

module.exports = {
  ALLOWED_PUBLIC_ERROR_CODES,
  ALLOWED_ENDPOINTS,
  ALLOWED_MODULES,
  ALLOWED_TX_OUTCOMES,
  ALLOWED_DB_ERROR_CODES,
  HttpError,
  sanitizePublicDetails,
  badRequest,
  notFound,
  conflict,
  payloadTooLarge,
  notImplemented,
  serviceUnavailable,
  mapToHttpError,
};
