'use strict';

const express = require('express');
const { createOrderService } = require('../orders');
const { createReportService } = require('../reports');
const { createHealthService } = require('../db/health');
const { createTransactionCoordinator } = require('../transactions');
const { createReplicationManager } = require('../replication');
const { createRecoveryManager } = require('../recovery');
const { createHealthRouter } = require('./health');
const { createOrdersRouter } = require('./orders');
const { createReportsRouter } = require('./reports');
const { createRecoveryRouter } = require('./recovery');
const { createReplicationRouter } = require('./replication');

/**
 * Wires application domain boundaries and mounts canonical HTTP routes.
 */
function createRootRouter({ config, poolManager, services = {} }) {
  const router = express.Router();

  // Build order: replication (Role C) -> transaction coordinator (Role B) -> order service.
  // The coordinator calls replicateMutation after each local commit while holding the
  // global lock; see docs/CONCURRENCY_DESIGN.md §4.
  // Recovery (Role D) is built first so the coordinator can log missed writes while
  // it holds the global locks; it then borrows the coordinator's lock manager for replay.
  const replicationManager =
    services.replicationManager || createReplicationManager({ config, poolManager });
  const recoveryManager =
    services.recoveryManager || createRecoveryManager({ config, poolManager });
  const transactionCoordinator =
    services.transactionCoordinator ||
    createTransactionCoordinator({ config, poolManager, replicationManager, recoveryManager });
  if (
    typeof recoveryManager.attachCoordinator === 'function' &&
    typeof transactionCoordinator.withGlobalLocks === 'function'
  ) {
    recoveryManager.attachCoordinator(transactionCoordinator);
  }

  const orderService =
    services.orderService ||
    createOrderService({ config, poolManager, transactionCoordinator, recoveryManager });
  const reportService =
    services.reportService || createReportService({ config, poolManager });

  const coordinators = {
    transactions: transactionCoordinator,
    replication: replicationManager,
    recovery: recoveryManager,
  };

  router.locals = Object.freeze({ coordinators });
  const healthService = services.healthService || createHealthService({ config, poolManager });
  router.use(createHealthRouter({ healthService }));
  router.use('/api/orders', createOrdersRouter({ orderService }));
  router.use('/api/reports', createReportsRouter({ reportService }));
  router.use('/api/recovery', createRecoveryRouter({ recoveryManager }));
  router.use('/api/replication', createReplicationRouter({ config, replicationManager }));

  return router;
}

module.exports = {
  createRootRouter,
};
