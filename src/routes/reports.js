'use strict';

const express = require('express');
const { parseReportQuery } = require('../reports');

/**
 * Provisional REST router for operational text-based reports.
 */
function createReportsRouter({ reportService }) {
  const router = express.Router();

  router.get('/', async (req, res) => {
    const query = parseReportQuery(req.query);
    const report = await reportService.generateReport(query);
    res.status(200).type('text/plain; charset=utf-8').send(report);
  });

  return router;
}

module.exports = {
  createReportsRouter,
};
