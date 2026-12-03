#!/usr/bin/env node
'use strict';

/**
 * Applies or checks sql/04_recovery_log.sql across the Road Runner nodes.
 *
 *   npm run migrate:recovery                               # local Docker Compose (all 3 nodes)
 *   npm run migrate:recovery -- --node central --allow-remote
 *   npm run migrate:recovery -- --check-only               # read-only schema verification
 *
 * Idempotent: creates RecoveryLog if missing without modifying Orders.
 * On CCS Cloud where `roadrunner_peer` lacks CREATE privilege on peer nodes, run
 * `--node <localNodeId>` with `--allow-remote` on each VM (using local `roadrunner_app`)
 * or `--check-only` once deployed.
 */

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const {
  constants: { VALID_NODE_IDS },
  isLoopbackHost,
  loadConfig,
} = require('../src/config');
const { createPoolManager } = require('../src/db');
const { readMigrationStatements } = require('./migrate-central');

const MIGRATION_FILE = path.resolve(__dirname, '..', 'sql', '04_recovery_log.sql');
const EXPECTED_COLUMNS = Object.freeze([
  'seq',
  'op',
  'order_id',
  'before_json',
  'after_json',
  'source_node',
  'target_node',
  'reason',
  'status',
  'attempts',
  'last_error',
  'created_at',
  'applied_at',
]);
const EXPECTED_INDEXES = Object.freeze(['PRIMARY', 'ix_recovery_pending', 'ix_recovery_order']);

function resolveTargetNodes(nodeOption) {
  if (!nodeOption || nodeOption === 'all') {
    return [...VALID_NODE_IDS];
  }
  if (!VALID_NODE_IDS.includes(nodeOption)) {
    throw new Error(`Invalid --node '${nodeOption}'. Expected one of: ${VALID_NODE_IDS.join(', ')}, all.`);
  }
  return [nodeOption];
}

async function inspectRecoveryTable(poolManager, nodeKey) {
  const [tables] = await poolManager.execute(
    nodeKey,
    `SELECT ENGINE, TABLE_COLLATION
       FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'RecoveryLog'`
  );
  if (tables.length === 0) {
    return { exists: false };
  }

  const [cols] = await poolManager.execute(
    nodeKey,
    `SELECT COLUMN_NAME
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'RecoveryLog'
      ORDER BY ORDINAL_POSITION ASC`
  );
  const actualCols = cols.map((row) => row.COLUMN_NAME);

  const [indexes] = await poolManager.execute(
    nodeKey,
    `SELECT DISTINCT INDEX_NAME
       FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'RecoveryLog'`
  );
  const actualIndexes = new Set(indexes.map((row) => row.INDEX_NAME));
  const missingCols = EXPECTED_COLUMNS.filter((col) => !actualCols.includes(col));
  const missingIndexes = EXPECTED_INDEXES.filter((idx) => !actualIndexes.has(idx));

  const [counts] = await poolManager.execute(
    nodeKey,
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending
       FROM RecoveryLog`
  );

  return {
    exists: true,
    engine: tables[0].ENGINE,
    collation: tables[0].TABLE_COLLATION,
    columnCount: actualCols.length,
    missingCols,
    missingIndexes,
    totalRows: Number(counts[0].total || 0),
    pendingRows: Number(counts[0].pending || 0),
  };
}

function assertValidRecoverySchema(nodeKey, details) {
  if (!details.exists) {
    throw new Error(`RecoveryLog is missing on ${nodeKey}.`);
  }
  if (details.engine !== 'InnoDB' || details.collation !== 'utf8mb4_0900_ai_ci') {
    throw new Error(
      `RecoveryLog on ${nodeKey} has unexpected engine/collation (${details.engine}/${details.collation}).`
    );
  }
  if (details.missingCols.length > 0 || details.columnCount !== EXPECTED_COLUMNS.length) {
    throw new Error(
      `RecoveryLog on ${nodeKey} schema mismatch (count=${details.columnCount}, missing=[${details.missingCols.join(', ')}]).`
    );
  }
  if (details.missingIndexes.length > 0) {
    throw new Error(
      `RecoveryLog on ${nodeKey} is missing index(es): ${details.missingIndexes.join(', ')}.`
    );
  }
}

async function migrateRecovery({ node = 'all', allowRemote = false, checkOnly = false }) {
  const targets = resolveTargetNodes(node);
  const config = loadConfig();

  for (const nodeKey of targets) {
    const db = config.databases[nodeKey];
    if (!isLoopbackHost(db.host) && !allowRemote) {
      throw new Error(
        `Target '${nodeKey}' (${db.host}) is not on loopback; pass --allow-remote for remote/cloud databases.`
      );
    }
  }

  const statements = checkOnly ? [] : readMigrationStatements(MIGRATION_FILE);
  if (!checkOnly && statements.length === 0) {
    throw new Error(`No SQL statements found in ${MIGRATION_FILE}.`);
  }

  const poolManager = createPoolManager(config);
  try {
    for (const nodeKey of targets) {
      const db = config.databases[nodeKey];
      const before = await inspectRecoveryTable(poolManager, nodeKey);
      if (!checkOnly) {
        for (const statement of statements) {
          await poolManager.query(nodeKey, statement);
        }
      }
      const after = checkOnly ? before : await inspectRecoveryTable(poolManager, nodeKey);
      assertValidRecoverySchema(nodeKey, after);
      console.log(
        `[OK] ${nodeKey} (${db.database}): RecoveryLog ${before.exists ? 'existed' : 'created'}, ${after.columnCount} cols, ${after.engine} ${after.collation}, rows=${after.totalRows} (pending=${after.pendingRows})`
      );
    }
    console.log(checkOnly ? 'CHECK_RECOVERY_OK' : 'MIGRATE_RECOVERY_OK');
  } finally {
    await poolManager.close();
  }
}

if (require.main === module) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      node: { type: 'string', default: 'all' },
      'allow-remote': { type: 'boolean', default: false },
      'check-only': { type: 'boolean', default: false },
    },
  });
  migrateRecovery({
    node: values.node,
    allowRemote: values['allow-remote'],
    checkOnly: values['check-only'],
  }).catch((err) => {
    console.error(`MIGRATE_RECOVERY_FAILED: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  EXPECTED_COLUMNS,
  EXPECTED_INDEXES,
  resolveTargetNodes,
  inspectRecoveryTable,
  assertValidRecoverySchema,
  migrateRecovery,
};
