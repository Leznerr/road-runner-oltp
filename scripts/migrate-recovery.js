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
const EXPECTED_COLUMN_SPECS = Object.freeze([
  { position: 1, name: 'seq', type: 'bigint unsigned', nullable: 'NO', extra: 'auto_increment' },
  { position: 2, name: 'op', type: "enum('insert','update','delete')", nullable: 'NO' },
  { position: 3, name: 'order_id', type: 'int', nullable: 'NO' },
  { position: 4, name: 'before_json', type: 'json', nullable: 'YES' },
  { position: 5, name: 'after_json', type: 'json', nullable: 'YES' },
  { position: 6, name: 'source_node', type: "enum('central','odd','even')", nullable: 'NO' },
  { position: 7, name: 'target_node', type: "enum('central','odd','even')", nullable: 'NO' },
  { position: 8, name: 'reason', type: 'varchar(64)', nullable: 'NO' },
  {
    position: 9,
    name: 'status',
    type: "enum('pending','applied','skipped_stale')",
    nullable: 'NO',
    defaultPattern: /^'?pending'?$/i,
  },
  { position: 10, name: 'attempts', type: 'int unsigned', nullable: 'NO', defaultPattern: /^0$/ },
  { position: 11, name: 'last_error', type: 'varchar(255)', nullable: 'YES' },
  {
    position: 12,
    name: 'created_at',
    type: 'datetime(3)',
    nullable: 'NO',
    defaultPattern: /^current_timestamp\(3\)$/i,
  },
  { position: 13, name: 'applied_at', type: 'datetime(3)', nullable: 'YES' },
]);
const EXPECTED_COLUMNS = Object.freeze(EXPECTED_COLUMN_SPECS.map((c) => c.name));
const EXPECTED_INDEX_SPECS = Object.freeze({
  PRIMARY: { nonUnique: 0, columns: ['seq'] },
  ix_recovery_pending: { nonUnique: 1, columns: ['target_node', 'status', 'seq'] },
  ix_recovery_order: { nonUnique: 1, columns: ['order_id', 'seq'] },
});
const EXPECTED_INDEXES = Object.freeze(Object.keys(EXPECTED_INDEX_SPECS));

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
    `SELECT ORDINAL_POSITION, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'RecoveryLog'
      ORDER BY ORDINAL_POSITION ASC`
  );

  const [indexRows] = await poolManager.execute(
    nodeKey,
    `SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME
       FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'RecoveryLog'
      ORDER BY INDEX_NAME ASC, SEQ_IN_INDEX ASC`
  );
  const actualIndexMap = {};
  for (const row of indexRows) {
    if (!actualIndexMap[row.INDEX_NAME]) {
      actualIndexMap[row.INDEX_NAME] = { nonUnique: Number(row.NON_UNIQUE), columns: [] };
    }
    actualIndexMap[row.INDEX_NAME].columns.push(row.COLUMN_NAME);
  }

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
    columnCount: cols.length,
    columns: cols.map((row) => ({
      position: Number(row.ORDINAL_POSITION),
      name: row.COLUMN_NAME,
      type: String(row.COLUMN_TYPE || '').toLowerCase().replace(/\s+/g, ' ').trim(),
      nullable: row.IS_NULLABLE,
      defaultValue: row.COLUMN_DEFAULT === null || row.COLUMN_DEFAULT === undefined ? null : String(row.COLUMN_DEFAULT),
      extra: String(row.EXTRA || '').toLowerCase(),
    })),
    indexes: actualIndexMap,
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
  const columns = Array.isArray(details.columns) ? details.columns : [];
  if (details.columnCount !== EXPECTED_COLUMN_SPECS.length || columns.length !== EXPECTED_COLUMN_SPECS.length) {
    throw new Error(
      `RecoveryLog on ${nodeKey} column count mismatch (expected=${EXPECTED_COLUMN_SPECS.length}, actual=${details.columnCount}).`
    );
  }
  for (let i = 0; i < EXPECTED_COLUMN_SPECS.length; i += 1) {
    const exp = EXPECTED_COLUMN_SPECS[i];
    const act = columns[i];
    if (!act || act.position !== exp.position || act.name !== exp.name) {
      throw new Error(
        `RecoveryLog on ${nodeKey} column #${exp.position} mismatch (expected '${exp.name}', got '${act ? act.name : 'missing'}').`
      );
    }
    if (act.type !== exp.type || act.nullable !== exp.nullable) {
      throw new Error(
        `RecoveryLog on ${nodeKey} column '${exp.name}' definition mismatch (${act.type}, nullable=${act.nullable}; expected ${exp.type}, nullable=${exp.nullable}).`
      );
    }
    if (exp.extra && !act.extra.includes(exp.extra)) {
      throw new Error(
        `RecoveryLog on ${nodeKey} column '${exp.name}' missing expected extra attribute '${exp.extra}' (got '${act.extra}').`
      );
    }
    if (exp.defaultPattern && !exp.defaultPattern.test(String(act.defaultValue ?? ''))) {
      throw new Error(
        `RecoveryLog on ${nodeKey} column '${exp.name}' has unexpected default '${act.defaultValue}'.`
      );
    }
  }

  const indexes = details.indexes || {};
  const actualIndexNames = Object.keys(indexes).sort();
  const expectedIndexNames = [...EXPECTED_INDEXES].sort();
  if (actualIndexNames.join(',') !== expectedIndexNames.join(',')) {
    throw new Error(
      `RecoveryLog on ${nodeKey} index set mismatch (expected [${expectedIndexNames.join(', ')}], got [${actualIndexNames.join(', ')}]).`
    );
  }
  for (const [idxName, exp] of Object.entries(EXPECTED_INDEX_SPECS)) {
    const act = indexes[idxName];
    if (!act || act.nonUnique !== exp.nonUnique || act.columns.join(',') !== exp.columns.join(',')) {
      throw new Error(
        `RecoveryLog on ${nodeKey} index '${idxName}' mismatch (expected nonUnique=${exp.nonUnique} (${exp.columns.join(', ')}), got ${act ? `nonUnique=${act.nonUnique} (${act.columns.join(', ')})` : 'missing'}).`
      );
    }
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
  EXPECTED_COLUMN_SPECS,
  EXPECTED_INDEX_SPECS,
  EXPECTED_COLUMNS,
  EXPECTED_INDEXES,
  resolveTargetNodes,
  inspectRecoveryTable,
  assertValidRecoverySchema,
  migrateRecovery,
};
