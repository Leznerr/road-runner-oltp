'use strict';

const { performance } = require('node:perf_hooks');

const ISO_SQL_RE = /^SET\s+(?:(SESSION)\s+)?TRANSACTION\s+ISOLATION\s+LEVEL\s+(READ UNCOMMITTED|READ COMMITTED|REPEATABLE READ|SERIALIZABLE)\b/i;
const MUTATION_SQL_RE = /^\s*(UPDATE|DELETE\s+FROM)\s+Orders\b/i;

/**
 * Non-invasive test-harness wrapper around `poolManager` that observes actual
 * pinned transaction isolation statements, server `CONNECTION_ID()`, `DATABASE()`,
 * and transaction start/end timestamps without modifying production code.
 */
function createTelemetryPoolManager(rawPoolManager) {
  if (!rawPoolManager || typeof rawPoolManager.acquireConnection !== 'function') {
    return rawPoolManager;
  }

  const writerTxsByOrderId = new Map();

  function recordCompletedWriterTx(tx) {
    if (!tx || tx.orderIds.size === 0) return;
    const summary = {
      nodeKey: tx.nodeKey,
      dbName: tx.dbName,
      connectionId: tx.connectionId,
      requestedIsolation: tx.requestedIsolation,
      isolationScope: tx.isolationScope,
      isolationSqlExecuted: Boolean(tx.isolationSql),
      isolationSql: tx.isolationSql,
      sessionBaselineIsolation: tx.sessionBaselineIsolation,
      txOpenedAt: tx.txOpenedAt,
      txStartedMs: tx.txStartedMs,
      txEndedMs: tx.txEndedMs,
      txEndedAt: tx.txEndedAt,
      outcome: tx.outcome,
      ...(tx.error ? { error: tx.error } : {}),
    };
    for (const orderId of tx.orderIds) {
      const list = writerTxsByOrderId.get(orderId) || [];
      list.push(summary);
      writerTxsByOrderId.set(orderId, list);
    }
  }

  async function acquireConnection(nodeKey) {
    const conn = await rawPoolManager.acquireConnection(nodeKey);
    if (!conn || conn.__rrTelemetryWrapped) return conn;

    const rawQuery = conn.query.bind(conn);
    const rawExecute = typeof conn.execute === 'function' ? conn.execute.bind(conn) : null;
    const rawBegin = typeof conn.beginTransaction === 'function' ? conn.beginTransaction.bind(conn) : null;
    const rawCommit = typeof conn.commit === 'function' ? conn.commit.bind(conn) : null;
    const rawRollback = typeof conn.rollback === 'function' ? conn.rollback.bind(conn) : null;

    let pendingIso = null;
    let pendingScope = null;
    let pendingIsoSql = null;
    let activeTx = null;

    function inspectIsoSql(sql) {
      if (typeof sql !== 'string') return;
      const m = ISO_SQL_RE.exec(sql.trim());
      if (m) {
        pendingScope = m[1] ? 'SESSION' : 'NEXT_TX';
        pendingIso = m[2].toUpperCase().replace(/\s+/g, ' ');
        pendingIsoSql = sql.trim();
      }
    }

    async function captureServerMeta() {
      if (!activeTx || activeTx.connectionId !== null) return;
      try {
        const [rows] = await rawQuery(
          'SELECT CONNECTION_ID() AS connectionId, DATABASE() AS dbName, @@transaction_isolation AS sessionBaseline'
        );
        if (rows && rows[0]) {
          activeTx.connectionId = Number(rows[0].connectionId);
          activeTx.dbName = rows[0].dbName || null;
          activeTx.sessionBaselineIsolation = rows[0].sessionBaseline
            ? String(rows[0].sessionBaseline).replace(/-/g, ' ')
            : null;
        }
      } catch {
        // Keep best-effort telemetry when tests pass minimal connection mocks.
      }
    }

    conn.query = async function trackedQuery(sql, params) {
      const res = await rawQuery(sql, params);
      inspectIsoSql(sql);
      return res;
    };

    if (rawExecute) {
      conn.execute = async function trackedExecute(sql, params) {
        if (activeTx && typeof sql === 'string' && MUTATION_SQL_RE.test(sql) && Array.isArray(params) && params.length > 0) {
          const maybeId = Number(params[params.length - 1]);
          if (Number.isSafeInteger(maybeId) && maybeId > 0) {
            activeTx.orderIds.add(maybeId);
          }
          await captureServerMeta();
        }
        return rawExecute(sql, params);
      };
    }

    if (rawBegin) {
      conn.beginTransaction = async function trackedBegin() {
        const res = await rawBegin();
        activeTx = {
          nodeKey,
          dbName: null,
          connectionId: null,
          requestedIsolation: pendingIso,
          isolationScope: pendingScope,
          isolationSql: pendingIsoSql,
          sessionBaselineIsolation: null,
          txOpenedAt: new Date().toISOString(),
          txStartedMs: performance.now(),
          txEndedMs: null,
          txEndedAt: null,
          orderIds: new Set(),
          outcome: null,
          error: null,
        };
        pendingIso = null;
        pendingScope = null;
        pendingIsoSql = null;
        return res;
      };
    }

    if (rawCommit) {
      conn.commit = async function trackedCommit() {
        try {
          const res = await rawCommit();
          if (activeTx) {
            activeTx.txEndedMs = performance.now();
            activeTx.txEndedAt = new Date().toISOString();
            activeTx.outcome = 'committed';
            recordCompletedWriterTx(activeTx);
            activeTx = null;
          }
          return res;
        } catch (err) {
          if (activeTx) {
            activeTx.txEndedMs = performance.now();
            activeTx.txEndedAt = new Date().toISOString();
            activeTx.outcome = 'commit_error';
            activeTx.error = (err && (err.code || err.message)) || 'COMMIT_ERROR';
            recordCompletedWriterTx(activeTx);
            activeTx = null;
          }
          throw err;
        }
      };
    }

    if (rawRollback) {
      conn.rollback = async function trackedRollback() {
        try {
          return await rawRollback();
        } finally {
          if (activeTx) {
            activeTx.txEndedMs = performance.now();
            activeTx.txEndedAt = new Date().toISOString();
            activeTx.outcome = 'rolled_back';
            recordCompletedWriterTx(activeTx);
            activeTx = null;
          }
        }
      };
    }

    conn.__rrTelemetryWrapped = true;
    return conn;
  }

  return Object.freeze({
    ...rawPoolManager,
    nodeIds: rawPoolManager.nodeIds,
    getPool: rawPoolManager.getPool,
    execute: rawPoolManager.execute,
    query: rawPoolManager.query,
    close: rawPoolManager.close,
    isClosed: rawPoolManager.isClosed,
    secrets: rawPoolManager.secrets,
    acquireConnection,
    telemetry: Object.freeze({
      getWriterTx: (orderId, expectedNodeKey = null) => {
        const list = writerTxsByOrderId.get(orderId);
        if (!list || list.length === 0) return null;
        if (expectedNodeKey) {
          return list.find((item) => item.nodeKey === expectedNodeKey) || list[0];
        }
        return list[0];
      },
      getOrderTxs: (orderId) => [...(writerTxsByOrderId.get(orderId) || [])],
      clearWriterTx: (orderId) => writerTxsByOrderId.delete(orderId),
    }),
  });
}

module.exports = { createTelemetryPoolManager };
