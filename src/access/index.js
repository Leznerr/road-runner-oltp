'use strict';

const { DEFAULT_TX_ISOLATION_LEVEL } = require('../config/constants');
const {
  DatabaseError,
  getRecordPlacement,
  normalizeIsolationLevel,
  sanitizeDatabaseError,
  validateOrderId,
  withTransactionOnManager,
} = require('../db');

/**
 * Role C: read routing. Node 1 first; if it is unreachable, the row's fragment
 * (by id) or both fragments merged (search). Only connectivity errors fall back.
 */

const ORDER_COLUMNS = Object.freeze(['id', 'orderNumber', 'userId', 'deliveryDate', 'deliveryRiderId']);
const SELECT_COLUMNS = ORDER_COLUMNS.map((c) => `\`${c}\``).join(', ');
const FRAGMENTS = Object.freeze(['odd', 'even']);
const NUMERIC_COLUMNS = new Set(['id', 'userId', 'deliveryRiderId']);
const collator = new Intl.Collator('en', { sensitivity: 'base' });

function isUnreachable(err) {
  return (
    err instanceof DatabaseError &&
    Boolean(
      err.isConnectionError ||
        err.isTimeout ||
        err.code === 'POOL_CLOSED' ||
        err.code === 'POOL_QUEUE_LIMIT' ||
        err.code === 'POOL_ACQUIRE_TIMEOUT'
    )
  );
}

function toOrderRow(raw) {
  return Object.freeze({
    id: Number(raw.id),
    orderNumber: raw.orderNumber,
    userId: Number(raw.userId),
    deliveryDate: raw.deliveryDate,
    deliveryRiderId: Number(raw.deliveryRiderId),
  });
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function buildFilter(query) {
  const clauses = [];
  const params = [];
  if (query.orderNumber) {
    clauses.push('`orderNumber` LIKE ?');
    params.push(`${escapeLike(query.orderNumber)}%`);
  }
  if (query.userId) {
    clauses.push('`userId` = ?');
    params.push(query.userId);
  }
  if (query.deliveryRiderId) {
    clauses.push('`deliveryRiderId` = ?');
    params.push(query.deliveryRiderId);
  }
  if (query.dateFrom) {
    clauses.push('`deliveryDate` >= ?');
    params.push(query.dateFrom);
  }
  if (query.dateTo) {
    clauses.push('`deliveryDate` <= ?');
    params.push(query.dateTo);
  }
  return { where: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', params };
}

function orderByClause(sortBy, sortDir) {
  // id breaks ties so central and the merged fragments order rows identically.
  return sortBy === 'id'
    ? ` ORDER BY \`id\` ${sortDir}`
    : ` ORDER BY \`${sortBy}\` ${sortDir}, \`id\` ${sortDir}`;
}

function compareRows(sortBy, sortDir) {
  const sign = sortDir === 'DESC' ? -1 : 1;
  return (a, b) => {
    let cmp;
    if (NUMERIC_COLUMNS.has(sortBy)) {
      cmp = a[sortBy] - b[sortBy];
    } else if (sortBy === 'deliveryDate') {
      cmp = a.deliveryDate < b.deliveryDate ? -1 : a.deliveryDate > b.deliveryDate ? 1 : 0;
    } else {
      cmp = collator.compare(a[sortBy], b[sortBy]);
    }
    if (cmp === 0) cmp = a.id - b.id;
    return sign * cmp;
  };
}

function createReadRouter({ config, poolManager, catchUp = null }) {
  if (!config || !poolManager) {
    throw new TypeError('createReadRouter requires config and poolManager');
  }
  const isolationLevel = normalizeIsolationLevel(
    (config.transactions && config.transactions.isolationLevel) || DEFAULT_TX_ISOLATION_LEVEL
  );

  const secrets = typeof poolManager.secrets === 'function' ? poolManager.secrets() : [];

  async function readOn(nodeKey, sql, params) {
    try {
      return await withTransactionOnManager(poolManager, nodeKey, isolationLevel, async (conn) => {
        const [rows] = await conn.execute(sql, params);
        return rows.map(toOrderRow);
      });
    } catch (err) {
      throw sanitizeDatabaseError(err, nodeKey, {}, secrets);
    }
  }

  // Adds `freshness` (current | catching-up | unverified) when a catch-up check is wired.
  async function withFreshness(result, sources, skip) {
    if (!catchUp) return result;
    let freshness = 'unverified';
    try {
      const { catchingUp, unverified } = await catchUp(sources, { skip });
      if (catchingUp.length) freshness = 'catching-up';
      else if (!unverified.length) freshness = 'current';
    } catch {
      // A failed check must never report the data as current.
    }
    return { ...result, freshness };
  }

  async function getOrder(id) {
    validateOrderId(id);
    const { fragmentNode } = getRecordPlacement(id);
    const sql = `SELECT ${SELECT_COLUMNS} FROM Orders WHERE id = ?`;
    let lastError;
    for (const nodeKey of ['central', fragmentNode]) {
      try {
        const rows = await readOn(nodeKey, sql, [id]);
        return withFreshness({ order: rows[0] || null, source: nodeKey }, [nodeKey], lastError ? ['central'] : []);
      } catch (err) {
        if (!isUnreachable(err)) throw err;
        lastError = err;
      }
    }
    throw lastError;
  }

  async function listOrders(query) {
    const { where, params } = buildFilter(query);
    const order = orderByClause(query.sortBy, query.sortDir);
    const offset = (query.page - 1) * query.limit;

    try {
      const orders = await readOn(
        'central',
        `SELECT ${SELECT_COLUMNS} FROM Orders${where}${order} LIMIT ${query.limit} OFFSET ${offset}`,
        params
      );
      return withFreshness({ orders, source: 'central', missing: [] }, ['central'], []);
    } catch (err) {
      if (!isUnreachable(err)) throw err;
    }

    // Node 1 is down: the fragments are disjoint, so merging each one's first
    // offset+limit rows and slicing gives the same page Node 1 would return.
    const window = offset + query.limit;
    const settled = await Promise.allSettled(
      FRAGMENTS.map((nodeKey) =>
        readOn(nodeKey, `SELECT ${SELECT_COLUMNS} FROM Orders${where}${order} LIMIT ${window}`, params)
      )
    );
    const missing = [];
    const merged = [];
    settled.forEach((result, i) => {
      if (result.status === 'fulfilled') {
        merged.push(...result.value);
      } else if (isUnreachable(result.reason)) {
        missing.push(FRAGMENTS[i]);
      } else {
        throw result.reason;
      }
    });
    if (missing.length === FRAGMENTS.length) {
      throw settled[0].reason;
    }
    merged.sort(compareRows(query.sortBy, query.sortDir));
    const answered = FRAGMENTS.filter((f) => !missing.includes(f));
    return withFreshness(
      { orders: merged.slice(offset, window), source: 'fragments', missing },
      answered,
      ['central', ...missing]
    );
  }

  return Object.freeze({ isolationLevel, getOrder, listOrders });
}

module.exports = {
  isUnreachable,
  buildFilter,
  compareRows,
  createReadRouter,
};
