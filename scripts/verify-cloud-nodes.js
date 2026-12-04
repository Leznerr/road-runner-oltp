#!/usr/bin/env node
'use strict';

/**
 * Verifies all three Road Runner databases directly over configured mysql2 pools
 * (local Compose or CCS Cloud TLS `verify_identity`). Read-only and non-destructive.
 *
 *   npm run verify:cloud -- --allow-remote [--check-migrations]
 *   APP_ENV_FILE=.env.app npm run verify:cloud
 *
 * Performs the same checks as scripts/verify-nodes.js without requiring Docker or
 * local CLI tools:
 *   1. database privileges are scoped to each node's configured database;
 *   2. InnoDB, utf8mb4_0900_ai_ci, no AUTO_INCREMENT, canonical 5 columns,
 *      exact 2 indexes, baseline counts (20,000 / 10,000 / 10,000), uniqueness,
 *      zero NULLs, and odd/even parity;
 *   3. odd and even fragments are disjoint and reconstruct central byte for byte;
 *   4. optionally requires RecoveryLog and a valid Central OrderIdAllocator.
 */

const { parseArgs } = require('node:util');
const { isLoopbackHost, loadConfig } = require('../src/config');
const { createPoolManager } = require('../src/db');
const { assertValidRecoverySchema, inspectRecoveryTable } = require('./migrate-recovery');
const { verifyReconstruction } = require('./verify-nodes');

const CLOUD_NODES = Object.freeze([
  { key: 'central', service: 'node1-central', expectedRows: 20000, parity: 'ALL' },
  { key: 'odd', service: 'node2-odd', expectedRows: 10000, parity: 'ODD' },
  { key: 'even', service: 'node3-even', expectedRows: 10000, parity: 'EVEN' },
]);

const METADATA_SQL = `
SELECT
  t.ENGINE AS engine,
  t.TABLE_COLLATION AS tableCollation,
  COALESCE(CAST(t.AUTO_INCREMENT AS CHAR), 'NULL') AS autoInc,
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Orders') AS actualColCount,
  (SELECT COUNT(*)
   FROM information_schema.COLUMNS c
   INNER JOIN (
     SELECT 1 AS ORDINAL_POSITION, 'id' AS COLUMN_NAME, 'int' AS COLUMN_TYPE, 'NO' AS IS_NULLABLE, 'PRI' AS COLUMN_KEY, '' AS CHARACTER_SET_NAME, '' AS COLLATION_NAME, '' AS EXTRA
     UNION ALL SELECT 2, 'orderNumber', 'varchar(50)', 'NO', 'UNI', 'utf8mb4', 'utf8mb4_0900_ai_ci', ''
     UNION ALL SELECT 3, 'userId', 'int', 'NO', '', '', '', ''
     UNION ALL SELECT 4, 'deliveryDate', 'date', 'NO', '', '', '', ''
     UNION ALL SELECT 5, 'deliveryRiderId', 'int', 'NO', '', '', '', ''
   ) e ON c.ORDINAL_POSITION = e.ORDINAL_POSITION
      AND c.COLUMN_NAME = e.COLUMN_NAME
      AND LOWER(c.COLUMN_TYPE) = e.COLUMN_TYPE
      AND c.IS_NULLABLE = e.IS_NULLABLE
      AND c.COLUMN_KEY = e.COLUMN_KEY
      AND COALESCE(c.CHARACTER_SET_NAME, '') = e.CHARACTER_SET_NAME
      AND COALESCE(c.COLLATION_NAME, '') = e.COLLATION_NAME
      AND COALESCE(c.EXTRA, '') = e.EXTRA
   WHERE c.TABLE_SCHEMA = DATABASE() AND c.TABLE_NAME = 'Orders') AS matchedColCount,
  (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Orders') AS indexCols,
  (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Orders' AND INDEX_NAME = 'PRIMARY' AND NON_UNIQUE = 0 AND SEQ_IN_INDEX = 1 AND COLUMN_NAME = 'id') AS pkCount,
  (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Orders' AND INDEX_NAME <> 'PRIMARY' AND NON_UNIQUE = 0 AND SEQ_IN_INDEX = 1 AND COLUMN_NAME = 'orderNumber') AS uqCount,
  (SELECT COUNT(*) FROM Orders) AS totalRows,
  (SELECT COUNT(DISTINCT id) FROM Orders) AS distinctIds,
  (SELECT COUNT(DISTINCT orderNumber) FROM Orders) AS distinctOrderNumbersCi,
  (SELECT COUNT(DISTINCT CAST(orderNumber AS BINARY)) FROM Orders) AS distinctOrderNumbersExact,
  (SELECT COUNT(*) FROM Orders WHERE id IS NULL OR orderNumber IS NULL OR userId IS NULL OR deliveryDate IS NULL OR deliveryRiderId IS NULL) AS nullViolations,
  (SELECT SUM(CASE WHEN MOD(id, 2) = 1 THEN 1 ELSE 0 END) FROM Orders) AS oddRows,
  (SELECT SUM(CASE WHEN MOD(id, 2) = 0 THEN 1 ELSE 0 END) FROM Orders) AS evenRows
FROM information_schema.TABLES t
WHERE t.TABLE_SCHEMA = DATABASE() AND t.TABLE_NAME = 'Orders';
`;

