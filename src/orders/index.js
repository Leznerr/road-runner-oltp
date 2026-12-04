'use strict';

const { validateOrderId } = require('../db');
const { createReadRouter } = require('../access');
const { badRequest, notFound, notImplemented } = require('../http/errors');
const { assertScalarQueryParams, readOptionalScalar } = require('../http/query');

const ORDER_FIELDS = Object.freeze([
  'id',
  'orderNumber',
  'userId',
  'deliveryDate',
  'deliveryRiderId',
]);

const ALLOWED_SORT_FIELDS = new Set(ORDER_FIELDS);
const ALLOWED_SORT_DIRS = new Set(['ASC', 'DESC']);
const LIST_ORDERS_QUERY_KEYS = new Set([
  'page',
  'limit',
  'sortBy',
  'sortDir',
  'userId',
  'deliveryRiderId',
  'orderNumber',
  'dateFrom',
  'dateTo',
]);
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const MAX_PAGE = 1000;

function parsePositiveInt(raw, fieldName, maxVal = 2147483647) {
  if (!/^\d+$/.test(raw)) {
    throw badRequest(`Invalid "${fieldName}": expected a positive integer`);
  }
  const num = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(num) || num < 1 || num > maxVal) {
    throw badRequest(
      `Invalid "${fieldName}": expected integer between 1 and ${maxVal}`
    );
  }
  return num;
}

function parseIsoDate(raw, fieldName) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw badRequest(`Invalid "${fieldName}": expected YYYY-MM-DD date string`);
  }
  const [y, m, d] = raw.split('-').map((n) => Number.parseInt(n, 10));
  const check = new Date(Date.UTC(y, m - 1, d));
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() + 1 !== m ||
    check.getUTCDate() !== d
  ) {
    throw badRequest(`Invalid "${fieldName}": non-existent calendar date`);
  }
  return raw;
}

/**
 * Validates and normalizes provisional GET /api/orders query parameters.
 * Preserves location and fragmentation transparency: normal searches do not
 * accept physical database node selectors.
 */
function parseListOrdersQuery(query = {}) {
  assertScalarQueryParams(query, LIST_ORDERS_QUERY_KEYS);

  const rawPage = readOptionalScalar(query, 'page', LIST_ORDERS_QUERY_KEYS);
  const page = rawPage !== null ? parsePositiveInt(rawPage, 'page', MAX_PAGE) : 1;

  const rawLimit = readOptionalScalar(query, 'limit', LIST_ORDERS_QUERY_KEYS);
  const limit = rawLimit !== null ? parsePositiveInt(rawLimit, 'limit', MAX_LIMIT) : DEFAULT_LIMIT;

  const rawSortBy = readOptionalScalar(query, 'sortBy', LIST_ORDERS_QUERY_KEYS);
  const sortBy = rawSortBy !== null ? rawSortBy : 'id';
  if (!ALLOWED_SORT_FIELDS.has(sortBy)) {
    throw badRequest(
      `Invalid "sortBy": expected one of [${ORDER_FIELDS.join(', ')}]`
    );
  }

  const rawSortDir = readOptionalScalar(query, 'sortDir', LIST_ORDERS_QUERY_KEYS);
  const sortDir = rawSortDir !== null ? rawSortDir.toUpperCase() : 'ASC';
  if (!ALLOWED_SORT_DIRS.has(sortDir)) {
    throw badRequest('Invalid "sortDir": expected ASC or DESC');
  }

  const rawUserId = readOptionalScalar(query, 'userId', LIST_ORDERS_QUERY_KEYS);
  const userId = rawUserId !== null ? parsePositiveInt(rawUserId, 'userId') : null;

  const rawRiderId = readOptionalScalar(query, 'deliveryRiderId', LIST_ORDERS_QUERY_KEYS);
  const deliveryRiderId =
    rawRiderId !== null ? parsePositiveInt(rawRiderId, 'deliveryRiderId') : null;

  const orderNumber = readOptionalScalar(query, 'orderNumber', LIST_ORDERS_QUERY_KEYS);
  if (orderNumber !== null && orderNumber.length > 50) {
    throw badRequest('Invalid "orderNumber": exceeds maximum length of 50 characters');
  }

  const rawDateFrom = readOptionalScalar(query, 'dateFrom', LIST_ORDERS_QUERY_KEYS);
  const dateFrom = rawDateFrom !== null ? parseIsoDate(rawDateFrom, 'dateFrom') : null;

  const rawDateTo = readOptionalScalar(query, 'dateTo', LIST_ORDERS_QUERY_KEYS);
  const dateTo = rawDateTo !== null ? parseIsoDate(rawDateTo, 'dateTo') : null;

  if (dateFrom && dateTo && dateFrom > dateTo) {
    throw badRequest('Invalid date range: "dateFrom" must not exceed "dateTo"');
  }

  return Object.freeze({
    page,
    limit,
    sortBy,
    sortDir,
    orderNumber,
    userId,
    deliveryRiderId,
    dateFrom,
    dateTo,
  });
}

const WRITABLE_ORDER_FIELDS = Object.freeze(ORDER_FIELDS.filter((f) => f !== 'id'));
const MAX_ORDER_NUMBER_LENGTH = 50;

