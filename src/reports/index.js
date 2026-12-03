'use strict';

const { badRequest, serviceUnavailable } = require('../http/errors');
const { assertScalarQueryParams, readOptionalScalar } = require('../http/query');
const { sanitizeDatabaseError } = require('../db');
const { isUnreachable } = require('../access');

const ALLOWED_REPORT_TYPES = Object.freeze(['summary', 'integrity', 'delivery']);
const REPORT_QUERY_KEYS = new Set(['type']);
const NODES = Object.freeze(['central', 'odd', 'even']);
const FRAGMENTS = Object.freeze(['odd', 'even']);
const FIELDS = Object.freeze(['orderNumber', 'userId', 'deliveryDate', 'deliveryRiderId']);
const ORDERS_SQL = 'SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM Orders ORDER BY id';
const SAMPLE_LIMIT = 20;

function parseReportQuery(query = {}) {
  assertScalarQueryParams(query, REPORT_QUERY_KEYS);
  const rawType = readOptionalScalar(query, 'type', REPORT_QUERY_KEYS);
  const type = rawType !== null ? rawType : 'summary';
  if (!ALLOWED_REPORT_TYPES.includes(type)) {
    throw badRequest(`Invalid "type": expected one of [${ALLOWED_REPORT_TYPES.join(', ')}]`);
  }
  return Object.freeze({ type });
}

function fragmentFor(id) {
  return id % 2 === 0 ? 'even' : 'odd';
}

function validId(id) {
  return Number.isSafeInteger(id) && id >= 1 && id <= 2147483647;
}

function indexRows(rows) {
  if (!Array.isArray(rows)) throw new Error('Unexpected report query result');
  const map = new Map();
  for (const raw of rows) {
    // mysql2 is configured to return DATE as strings and INT as numbers.
    const row = {
      id: Number(raw.id),
      orderNumber: raw.orderNumber,
      userId: Number(raw.userId),
      deliveryDate: raw.deliveryDate,
      deliveryRiderId: Number(raw.deliveryRiderId),
    };
    if (!Number.isSafeInteger(row.id) || !Number.isSafeInteger(row.userId) ||
        !Number.isSafeInteger(row.deliveryRiderId) || typeof row.orderNumber !== 'string' ||
        typeof row.deliveryDate !== 'string' || map.has(row.id)) {
      throw new Error('Unexpected order record in report query result');
    }
    map.set(row.id, row);
  }
  return map;
}

function compareCopies(data) {
  const result = { invalidIds: {}, wrongPlacement: {}, pairs: {}, overlap: null, discrepancies: 0 };
  for (const node of NODES) {
    const map = data[node];
    if (!map) continue;
    result.invalidIds[node] = [...map.keys()].filter(id => !validId(id));
    result.discrepancies += result.invalidIds[node].length;
    if (node !== 'central') {
      result.wrongPlacement[node] = [...map.keys()].filter(id => fragmentFor(id) !== node);
      result.discrepancies += result.wrongPlacement[node].length;
    }
  }
  for (const fragment of FRAGMENTS) {
    if (!data.central || !data[fragment]) continue;
    const missing = [];
    const extra = [];
    const mismatched = [];
    const fieldCounts = Object.fromEntries(FIELDS.map(field => [field, 0]));
    for (const [id, centralRow] of data.central) {
      if (fragmentFor(id) !== fragment) continue;
      const replica = data[fragment].get(id);
      if (!replica) {
        missing.push(id);
        continue;
      }
      const changed = FIELDS.filter(field => centralRow[field] !== replica[field]);
      if (changed.length) {
        mismatched.push(id);
        for (const field of changed) fieldCounts[field]++;
      }
    }
    for (const id of data[fragment].keys()) {
      if (!data.central.has(id)) extra.push(id);
    }
    result.pairs[fragment] = { missing, extra, mismatched, fieldCounts };
    result.discrepancies += missing.length + extra.length + mismatched.length;
  }
  if (data.odd && data.even) {
    result.overlap = [...data.odd.keys()].filter(id => data.even.has(id));
    result.discrepancies += result.overlap.length;
  }
  return result;
}

