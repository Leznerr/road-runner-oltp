'use strict';

const express = require('express');
const { notImplemented } = require('../http/errors');

/**
 * Read-only view of the replication attempts this app instance made (Role C).
 * The log lives in memory and resets when the process restarts; durable
 * missed-write tracking belongs to recovery (Role D).
 */
function createReplicationRouter({ config, replicationManager }) {
  const router = express.Router();

  router.get('/events', (req, res) => {
    if (!replicationManager || typeof replicationManager.recentEvents !== 'function') {
      throw notImplemented('Replication activity is not available', { module: 'replication' });
    }
    res.set('Cache-Control', 'no-store');
    res.status(200).json({ nodeId: config.nodeId, events: replicationManager.recentEvents(50) });
  });

  return router;
}

module.exports = { createReplicationRouter };