const ROWS_SQL =
  "SELECT CONCAT_WS('|', id, orderNumber, userId, DATE_FORMAT(deliveryDate, '%Y-%m-%d'), deliveryRiderId) AS line FROM Orders ORDER BY id ASC;";

class CloudVerificationError extends Error {}

function fail(message) {
  throw new CloudVerificationError(message);
}

function assertRemoteAuthorization(config, allowRemote) {
  for (const node of CLOUD_NODES) {
    const db = config.databases[node.key];
    if (!isLoopbackHost(db.host) && !allowRemote) {
      fail(
        `Configured host '${db.host}' for '${node.key}' is non-loopback; pass --allow-remote after confirming read-only cloud audit approval.`
      );
    }
  }
}

const REQUIRED_DML_PRIVILEGES = Object.freeze(['SELECT', 'INSERT', 'UPDATE', 'DELETE']);

function checkScopedGrants(grantsText, dbConfig, nodeKey) {
  const lines = String(grantsText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    fail(`No SHOW GRANTS entries returned for '${dbConfig.user}' on ${nodeKey}.`);
  }

  const dbPrivileges = new Set();
  for (const line of lines) {
    if (/\bWITH GRANT OPTION\b/i.test(line)) {
      fail(`Unexpected GRANT OPTION privilege for '${dbConfig.user}' on ${nodeKey}: ${line}`);
    }
    const match = /^GRANT\s+(.+?)\s+ON\s+(\S+)\s+TO\s+/i.exec(line);
    if (!match) {
      fail(`Unrecognized GRANT statement for '${dbConfig.user}' on ${nodeKey}: ${line}`);
    }
    const privs = match[1]
      .split(',')
      .map((p) => p.trim().toUpperCase())
      .filter(Boolean);
    if (privs.length === 0) {
      fail(`Empty privilege list for '${dbConfig.user}' on ${nodeKey}: ${line}`);
    }

    const rawScope = match[2];
    if (rawScope === '*.*') {
      if (privs.length !== 1 || privs[0] !== 'USAGE') {
        fail(`Unexpected global privileges for '${dbConfig.user}' on ${nodeKey}: ${line}`);
      }
      continue;
    }

    const unescapedScope = rawScope.replace(/\\\\_/g, '_').replace(/\\_/g, '_').replace(/`/g, '');
    const expectedScope = `${dbConfig.database}.*`;
    if (unescapedScope !== expectedScope) {
      fail(
        `Unexpected database/table scope '${rawScope}' for '${dbConfig.user}' on ${nodeKey} (expected '${expectedScope}' only).`
      );
    }
    for (const priv of privs) {
      dbPrivileges.add(priv);
      if (priv === 'ALL PRIVILEGES' || priv === 'ALL') {
        for (const dml of REQUIRED_DML_PRIVILEGES) dbPrivileges.add(dml);
      }
    }
  }

  const missingDml = REQUIRED_DML_PRIVILEGES.filter((priv) => !dbPrivileges.has(priv));
  if (missingDml.length > 0) {
    fail(
      `Missing required DML privilege(s) [${missingDml.join(', ')}] on \`${dbConfig.database}\`.* for ${nodeKey}.`
    );
  }
  // Cloud peer accounts must never acquire DDL or any other extra privilege.
  // Local app/migration accounts have a separate, deliberately broader scope.
  if (dbConfig.user === 'roadrunner_peer') {
    const extras = [...dbPrivileges].filter((priv) => !REQUIRED_DML_PRIVILEGES.includes(priv));
    if (extras.length > 0) {
      fail(`Unexpected peer privilege(s) [${extras.join(', ')}] on ${nodeKey}; roadrunner_peer must be DML-only.`);
    }
  }
  return dbPrivileges;
}