/** Select one logical view; never add a central copy to its replicas. */
function selectView(data) {
  if (data.central) {
    return { source: 'central', coverage: 'FULL CONFIGURED KEYSPACE', rows: [...data.central.values()], excluded: 0 };
  }
  const available = FRAGMENTS.filter(node => data[node]);
  const rows = [];
  let excluded = 0;
  for (const node of available) {
    for (const row of data[node].values()) {
      // Only the designated fragment contributes an ID. Misplaced rows are
      // reported as integrity findings, not counted as additional orders.
      if (validId(row.id) && fragmentFor(row.id) === node) rows.push(row);
      else excluded++;
    }
  }
  return {
    source: available.length === 2 ? 'odd + even fragments' : `${available[0]} fragment`,
    coverage: available.length === 2 ? 'FULL CONFIGURED KEYSPACE (fallback)' : 'PARTIAL KEYSPACE',
    rows,
    excluded,
  };
}

function parityCounts(rows) {
  let odd = 0;
  for (const row of rows) if (fragmentFor(row.id) === 'odd') odd++;
  return { odd, even: rows.length - odd };
}

function groupCounts(rows, key) {
  const counts = new Map();
  for (const row of rows) counts.set(row[key], (counts.get(row[key]) || 0) + 1);
  return [...counts.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

function detail(label, ids) {
  const sorted = [...ids].sort((a, b) => a - b);
  return `${label}: ${sorted.length}` + (sorted.length ?
    ` (sample IDs: ${sorted.slice(0, SAMPLE_LIMIT).join(', ')}${sorted.length > SAMPLE_LIMIT ? ', ...' : ''})` : '');
}

function statusOf(data, findings) {
  const complete = NODES.every(node => data[node]);
  if (findings.discrepancies) return complete ? 'DIVERGENCE OBSERVED' : 'DIVERGENCE OBSERVED (partial checks)';
  return complete ? 'MATCH OBSERVED' : 'INCONCLUSIVE (unavailable nodes)';
}

function header(type, config, data, view, findings, startedAt, finishedAt) {
  const available = NODES.filter(node => data[node]);
  const unavailable = NODES.filter(node => !data[node]);
  const lines = [
    `ROAD RUNNER | ${type.toUpperCase()} REPORT`,
    `Serving application: ${config.nodeId}`,
    `Observation started (UTC): ${startedAt}`,
    `Observation finished (UTC): ${finishedAt}`,
    `Available nodes: ${available.join(', ')}`,
    `Unavailable nodes: ${unavailable.join(', ') || 'none'}`,
    `Logical data source: ${view.source}`,
    `Dataset coverage: ${view.coverage}`,
    `Integrity status: ${statusOf(data, findings)}`,
    'Scope: independent single-statement node observations; not an atomic distributed snapshot.',
    'Freshness is not guaranteed. Concurrent writes or pending recovery can cause temporary differences.',
  ];
  if (unavailable.length) lines.push('WARNING: unavailable nodes were not verified; missing checks are unknown, not zero.');
  if (view.coverage === 'PARTIAL KEYSPACE') lines.push('WARNING: partial data only; counts are not global totals.');
  if (findings.discrepancies) lines.push('WARNING: observed inconsistencies; counts describe the selected source, not a reconciled global truth.');
  if (view.excluded) lines.push(`Excluded invalid/misplaced fallback rows: ${view.excluded}`);
  if (data.central && findings.invalidIds.central.length) lines.push('WARNING: central view includes invalid order IDs; see integrity findings.');
  return lines;
}

function summaryLines(data, view) {
  const counts = parityCounts(view.rows);
  return [
    '', 'LOGICAL ORDER COUNTS (selected source)',
    `Total logical orders: ${view.rows.length}`,
    `Odd orders: ${counts.odd}`,
    `Even orders: ${counts.even}`,
    '', 'PHYSICAL ROW COUNTS (replicas included; do not sum as logical orders)',
    ...NODES.map(node => `${node}: ${data[node] ? data[node].size : 'UNKNOWN (unavailable)'}`),
  ];
}

function integrityLines(data, findings) {
  const lines = ['', 'NODE PLACEMENT AND REPLICA CHECKS'];
  for (const node of NODES) {
    lines.push('', `${node.toUpperCase()}`);
    if (!data[node]) {
      lines.push('Not checked (unavailable)');
      continue;
    }
    lines.push(`Physical rows: ${data[node].size}`, detail('Invalid order IDs', findings.invalidIds[node]));
    if (node !== 'central') lines.push(detail('Wrong-parity rows', findings.wrongPlacement[node]));
  }
  for (const fragment of FRAGMENTS) {
    lines.push('', `CENTRAL vs ${fragment.toUpperCase()}`);
    const pair = findings.pairs[fragment];
    if (!pair) {
      lines.push('Missing, extra and mismatched rows: UNKNOWN (one or both nodes unavailable)');
      continue;
    }
    lines.push(detail('Missing on fragment', pair.missing), detail('Extra on fragment (not on central)', pair.extra),
      detail('Mismatched rows', pair.mismatched));
    for (const field of FIELDS) lines.push(`  ${field} mismatches: ${pair.fieldCounts[field]}`);
  }
  lines.push('', findings.overlap === null ? 'Odd/even overlapping IDs: UNKNOWN (fragment unavailable)' : detail('Odd/even overlapping IDs', findings.overlap));
  lines.push('Differences are observations, not proof of data loss or which copy is newer.');
  return lines;
}

function deliveryLines(view) {
  const dates = groupCounts(view.rows, 'deliveryDate');
  const riders = groupCounts(view.rows, 'deliveryRiderId');
  return [
    '', 'DELIVERY COUNTS (selected source)',
    `Total logical orders: ${view.rows.length}`,
    `Distinct delivery dates: ${dates.length}`,
    `Distinct delivery riders: ${riders.length}`,
    '', 'ORDERS BY DELIVERY DATE', 'Date | Orders',
    ...(dates.length ? dates.map(([date, count]) => `${date} | ${count}`) : ['No orders in selected source']),
    '', 'ORDERS BY DELIVERY RIDER', 'Rider ID | Orders',
    ...(riders.length ? riders.map(([rider, count]) => `${rider} | ${count}`) : ['No orders in selected source']),
  ];
}

/** Read-only operational reports using the existing bounded database pools. */
function createReportService({ config, poolManager }) {
  if (!config || !poolManager) {
    throw new TypeError('createReportService requires config and poolManager');
  }

  async function readNode(node) {
    try {
      const [rows] = await poolManager.execute(node, ORDERS_SQL, []);
      return indexRows(rows);
    } catch (err) {
      const secrets = typeof poolManager.secrets === 'function' ? poolManager.secrets() : [];
      throw sanitizeDatabaseError(err, node, {}, secrets);
    }
  }

  return Object.freeze({
    async generateReport(query = {}) {
      const { type } = parseReportQuery(query);
      const startedAt = new Date().toISOString();
      const settled = await Promise.allSettled(NODES.map(readNode));
      const data = {};
      for (let i = 0; i < NODES.length; i++) {
        const result = settled[i];
        if (result.status === 'fulfilled') data[NODES[i]] = result.value;
        // Do not hide schema, authorization, or programming failures as outages.
        else if (!isUnreachable(result.reason)) throw result.reason;
      }
      if (!NODES.some(node => data[node])) {
        throw serviceUnavailable('Reports unavailable: no database node could be reached', {
          endpoint: 'GET /api/reports', module: 'reports', nodeId: config.nodeId,
        }, 'DB_UNAVAILABLE');
      }
      const finishedAt = new Date().toISOString();
      const findings = compareCopies(data);
      const view = selectView(data);
      const lines = header(type, config, data, view, findings, startedAt, finishedAt);
      if (type === 'summary') lines.push(...summaryLines(data, view));
      else if (type === 'integrity') lines.push(...integrityLines(data, findings));
      else lines.push(...deliveryLines(view));
      return lines.join('\n') + '\n';
    },
  });
}

module.exports = {
  ALLOWED_REPORT_TYPES,
  parseReportQuery,
  createReportService,
};
