'use strict';

const { notImplemented } = require('../http/errors');

/**
 * Provisional bidirectional replication module boundary.
 * Leaves acknowledgment semantics, propagation ordering, conflict resolution, and
 * write-authority rules unfinalized for the assigned replication implementation.
 */
function createReplicationManager({ config, poolManager }) {
  if (!config || !poolManager) {
    throw new TypeError('createReplicationManager requires config and poolManager');
  }

  return Object.freeze({
    status: 'provisional',
    async replicateMutation() {
      throw notImplemented('Custom bidirectional replication protocol is not implemented yet', {
        module: 'replication',
        nodeId: config.nodeId,
      });
    },
  });
}

module.exports = {
  createReplicationManager,
};