async function verifyNodeMetadata(poolManager, node, dbConfig) {
  const [grantRows] = await poolManager.execute(node.key, 'SHOW GRANTS FOR CURRENT_USER()');
  const grantsText = grantRows.map((row) => Object.values(row)[0]).join('\n');
  const dbPrivileges = checkScopedGrants(grantsText, dbConfig, node.key);

  const [metaRows] = await poolManager.execute(node.key, METADATA_SQL);
  if (metaRows.length !== 1) fail(`Orders table not found on ${node.key} (${dbConfig.database}).`);
  const m = metaRows[0];

  if (m.engine !== 'InnoDB' || m.tableCollation !== 'utf8mb4_0900_ai_ci' || m.autoInc !== 'NULL') {
    fail(`Table engine/collation/auto_increment mismatch on ${node.key}: ${m.engine}/${m.tableCollation}/${m.autoInc}`);
  }
  if (Number(m.actualColCount) !== 5 || Number(m.matchedColCount) !== 5) {
    fail(`Canonical 5-column schema check failed on ${node.key}: actual=${m.actualColCount} matched=${m.matchedColCount}`);
  }
  if (Number(m.indexCols) !== 2 || Number(m.pkCount) !== 1 || Number(m.uqCount) !== 1) {
    fail(`Index check failed on ${node.key}: total=${m.indexCols} pk=${m.pkCount} uq=${m.uqCount}`);
  }
  const counts = [m.totalRows, m.distinctIds, m.distinctOrderNumbersCi, m.distinctOrderNumbersExact].map(Number);
  if (counts.some((v) => v !== node.expectedRows)) {
    fail(`Baseline count/uniqueness mismatch on ${node.key}: ${counts.join('/')} (expected ${node.expectedRows})`);
  }
  if (Number(m.nullViolations) !== 0) {
    fail(`NULL violation detected on ${node.key}: ${m.nullViolations}`);
  }
  const odd = Number(m.oddRows || 0);
  const even = Number(m.evenRows || 0);
  if (node.parity === 'ODD' && (odd !== 10000 || even !== 0)) {
    fail(`Odd parity violation on ${node.key}: odd=${odd} even=${even}`);
  }
  if (node.parity === 'EVEN' && (odd !== 0 || even !== 10000)) {
    fail(`Even parity violation on ${node.key}: odd=${odd} even=${even}`);
  }

  return {
    hasCreateGrant:
      dbPrivileges.has('CREATE') ||
      dbPrivileges.has('ALL PRIVILEGES') ||
      dbPrivileges.has('ALL'),
  };
}

async function inspectMigrations(poolManager, nodeKey) {
  const recoveryDetails = await inspectRecoveryTable(poolManager, nodeKey);
  const [tables] = await poolManager.execute(
    nodeKey,
    `SELECT TABLE_NAME
       FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('RecoveryLog', 'OrderIdAllocator')`
  );
  const found = new Set(tables.map((r) => r.TABLE_NAME));
  let allocatorNextId = null;
  let maxOrderId = null;
  if (nodeKey === 'central' && found.has('OrderIdAllocator')) {
    const [rows] = await poolManager.execute(
      'central',
      "SELECT nextId, (SELECT COALESCE(MAX(id), 0) FROM Orders) AS maxOrderId FROM OrderIdAllocator WHERE name = 'Orders'"
    );
    allocatorNextId = rows.length === 1 && rows[0].nextId != null ? Number(rows[0].nextId) : null;
    maxOrderId = rows.length === 1 && rows[0].maxOrderId != null ? Number(rows[0].maxOrderId) : null;
  }
  return {
    recoveryLog: recoveryDetails.exists,
    recoveryDetails,
    orderIdAllocator: found.has('OrderIdAllocator'),
    allocatorNextId,
    maxOrderId,
  };
}

