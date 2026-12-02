'use strict';

const express = require('express');

/**
 * Role D endpoints: outbox status and manual catch-up (used in the live demo and
 * in the FR-1..FR-4 test scripts). The periodic loop in server.js does the same
 * replay automatically.
 */
function createRecoveryRouter({ recoveryManager }) {
  const router = express.Router();

  router.get('/status', async (req, res) => {
    res.status(200).json(await recoveryManager.getStatus());
  });

  router.post('/replay', async (req, res) => {
    const target = typeof req.query.target === 'string' ? req.query.target : undefined;
    res.status(200).json(await recoveryManager.replayPendingOperations({ targetNode: target }));
  });

  return router;
}

module.exports = { createRecoveryRouter };