function readBodyObject(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest('Request body must be a JSON object', null, 'VALIDATION_ERROR');
  }
  const unknown = Object.keys(body).filter((k) => !WRITABLE_ORDER_FIELDS.includes(k));
  if (unknown.length > 0) {
    throw badRequest(
      `Unsupported order field(s); allowed: [${WRITABLE_ORDER_FIELDS.join(', ')}]`,
      null,
      'VALIDATION_ERROR'
    );
  }
  return body;
}

function parseBodyInt(value, fieldName) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw badRequest(`Invalid "${fieldName}": expected a positive integer`);
    }
    return parsePositiveInt(String(value), fieldName);
  }
  if (typeof value === 'string') {
    return parsePositiveInt(value.trim(), fieldName);
  }
  throw badRequest(`Invalid "${fieldName}": expected a positive integer`);
}

function parseBodyOrderNumber(value) {
  if (typeof value !== 'string') {
    throw badRequest('Invalid "orderNumber": expected a string');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ORDER_NUMBER_LENGTH) {
    throw badRequest(
      `Invalid "orderNumber": expected 1 to ${MAX_ORDER_NUMBER_LENGTH} characters`
    );
  }
  return trimmed;
}

function parseBodyDate(value) {
  if (typeof value !== 'string') {
    throw badRequest('Invalid "deliveryDate": expected YYYY-MM-DD date string');
  }
  return parseIsoDate(value.trim(), 'deliveryDate');
}

const FIELD_PARSERS = Object.freeze({
  orderNumber: parseBodyOrderNumber,
  userId: (v) => parseBodyInt(v, 'userId'),
  deliveryDate: parseBodyDate,
  deliveryRiderId: (v) => parseBodyInt(v, 'deliveryRiderId'),
});

/**
 * Validates a POST /api/orders body. All four writable fields are required;
 * `id` is allocated globally by the transaction coordinator and is rejected here.
 */
function parseCreateOrderBody(body) {
  const input = readBodyObject(body);
  const out = {};
  for (const field of WRITABLE_ORDER_FIELDS) {
    if (!Object.hasOwn(input, field) || input[field] === null) {
      throw badRequest(`Missing required field "${field}"`, null, 'VALIDATION_ERROR');
    }
    out[field] = FIELD_PARSERS[field](input[field]);
  }
  return Object.freeze(out);
}

/**
 * Validates a PATCH /api/orders/:id body: at least one writable field, no `id`.
 */
function parseUpdateOrderPatch(body) {
  const input = readBodyObject(body);
  const out = {};
  for (const field of WRITABLE_ORDER_FIELDS) {
    if (Object.hasOwn(input, field)) {
      out[field] = FIELD_PARSERS[field](input[field]);
    }
  }
  if (Object.keys(out).length === 0) {
    throw badRequest('Update must change at least one order field', null, 'VALIDATION_ERROR');
  }
  return Object.freeze(out);
}

function parseOrderIdParam(rawId) {
  if (typeof rawId !== 'string' || !/^\d+$/.test(rawId.trim())) {
    throw badRequest('Invalid order ID parameter: expected positive integer');
  }
  return validateOrderId(Number.parseInt(rawId.trim(), 10));
}

/**
 * Order service boundary.
 * Writes (create/update/delete) validate input and delegate to the Role B transaction
 * coordinator, which owns global locking, write-node selection, global ID allocation,
 * and orderNumber uniqueness. Reads go through the read router (src/access), which
 * picks a reachable copy so callers never name a database node.
 */
function createOrderService({
  config,
  poolManager,
  transactionCoordinator = null,
  readRouter = null,
  recoveryManager = null,
}) {
  if (!config || !poolManager) {
    throw new TypeError('createOrderService requires config and poolManager');
  }
  const catchUp =
    recoveryManager && typeof recoveryManager.catchUpStatus === 'function' ? recoveryManager.catchUpStatus : null;
  const reads = readRouter || createReadRouter({ config, poolManager, catchUp });

  function requireCoordinator(endpoint) {
    if (!transactionCoordinator) {
      throw notImplemented('Order writes require the transaction coordinator', {
        endpoint,
        nodeId: config.nodeId,
      });
    }
    return transactionCoordinator;
  }

  return Object.freeze({
    async listOrders(query) {
      return reads.listOrders(query);
    },
    async getOrderById({ id }) {
      const result = await reads.getOrder(id);
      if (!result.order) {
        throw notFound('Order was not found');
      }
      return result;
    },
    async createOrder(body) {
      const fields = parseCreateOrderBody(body);
      return requireCoordinator('POST /api/orders').createOrder(fields);
    },
    async updateOrder({ id, patch }) {
      const fields = parseUpdateOrderPatch(patch);
      return requireCoordinator('PATCH /api/orders/:id').updateOrder(id, fields);
    },
    async deleteOrder({ id }) {
      return requireCoordinator('DELETE /api/orders/:id').deleteOrder(id);
    },
  });
}

module.exports = {
  ORDER_FIELDS,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  MAX_PAGE,
  parseListOrdersQuery,
  parseOrderIdParam,
  parseCreateOrderBody,
  parseUpdateOrderPatch,
  createOrderService,
};
