'use strict';

const { notImplemented } = require('../http/errors');

/**
 * Provisional distributed transaction and concurrency-control module boundary.
 * Leaves isolation scheduling, lock coordination, and global ID allocation unfinalized
 * for the assigned concurrency-control implementation.
 */
function createTransactionCoordinator({ config, poolManager }) {
  if (!config || !poolManager) {
    throw new TypeError('createTransactionCoordinator requires config and poolManager');
  }

  return Object.freeze({
    status: 'provisional',
    async executeDistributedTransaction() {
      throw notImplemented(
        'Distributed transaction and concurrency-control protocol is not implemented yet',
        { module: 'transactions', nodeId: config.nodeId }
      );
    },
  });
}

module.exports = {
  createTransactionCoordinator,
};
