#!/usr/bin/env node
'use strict';

/**
 * Applies sql/05_order_id_allocator.sql to Node 1 (central) only.
 *
 *   npm run migrate:central                    # local Docker Compose Node 1
 *   npm run migrate:central -- --allow-remote  # cloud Node 1 (APP_ENV_FILE -> cloud env)
 *
 * Idempotent: creates the OrderIdAllocator table if missing and raises its
 * high-water mark to at least MAX(Orders.id) + 1. It never lowers the mark.
 * Prints the mark before and after, and MIGRATE_CENTRAL_OK on success.
 */

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { isLoopbackHost, loadConfig } = require('../src/config');
const { createPoolManager } = require('../src/db');
const { ID_ALLOCATOR_TABLE, ID_ALLOCATOR_NAME } = require('../src/transactions');

const MIGRATION_FILE = path.resolve(__dirname, '..', 'sql', '05_order_id_allocator.sql');
const CENTRAL = 'central';

/** Splits the migration into single statements (the pools disable multi-statements). */
function readMigrationStatements(file) {
  const withoutComments = fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');
  return withoutComments
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

async function readHighWaterMark(poolManager) {
  try {
    const [rows] = await poolManager.execute(
      CENTRAL,
      `SELECT nextId FROM ${ID_ALLOCATOR_TABLE} WHERE name = ?`,
      [ID_ALLOCATOR_NAME]
    );
    return rows.length > 0 ? Number(rows[0].nextId) : null;
  } catch (err) {
    if (err && (err.code === 'ER_NO_SUCH_TABLE' || /doesn't exist/.test(String(err.message)))) {
      return null;
    }
    throw err;
  }
}

async function migrateCentral({ allowRemote }) {
  const config = loadConfig();
  const db = config.databases[CENTRAL];
  if (!isLoopbackHost(db.host) && !allowRemote) {
    throw new Error('Node 1 is not on loopback; pass --allow-remote to migrate a remote (cloud) Node 1.');
  }

  const poolManager = createPoolManager(config);
  try {
    const before = await readHighWaterMark(poolManager);
    for (const statement of readMigrationStatements(MIGRATION_FILE)) {
      await poolManager.query(CENTRAL, statement);
    }
    const after = await readHighWaterMark(poolManager);
    const [maxRows] = await poolManager.execute(CENTRAL, 'SELECT COALESCE(MAX(id), 0) AS maxId FROM Orders');
    const maxId = Number(maxRows[0].maxId);

    console.log(`Node 1 database: ${db.database}`);
    console.log(`OrderIdAllocator.nextId before: ${before === null ? '(missing)' : before}`);
    console.log(`OrderIdAllocator.nextId after:  ${after}`);
    console.log(`MAX(Orders.id):                 ${maxId}`);
    if (after === null || after <= maxId) {
      throw new Error('Allocator high-water mark must be greater than MAX(Orders.id) after migration.');
    }
    if (before !== null && after < before) {
      throw new Error('Allocator high-water mark moved backwards.');
    }
    console.log('MIGRATE_CENTRAL_OK');
  } finally {
    await poolManager.close();
  }
}

if (require.main === module) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: { 'allow-remote': { type: 'boolean', default: false } },
  });
  migrateCentral({ allowRemote: values['allow-remote'] }).catch((err) => {
    console.error(`MIGRATE_CENTRAL_FAILED: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { readMigrationStatements, migrateCentral };
