'use strict';

const { EventEmitter } = require('node:events');
const { getRecordPlacement, withTransactionOnManager } = require('../../src/db');

/**
 * TEST STAND-IN for Role C's replication. It is used only by the concurrency
 * harness while `src/replication` is still provisional, so that cross-copy
 * reads in Cases 1–3 observe realistic propagation. It is NOT the group's
 * replication algorithm and must not be wired into the application.
 *
 * It applies a committed mutation to the *other* copy of the row
 * (central <-> parity fragment) in its own local transaction, idempotently
 * (upsert by id; deleting a missing row is a no-op), which is the contract in
 * docs/CONCURRENCY_DESIGN.md §4.2.
 */
function createStandInReplicator({ poolManager, lockTimeoutS }) {
  async function replicateMutation(mutation) {
    const placement = getRecordPlacement(mutation.id);
    const targetNode = mutation.sourceNode === 'central' ? placement.fragmentNode : 'central';

    await withTransactionOnManager(poolManager, targetNode, 'READ COMMITTED', async (conn) => {
      await conn.query('SET SESSION innodb_lock_wait_timeout = ?', [lockTimeoutS]);
      if (mutation.op === 'delete') {
        await conn.execute('DELETE FROM Orders WHERE id = ?', [mutation.id]);
        return;
      }
      const row = mutation.after;
      await conn.execute(
        'INSERT INTO Orders (id, orderNumber, userId, deliveryDate, deliveryRiderId) VALUES (?, ?, ?, ?, ?) ' +
          'ON DUPLICATE KEY UPDATE orderNumber = VALUES(orderNumber), userId = VALUES(userId), ' +
          'deliveryDate = VALUES(deliveryDate), deliveryRiderId = VALUES(deliveryRiderId)',
        [row.id, row.orderNumber, row.userId, row.deliveryDate, row.deliveryRiderId]
      );
    });

    return { targetNode };
  }

  return Object.freeze({ status: 'stand-in', replicateMutation });
}

/**
 * Wraps a replication manager (Role C's real one, or the stand-in) and emits
 * `committed` (the coordinator called replicate, i.e. the local commit is done)
 * and `replicated` / `replicationFailed` events that drive the harness schedules.
 */
function createSignalingReplicator(inner) {
  const events = new EventEmitter();
  events.setMaxListeners(0);

  async function replicateMutation(mutation) {
    events.emit('committed', mutation);
    try {
      const outcome = await inner.replicateMutation(mutation);
      if (outcome && Array.isArray(outcome.divergedColumns) && outcome.divergedColumns.length > 0) {
        const err = Object.assign(
          new Error(`Replication diverged on ${outcome.divergedColumns.join(', ')}`),
          { code: 'REPLICATION_DIVERGED', outcome }
        );
        events.emit('replicationFailed', mutation, err);
        return outcome;
      }
      events.emit('replicated', mutation, outcome);
      return outcome;
    } catch (err) {
      events.emit('replicationFailed', mutation, err);
      throw err;
    }
  }

  function waitFor(eventName, id, { timeoutMs = null } = {}) {
    let cleanup = () => {};
    let settled = false;
    const promise = new Promise((resolve, reject) => {
      let timer = null;
      const listener = (mutation, ...rest) => {
        if (mutation && mutation.id === id && !settled) {
          settled = true;
          cleanup();
          resolve({ mutation, rest, at: performance.now() });
        }
      };
      cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        events.off(eventName, listener);
      };
      events.on(eventName, listener);
      if (typeof timeoutMs === 'number' && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            cleanup();
            reject(Object.assign(new Error(`Timed out waiting for ${eventName} on order ${id}`), {
              code: 'SIGNAL_WAIT_TIMEOUT',
            }));
          }
        }, timeoutMs);
      }
    });
    promise.cancel = cleanup;
    return promise;
  }

  /** Collects every committed mutation of order `id`, in commit order, until `stop()`. */
  function collectCommits(id) {
    const commits = [];
    const listener = (mutation) => {
      if (mutation.id === id) {
        commits.push({ op: mutation.op, sourceNode: mutation.sourceNode, committedAt: mutation.committedAt });
      }
    };
    events.on('committed', listener);
    return { commits, stop: () => events.off('committed', listener) };
  }

  return Object.freeze({
    status: 'active',
    innerStatus: inner.status,
    replicateMutation,
    waitFor,
    collectCommits,
    on: (eventName, listener) => events.on(eventName, listener),
    off: (eventName, listener) => events.off(eventName, listener),
    once: (eventName, listener) => events.once(eventName, listener),
    removeListener: (eventName, listener) => events.removeListener(eventName, listener),
    listenerCount: (eventName) => events.listenerCount(eventName),
  });
}

module.exports = {
  createStandInReplicator,
  createSignalingReplicator,
};
