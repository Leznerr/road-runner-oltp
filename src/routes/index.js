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

/**
 * Wires application domain boundaries and mounts canonical HTTP routes.
 */
function createRootRouter({ config, poolManager, services = {} }) {
  const router = express.Router();

  const orderService =
    services.orderService || createOrderService({ config, poolManager });
  const reportService =
    services.reportService || createReportService({ config, poolManager });

  // Retain provisional coordinators cleanly inside module boundaries for future wiring.
  const coordinators = {
    transactions:
      services.transactionCoordinator ||
      createTransactionCoordinator({ config, poolManager }),
    replication:
      services.replicationManager ||
      createReplicationManager({ config, poolManager }),
    recovery:
      services.recoveryManager ||
      createRecoveryManager({ config, poolManager }),
  };

  router.locals = Object.freeze({ coordinators });
  const healthService = services.healthService || createHealthService({ config, poolManager });
  router.use(createHealthRouter({ healthService }));
  router.use('/api/orders', createOrdersRouter({ orderService }));
  router.use('/api/reports', createReportsRouter({ reportService }));

  return router;
}

module.exports = {
  createRootRouter,
};
