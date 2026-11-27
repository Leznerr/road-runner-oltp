'use strict';

const CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNRESET',
  'EPIPE',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'ER_CON_COUNT_ERROR',
]);

const TRANSIENT_ERROR_CODES = new Set([
  'ER_LOCK_DEADLOCK',
  'ER_LOCK_WAIT_TIMEOUT',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_SEQUENCE_TIMEOUT',
  'ETIMEDOUT',
  'ECONNRESET',
]);

/**
 * Sanitized database infrastructure error carrying safe diagnostic metadata
 * without exposing raw SQL statements, passwords, connection URIs, or private config.
 */
class DatabaseError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'DatabaseError';
    this.nodeKey = details.nodeKey || null;
    this.code = details.code || 'DB_ERROR';
    this.errno = details.errno ?? null;
    this.sqlState = details.sqlState || null;
    this.outcome = details.outcome || null;
    this.outerOutcome = details.outerOutcome || null;
    this.rollbackConfirmed =
      typeof details.rollbackConfirmed === 'boolean' ? details.rollbackConfirmed : null;
    this.outerRollbackConfirmed =
      typeof details.outerRollbackConfirmed === 'boolean'
        ? details.outerRollbackConfirmed
        : null;
    this.isConnectionError = Boolean(details.isConnectionError);
    this.isTransient = Boolean(details.isTransient);
    this.isTimeout = Boolean(details.isTimeout);
  }

  /**
   * Returns a redacted summary safe for HTTP error payloads and external logs.
   */
  toSafeJSON() {
    return {
      name: this.name,
      nodeKey: this.nodeKey,
      code: this.code,
      outcome: this.outcome,
      outerOutcome: this.outerOutcome,
      rollbackConfirmed: this.rollbackConfirmed,
      outerRollbackConfirmed: this.outerRollbackConfirmed,
      isConnectionError: this.isConnectionError,
      isTransient: this.isTransient,
      isTimeout: this.isTimeout,
    };
  }
}

function redactSecretsFromText(text, secrets = []) {
  let output = String(text || 'Database operation failed');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      output = output.split(secret).join('[REDACTED]');
    }
  }
  return output
    .replace(/([a-z][a-z0-9+.-]*):\/\/[^\s'"]+/gi, '$1://[REDACTED]')
    .replace(/(password\s*[:=]\s*['"]?)[^'"\s,;)]+/gi, '$1[REDACTED]');
}

function sanitizeDatabaseError(err, nodeKey, extra = {}, secrets = []) {
  const isTimeout =
    Boolean(extra.isTimeout) ||
    Boolean(err && err.isTimeout) ||
    Boolean(err && (err.code === 'PROTOCOL_SEQUENCE_TIMEOUT' || err.code === 'ETIMEDOUT'));

  if (err instanceof DatabaseError) {
    const cleanExisting = redactSecretsFromText(err.message, secrets);
    const nextMessage = extra.messagePrefix
      ? `${extra.messagePrefix}: ${cleanExisting}`
      : cleanExisting;

    return new DatabaseError(nextMessage, {
      nodeKey: nodeKey || err.nodeKey,
      code: err.code,
      errno: err.errno,
      sqlState: err.sqlState,
      outcome: extra.outcome !== undefined ? extra.outcome : err.outcome,
      outerOutcome:
        extra.outerOutcome !== undefined ? extra.outerOutcome : err.outerOutcome,
      rollbackConfirmed:
        typeof extra.rollbackConfirmed === 'boolean'
          ? extra.rollbackConfirmed
          : err.rollbackConfirmed,
      outerRollbackConfirmed:
        typeof extra.outerRollbackConfirmed === 'boolean'
          ? extra.outerRollbackConfirmed
          : err.outerRollbackConfirmed,
      isConnectionError: err.isConnectionError,
      isTransient: err.isTransient || isTimeout,
      isTimeout,
    });
  }

  let code = (err && err.code) || 'DB_ERROR';
  if (code === 'DB_ERROR' && err && /Queue limit reached/i.test(String(err.message))) {
    code = 'POOL_QUEUE_LIMIT';
  }

  let rawMsg = redactSecretsFromText(err && err.message, secrets);
  if (code === 'PROTOCOL_SEQUENCE_TIMEOUT') {
    rawMsg =
      'Client-side query timeout reached (server-side statement execution may continue)';
  }

  const prefix = extra.messagePrefix ? `${extra.messagePrefix}: ` : '';
  const nodeLabel = nodeKey ? `[${nodeKey}] ` : '';

  return new DatabaseError(`${nodeLabel}${prefix}${rawMsg}`, {
    nodeKey,
    code,
    errno: err && err.errno !== undefined ? err.errno : null,
    sqlState: err && err.sqlState ? err.sqlState : null,
    outcome: extra.outcome || (err && err.outcome) || null,
    outerOutcome: extra.outerOutcome || (err && err.outerOutcome) || null,
    rollbackConfirmed:
      typeof extra.rollbackConfirmed === 'boolean'
        ? extra.rollbackConfirmed
        : err && typeof err.rollbackConfirmed === 'boolean'
          ? err.rollbackConfirmed
          : null,
    outerRollbackConfirmed:
      typeof extra.outerRollbackConfirmed === 'boolean'
        ? extra.outerRollbackConfirmed
        : null,
    isConnectionError: CONNECTION_ERROR_CODES.has(code),
    isTransient: TRANSIENT_ERROR_CODES.has(code) || code === 'POOL_QUEUE_LIMIT',
    isTimeout,
  });
}

module.exports = {
  DatabaseError,
  CONNECTION_ERROR_CODES,
  TRANSIENT_ERROR_CODES,
  redactSecretsFromText,
  sanitizeDatabaseError,
};
