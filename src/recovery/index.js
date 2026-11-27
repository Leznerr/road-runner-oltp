'use strict';

const { notImplemented } = require('../http/errors');

/**
 * Provisional failure-recovery module boundary.
 * Leaves recovery logging, missed-write replay, and node catch-up strategies
 * unfinalized for the assigned recovery implementation.
 */
function createRecoveryManager({ config, poolManager }) {
  if (!config || !poolManager) {
    throw new TypeError('createRecoveryManager requires config and poolManager');
  }

  return Object.freeze({
    status: 'provisional',
    async replayPendingOperations() {
      throw notImplemented('Failure recovery and catch-up protocol is not implemented yet', {
        module: 'recovery',
        nodeId: config.nodeId,
      });
    },
  });
}

module.exports = {
  createRecoveryManager,
};
