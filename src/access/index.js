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
 * Role C (with Role A) — transparent access to every order from any node.
 *
 * The caller never names a database. Each app instance holds pools to all three
 * databases and routes reads by the record's placement:
 *
 *   by id   Node 1 first, because it is the one copy that receives every
 *           acknowledged write (creates, orderNumber changes and fragment
 *           failovers all commit there). If Node 1 is unreachable, the row's
 *           parity fragment answers instead.
 *   search  Node 1 first. If Node 1 is unreachable, the same query runs on both
 *           fragments and the two sorted results are merged, which reconstructs
 *           Node 1 because the fragments are disjoint and complete. If a fragment
 *           is also down, the rows that are still reachable are returned and the
 *           missing fragment is reported.
 *
 * Every read runs in a short transaction at TX_ISOLATION_LEVEL, the level the
 * concurrency experiments selected. Only connectivity failures trigger a fallback;
 * any other error is a real failure and is rethrown.
 */

const ORDER_COLUMNS = Object.freeze(['id', 'orderNumber', 'userId', 'deliveryDate', 'deliveryRiderId']);
const SELECT_COLUMNS = ORDER_COLUMNS.map((c) => `\`${c}\``).join(', ');
const FRAGMENTS = Object.freeze(['odd', 'even']);
const NUMERIC_COLUMNS = new Set(['id', 'userId', 'deliveryRiderId']);
const collator = new Intl.Collator('en', { sensitivity: 'base' });

/** True when the node could not be reached, so another copy may answer. */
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

/** Builds the WHERE clause shared by the central query and both fragment queries. */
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
  // sortBy/sortDir are allowlisted by parseListOrdersQuery; id breaks ties so the
  // central order and the merged fragment order are identical.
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

function createReadRouter({ config, poolManager }) {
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
      // Normalizes errors raised before the transaction started (e.g. while
      // acquiring the connection) so connectivity is classified consistently.
      throw sanitizeDatabaseError(err, nodeKey, {}, secrets);
    }
  }

  /** Resolves to { order|null, source } or throws if no copy of the row is reachable. */
  async function getOrder(id) {
    validateOrderId(id);
    const { fragmentNode } = getRecordPlacement(id);
    const sql = `SELECT ${SELECT_COLUMNS} FROM Orders WHERE id = ?`;
    let lastError;
    for (const nodeKey of ['central', fragmentNode]) {
      try {
        const rows = await readOn(nodeKey, sql, [id]);
        return { order: rows[0] || null, source: nodeKey };
      } catch (err) {
        if (!isUnreachable(err)) throw err;
        lastError = err;
      }
    }
    throw lastError;
  }

  /**
   * Resolves to { orders, source, missing } where source is 'central' or
   * 'fragments' and missing lists fragments that could not be reached.
   */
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
      return { orders, source: 'central', missing: [] };
    } catch (err) {
      if (!isUnreachable(err)) throw err;
    }

    // Node 1 is down: union of the two disjoint fragments. Each fragment returns
    // its first offset+limit rows in the same order; merging them and skipping
    // `offset` rows gives exactly the page Node 1 would have returned.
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
    return { orders: merged.slice(offset, window), source: 'fragments', missing };
  }

  return Object.freeze({ isolationLevel, getOrder, listOrders });
}

module.exports = {
  isUnreachable,
  buildFilter,
  compareRows,
  createReadRouter,
};
