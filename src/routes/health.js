'use strict';

const express = require('express');
const { notImplemented } = require('../http/errors');

/**
 * Canonical health route (GET /health).
 * Live database health probes remain unimplemented until explicit per-pool
 * acquisition and probe deadlines are configured (a bounded queueLimit alone
 * does not guarantee bounded acquisition wait duration).
 */
function createHealthRouter({ config }) {
  const router = express.Router();

  router.get('/health', (req, res, next) => {
    next(
      notImplemented('Application and database health probes are not implemented yet', {
        endpoint: 'GET /health',
        nodeId: config.nodeId,
      })
    );
  });

  return router;
}

module.exports = {
  createHealthRouter,
};
