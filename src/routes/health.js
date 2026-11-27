'use strict';

const express = require('express');
function createHealthRouter({ healthService }) {
  const router = express.Router();

  router.get('/health', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const health = await healthService.check();
    res.status(health.status === 'healthy' ? 200 : 503).json(health);
  });

  return router;
}

module.exports = {
  createHealthRouter,
};
