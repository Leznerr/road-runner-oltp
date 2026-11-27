'use strict';

const { performance } = require('node:perf_hooks');
const { VALID_NODE_IDS } = require('../config/constants');
const { DatabaseError } = require('./errors');

function failure(error, phase) {
  if (error.code === 'POOL_QUEUE_LIMIT') return ['unverified', 'POOL_BUSY'];
  if (error.code === 'POOL_CLOSED') return ['unverified', 'POOL_CLOSED'];
  if (error.isTimeout || ['ETIMEDOUT', 'PROTOCOL_SEQUENCE_TIMEOUT'].includes(error.code)) {
    return ['timeout', phase === 'acquire' ? 'ACQUIRE_TIMEOUT' : 'QUERY_TIMEOUT'];
  }
  if (error instanceof DatabaseError || typeof error.code === 'string') {
    return ['unavailable', phase === 'acquire' ? 'CONNECTION_FAILED' : 'QUERY_FAILED'];
  }
  throw error;
}

function createHealthService({ config, poolManager, deadlineMs = 3000 }) {
  const flights = new Map();

  function probe(id) {
    const existing = flights.get(id);
    if (existing) {
      return existing.expired
        ? { id, status: 'unverified', reason: 'PROBE_PENDING', durationMs: 0 }
        : existing.result;
    }

    const started = performance.now();
    const remaining = () => deadlineMs - (performance.now() - started);
    const { promise: result, resolve, reject } = Promise.withResolvers();
    const flight = { result, expired: false };
    flights.set(id, flight);
    let connection;
    let phase = 'acquire';

    function complete(status, reason) {
      resolve({ id, status, durationMs: Math.round(performance.now() - started), ...(reason && { reason }) });
    }

    function removeFlight() {
      if (flights.get(id) === flight) flights.delete(id);
    }

    function dispose(destroy) {
      const owned = connection;
      connection = undefined;
      if (!owned) return;
      if (destroy) {
        owned.destroy();
        return;
      }
      try {
        owned.release();
      } catch (error) {
        owned.destroy();
        throw error;
      }
    }

    const timer = setTimeout(() => {
      flight.expired = true;
      try {
        if (connection) {
          dispose(true);
          removeFlight();
        }
        // An acquisition cannot be removed from the driver queue. Keep its slot
        // until it settles so repeated requests cannot enqueue replacements.
        complete('timeout', phase === 'acquire' ? 'ACQUIRE_TIMEOUT' : 'QUERY_TIMEOUT');
      } catch (error) {
        reject(error);
      }
    }, deadlineMs);

    async function run() {
      try {
        connection = await poolManager.acquireConnection(id);
      } catch (error) {
        return remaining() <= 0 ? ['timeout', 'ACQUIRE_TIMEOUT'] : failure(error, phase);
      }
      if (flight.expired || remaining() <= 0) {
        dispose(false);
        return ['timeout', 'ACQUIRE_TIMEOUT'];
      }

      phase = 'query';
      let result;
      try {
        result = await connection.query({ sql: 'SELECT 1 AS ok', timeout: Math.max(1, Math.ceil(remaining())) });
      } catch (error) {
        dispose(true);
        return remaining() <= 0 ? ['timeout', 'QUERY_TIMEOUT'] : failure(error, phase);
      }
      const overdue = remaining() <= 0;
      dispose(overdue);
      if (overdue || remaining() <= 0) return ['timeout', 'QUERY_TIMEOUT'];

      const rows = result?.[0];
      return Array.isArray(rows) && rows.length === 1 && rows[0]?.ok === 1
        ? ['reachable']
        : ['unavailable', 'UNEXPECTED_RESULT'];
    }

    run().then(
      (outcome) => {
        clearTimeout(timer);
        removeFlight();
        if (!flight.expired) complete(...outcome);
      },
      (error) => {
        clearTimeout(timer);
        removeFlight();
        if (!flight.expired) reject(error);
      },
    );
    return result;
  }

  return {
    async check() {
      const started = performance.now();
      const results = await Promise.allSettled(VALID_NODE_IDS.map(probe));
      const unexpected = results.find((result) => result.status === 'rejected');
      if (unexpected) throw unexpected.reason;
      const nodes = results.map((result) => result.value);
      const reachable = nodes.filter((node) => node.status === 'reachable').length;

      return {
        status: reachable === nodes.length ? 'healthy' : reachable ? 'degraded' : 'unavailable',
        application: { status: 'reachable', nodeId: config.nodeId },
        checkedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - started),
        nodes,
      };
    },
  };
}

module.exports = { createHealthService };
