'use strict';

const { badRequest } = require('./errors');

const SAFE_QUERY_ERROR_MESSAGE =
  'Invalid query parameters: repeated or non-scalar values are not allowed';

function normalizeAllowedKeys(allowedKeys) {
  if (allowedKeys instanceof Set) {
    return allowedKeys;
  }
  if (Array.isArray(allowedKeys)) {
    return new Set(allowedKeys);
  }
  return null;
}

function formatScalarError(key, allowedSet) {
  if (
    allowedSet &&
    typeof key === 'string' &&
    !key.includes('[') &&
    !key.includes(']') &&
    allowedSet.has(key)
  ) {
    return `Invalid "${key}": repeated or non-scalar query parameters are not allowed`;
  }
  return SAFE_QUERY_ERROR_MESSAGE;
}

/**
 * Ensures every provided query parameter is a single scalar string.
 * Rejects repeated keys (arrays), nested objects, and bracketed keys without
 * reflecting arbitrary user-supplied query keys in error responses.
 */
function assertScalarQueryParams(query = {}, allowedKeys = null) {
  if (!query || typeof query !== 'object') {
    return;
  }
  const allowedSet = normalizeAllowedKeys(allowedKeys);
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) {
      continue;
    }
    if (key.includes('[') || key.includes(']') || typeof value !== 'string') {
      throw badRequest(formatScalarError(key, allowedSet));
    }
  }
}

function readOptionalScalar(query, key, allowedKeys = null) {
  const raw = query[key];
  if (raw === undefined) {
    return null;
  }
  if (typeof raw !== 'string') {
    throw badRequest(formatScalarError(key, normalizeAllowedKeys(allowedKeys)));
  }
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

module.exports = {
  SAFE_QUERY_ERROR_MESSAGE,
  assertScalarQueryParams,
  readOptionalScalar,
};
