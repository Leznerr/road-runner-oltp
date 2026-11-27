'use strict';

const { badRequest, notImplemented } = require('../http/errors');
const { assertScalarQueryParams, readOptionalScalar } = require('../http/query');

const ALLOWED_REPORT_TYPES = Object.freeze(['summary', 'integrity', 'delivery']);
const REPORT_QUERY_KEYS = new Set(['type']);

function parseReportQuery(query = {}) {
  assertScalarQueryParams(query, REPORT_QUERY_KEYS);
  const rawType = readOptionalScalar(query, 'type', REPORT_QUERY_KEYS);
  const type = rawType !== null ? rawType : 'summary';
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
