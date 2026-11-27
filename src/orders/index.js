'use strict';

const { VALID_NODE_IDS } = require('../config/constants');
const { validateOrderId } = require('../db');
const { badRequest, notImplemented } = require('../http/errors');

const ORDER_FIELDS = Object.freeze([
  'id',
  'orderNumber',
  'userId',
  'deliveryDate',
  'deliveryRiderId',
]);

const ALLOWED_SORT_FIELDS = new Set(ORDER_FIELDS);
const ALLOWED_SORT_DIRS = new Set(['ASC', 'DESC']);
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;

function parsePositiveInt(raw, fieldName) {
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    throw badRequest(`Invalid "${fieldName}": expected a positive integer`);
  }
  const num = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(num) || num < 1 || num > 2147483647) {
    throw badRequest(`Invalid "${fieldName}": out of allowed INT range`);
  }
  return num;
}

function parseIsoDate(raw, fieldName) {
  const str = String(raw).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    throw badRequest(`Invalid "${fieldName}": expected YYYY-MM-DD date string`);
  }
  const [y, m, d] = str.split('-').map((n) => Number.parseInt(n, 10));
  const check = new Date(Date.UTC(y, m - 1, d));
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() + 1 !== m ||
    check.getUTCDate() !== d
  ) {
    throw badRequest(`Invalid "${fieldName}": non-existent calendar date`);
  }
  return str;
}

/**
 * Validates and normalizes provisional GET /api/orders query parameters.
 */
function parseListOrdersQuery(query = {}) {
  let node = null;
  if (query.node !== undefined && String(query.node).trim() !== '') {
    const candidate = String(query.node).trim();
    if (!VALID_NODE_IDS.includes(candidate)) {
      throw badRequest(
        `Invalid "node": expected one of [${VALID_NODE_IDS.join(', ')}]`
      );
    }
    node = candidate;
  }

  const page =
    query.page !== undefined && String(query.page).trim() !== ''
      ? parsePositiveInt(query.page, 'page')
      : 1;

  let limit = DEFAULT_LIMIT;
  if (query.limit !== undefined && String(query.limit).trim() !== '') {
    const parsedLimit = parsePositiveInt(query.limit, 'limit');
    if (parsedLimit > MAX_LIMIT) {
      throw badRequest(`Invalid "limit": maximum allowed page size is ${MAX_LIMIT}`);
    }
    limit = parsedLimit;
  }

  const sortBy =
    query.sortBy !== undefined && String(query.sortBy).trim() !== ''
      ? String(query.sortBy).trim()
      : 'id';
  if (!ALLOWED_SORT_FIELDS.has(sortBy)) {
    throw badRequest(
      `Invalid "sortBy": expected one of [${ORDER_FIELDS.join(', ')}]`
    );
  }

  const sortDir =
    query.sortDir !== undefined && String(query.sortDir).trim() !== ''
      ? String(query.sortDir).trim().toUpperCase()
      : 'ASC';
  if (!ALLOWED_SORT_DIRS.has(sortDir)) {
    throw badRequest('Invalid "sortDir": expected ASC or DESC');
  }

  const userId =
    query.userId !== undefined && String(query.userId).trim() !== ''
      ? parsePositiveInt(query.userId, 'userId')
      : null;

  const deliveryRiderId =
    query.deliveryRiderId !== undefined && String(query.deliveryRiderId).trim() !== ''
      ? parsePositiveInt(query.deliveryRiderId, 'deliveryRiderId')
      : null;

  const orderNumber =
    query.orderNumber !== undefined && String(query.orderNumber).trim() !== ''
      ? String(query.orderNumber).trim()
      : null;
  if (orderNumber !== null && orderNumber.length > 50) {
    throw badRequest('Invalid "orderNumber": exceeds maximum length of 50 characters');
  }

  const dateFrom =
    query.dateFrom !== undefined && String(query.dateFrom).trim() !== ''
      ? parseIsoDate(query.dateFrom, 'dateFrom')
      : null;
  const dateTo =
    query.dateTo !== undefined && String(query.dateTo).trim() !== ''
      ? parseIsoDate(query.dateTo, 'dateTo')
      : null;
  if (dateFrom && dateTo && dateFrom > dateTo) {
    throw badRequest('Invalid date range: "dateFrom" must not exceed "dateTo"');
  }

  return Object.freeze({
    node,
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
  const str = String(rawId || '').trim();
  if (!/^\d+$/.test(str)) {
    throw badRequest('Invalid order ID parameter: expected positive integer');
  }
  return validateOrderId(Number.parseInt(str, 10));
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
  parseListOrdersQuery,
  parseOrderIdParam,
  createOrderService,
};
