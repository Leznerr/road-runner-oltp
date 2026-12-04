'use strict';

const PROBED = Symbol('isolationProbe');
const SET_TX_LEVEL = /^\s*SET\s+TRANSACTION\s+ISOLATION\s+LEVEL\s+([A-Z ]+?)\s*;?\s*$/i;
const ORDER_WRITE = /^\s*(UPDATE|DELETE\s+FROM)\s+Orders\b.*\bWHERE\s+id\s*=\s*\?\s*$/is;

/**
 * Records the isolation level MySQL accepted (SET TRANSACTION ... then BEGIN) on
 * each connection that writes an order, because @@transaction_isolation does not
 * show a one-shot level from inside the transaction.
 */
function createIsolationProbe(poolManager) {
  const writes = [];

  function instrument(conn, nodeKey) {
    if (!conn || conn[PROBED]) return conn;
    const state = { pending: null, active: null };
    const original = {
      query: conn.query.bind(conn),
      execute: conn.execute.bind(conn),
      beginTransaction: conn.beginTransaction.bind(conn),
      commit: conn.commit.bind(conn),
      rollback: conn.rollback.bind(conn),
    };

    function observe(sql, params) {
      const text = typeof sql === 'string' ? sql : sql && sql.sql;
      if (typeof text !== 'string') return;
      const level = SET_TX_LEVEL.exec(text);
      if (level) {
        state.pending = level[1].toUpperCase().replace(/\s+/g, ' ');
        return;
      }
      const write = ORDER_WRITE.exec(text);
      if (write && Array.isArray(params) && params.length > 0) {
        writes.push({
          nodeKey,
          orderId: Number(params[params.length - 1]),
          statement: write[1].toUpperCase().startsWith('DELETE') ? 'DELETE' : 'UPDATE',
          isolationLevel: state.active,
          threadId: conn.threadId ?? (conn.connection && conn.connection.threadId) ?? null,
          at: new Date().toISOString(),
        });
      }
    }

    conn.query = async (sql, params) => {
      const result = await original.query(sql, params);
      observe(sql, params);
      return result;
    };
    conn.execute = async (sql, params) => {
      const result = await original.execute(sql, params);
      observe(sql, params);
      return result;
    };
    conn.beginTransaction = async () => {
      const result = await original.beginTransaction();
      state.active = state.pending;
      state.pending = null;
      return result;
    };
    conn.commit = async () => {
      state.active = null;
      return original.commit();
    };
    conn.rollback = async () => {
      state.active = null;
      return original.rollback();
    };
    conn[PROBED] = true;
    return conn;
  }

  const probedPoolManager = Object.freeze({
    ...poolManager,
    async acquireConnection(nodeKey, options) {
      return instrument(await poolManager.acquireConnection(nodeKey, options), nodeKey);
    },
  });

  /** The latest order write on `nodeKey`: called from an afterWrite hook, it is the writer's own. */
  function lastWrite(nodeKey, orderId) {
    for (let i = writes.length - 1; i >= 0; i -= 1) {
      if (writes[i].nodeKey === nodeKey && writes[i].orderId === Number(orderId)) return writes[i];
    }
    return null;
  }

  return Object.freeze({ poolManager: probedPoolManager, lastWrite, writes });
}

module.exports = { createIsolationProbe };
