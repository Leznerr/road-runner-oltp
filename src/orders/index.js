'use strict';

const { validateOrderId } = require('../db');
const { badRequest, notImplemented } = require('../http/errors');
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

function parseOrderIdParam(rawId) {
  if (typeof rawId !== 'string' || !/^\d+$/.test(rawId.trim())) {
    throw badRequest('Invalid order ID parameter: expected positive integer');
  }
  return validateOrderId(Number.parseInt(rawId.trim(), 10));
}

/**
 * Provisional order service boundary.
 * Leaves distributed write authority, global ID allocation, global orderNumber uniqueness,
 * and automatic read fallback decisions open for coordinated group implementation.
 */
function createOrderService({ config, poolManager }) {
  if (!config || !poolManager) {
    throw new TypeError('createOrderService requires config and poolManager');
  }

  return Object.freeze({
    async listOrders() {
      throw notImplemented('Order viewing and searching endpoint is not implemented yet', {
        endpoint: 'GET /api/orders',
        nodeId: config.nodeId,
      });
    },
    async getOrderById() {
      throw notImplemented('Individual order lookup endpoint is not implemented yet', {
        endpoint: 'GET /api/orders/:id',
        nodeId: config.nodeId,
      });
    },
    async createOrder() {
      throw notImplemented(
        'Order creation is not implemented yet; requires distributed ID and write coordination',
        {
          endpoint: 'POST /api/orders',
          nodeId: config.nodeId,
        }
      );
    },
    async updateOrder() {
      throw notImplemented(
        'Order update is not implemented yet; requires distributed concurrency and replication coordination',
        {
          endpoint: 'PATCH /api/orders/:id',
          nodeId: config.nodeId,
        }
      );
    },
    async deleteOrder() {
      throw notImplemented(
        'Order deletion is not implemented yet; requires distributed concurrency and replication coordination',
        {
          endpoint: 'DELETE /api/orders/:id',
          nodeId: config.nodeId,
        }
      );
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
  createOrderService,
};
