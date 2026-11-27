'use strict';

const { badRequest, notImplemented } = require('../http/errors');

const ALLOWED_REPORT_TYPES = Object.freeze(['summary', 'integrity', 'delivery']);

function parseReportQuery(query = {}) {
  const type =
    query.type !== undefined && String(query.type).trim() !== ''
      ? String(query.type).trim()
      : 'summary';
  if (!ALLOWED_REPORT_TYPES.includes(type)) {
    throw badRequest(
      `Invalid "type": expected one of [${ALLOWED_REPORT_TYPES.join(', ')}]`
    );
  }
  return Object.freeze({ type });
}

/**
 * Provisional operational text-based reporting service boundary.
 */
function createReportService({ config, poolManager }) {
  if (!config || !poolManager) {
    throw new TypeError('createReportService requires config and poolManager');
  }

  return Object.freeze({
    async generateReport() {
      throw notImplemented('Operational text-based report generation is not implemented yet', {
        endpoint: 'GET /api/reports',
        nodeId: config.nodeId,
        plannedContentType: 'text/plain',
      });
    },
  });
}

module.exports = {
  ALLOWED_REPORT_TYPES,
  parseReportQuery,
  createReportService,
};
