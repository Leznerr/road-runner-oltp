'use strict';

const { ConfigValidationError } = require('../config');
const { DatabaseError, TopologyError } = require('../db');

/**
 * Sanitized HTTP error representing approved public error information only.
 * Never exposes stack traces, raw SQL, credentials, or private infrastructure hosts.
 */
class HttpError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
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
  return new HttpError(400, code, message, details);
}

function notFound(message = 'Requested resource was not found') {
  return new HttpError(404, 'NOT_FOUND', message);
}

function payloadTooLarge(message = 'Request body exceeds the maximum allowed limit') {
  return new HttpError(413, 'PAYLOAD_TOO_LARGE', message);
}

function notImplemented(message, details = null) {
  return new HttpError(501, 'NOT_IMPLEMENTED', message, details);
}

function serviceUnavailable(message, details = null, code = 'SERVICE_UNAVAILABLE') {
  return new HttpError(503, code, message, details);
}

/**
 * Maps internal/driver exceptions to sanitized HttpError instances without
 * forwarding raw SQL statements, credentials, stack traces, or arbitrary error messages.
 */
function mapToHttpError(err) {
  if (err instanceof HttpError) {
    return err;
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

  if (err instanceof TopologyError || err instanceof ConfigValidationError) {
    return badRequest(err.message, null, err.code || 'VALIDATION_ERROR');
  }

  if (err instanceof DatabaseError) {
    const safe = err.toSafeJSON();

    if (err.isTimeout) {
      return serviceUnavailable(
        'Database query timeout reached; server-side execution status is unknown',
        safe,
        'DB_QUERY_TIMEOUT'
      );
    }

    if (
      err.isConnectionError ||
      err.code === 'POOL_CLOSED' ||
      err.code === 'POOL_QUEUE_LIMIT'
    ) {
      return serviceUnavailable(
        'Target database node is currently unavailable',
        safe,
        'DB_UNAVAILABLE'
      );
    }

    if (err.outcome === 'UNCERTAIN_COMMIT') {
      return new HttpError(
        500,
        'UNCERTAIN_COMMIT',
        'Database commit outcome is uncertain; automatic retry disabled',
        safe
      );
    }

    if (err.outcome === 'ROLLBACK_FAILED') {
      return new HttpError(
        500,
        'ROLLBACK_FAILED',
        'Database transaction failed and rollback could not be confirmed',
        safe
      );
    }

    if (err.outcome === 'ROLLED_BACK') {
      return new HttpError(
        500,
        'TRANSACTION_ROLLED_BACK',
        'Database operation failed and transaction was rolled back',
        safe
      );
    }

    return new HttpError(500, 'DATABASE_ERROR', 'Database operation failed', safe);
  }

  return new HttpError(
    500,
    'INTERNAL_SERVER_ERROR',
    'An unexpected internal server error occurred'
  );
}

module.exports = {
  HttpError,
  badRequest,
  notFound,
  payloadTooLarge,
  notImplemented,
  serviceUnavailable,
  mapToHttpError,
};