function assertMigrationReady(nodeKey, migration) {
  if (!migration.recoveryLog) fail(`RecoveryLog missing on ${nodeKey}; run the authorized migration first.`);
  if (migration.recoveryDetails) {
    try {
      assertValidRecoverySchema(nodeKey, migration.recoveryDetails);
    } catch (err) {
      fail(err.message);
    }
  }
  if (nodeKey === 'central') {
    if (!migration.orderIdAllocator) fail('OrderIdAllocator missing on central; run the authorized migration first.');
    if (!Number.isSafeInteger(migration.allocatorNextId) || !Number.isSafeInteger(migration.maxOrderId) ||
        migration.allocatorNextId < 1 || migration.allocatorNextId <= migration.maxOrderId) {
      fail('Central OrderIdAllocator has a missing or invalid Orders high-water mark.');
    }
  }
}

async function verifyCloudNodes({ allowRemote = false, checkMigrations = false } = {}) {
  const config = loadConfig();
  assertRemoteAuthorization(config, allowRemote);

  const poolManager = createPoolManager(config);
  const rowsByService = {};
  try {
    for (const node of CLOUD_NODES) {
      const dbConfig = config.databases[node.key];
      const { hasCreateGrant } = await verifyNodeMetadata(poolManager, node, dbConfig);
      const [rows] = await poolManager.execute(node.key, ROWS_SQL);
      rowsByService[node.service] = rows.map((r) => r.line);
      let migrationSuffix = '';
      if (checkMigrations) {
        const mig = await inspectMigrations(poolManager, node.key);
        assertMigrationReady(node.key, mig);
        migrationSuffix = ` | RecoveryLog=${mig.recoveryLog ? 'PRESENT' : 'MISSING'}`;
        if (node.key === 'central') {
          migrationSuffix += `, OrderIdAllocator=${mig.orderIdAllocator ? `PRESENT(nextId=${mig.allocatorNextId})` : 'MISSING'}`;
        }
      }
      console.log(
        `[OK] ${node.key} (${dbConfig.database} @ ${dbConfig.host}, tls=${dbConfig.tlsMode}): ${rowsByService[node.service].length} rows, InnoDB utf8mb4_0900_ai_ci, canonical 5-col schema, scoped user '${dbConfig.user}' (CREATE=${hasCreateGrant ? 'yes' : 'no'})${migrationSuffix}`
      );
    }

    const total = verifyReconstruction(rowsByService);
    console.log('[OK] Cross-instance disjointness verified: 0 overlapping IDs');
    console.log(
      `[OK] Cross-instance byte-exact reconstruction verified: ${total.toLocaleString('en-US')}/${total.toLocaleString('en-US')} rows identical`
    );
    if (checkMigrations) console.log('REQUIRED_MIGRATIONS_PRESENT');
    console.log('ALL_THREE_NODES_VERIFIED');
    return total;
  } finally {
    await poolManager.close();
  }
}

if (require.main === module) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      'allow-remote': { type: 'boolean', default: false },
      'check-migrations': { type: 'boolean', default: false },
    },
  });
  verifyCloudNodes({
    allowRemote: values['allow-remote'],
    checkMigrations: values['check-migrations'],
  }).catch((err) => {
    console.error(err instanceof CloudVerificationError ? `VERIFICATION FAILED: ${err.message}` : err);
    process.exitCode = 1;
  });
}

module.exports = {
  CLOUD_NODES,
  assertRemoteAuthorization,
  checkScopedGrants,
  inspectMigrations,
  assertMigrationReady,
  verifyCloudNodes,
};
