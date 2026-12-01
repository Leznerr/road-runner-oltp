#!/usr/bin/env node
'use strict';

/**
 * Cross-platform (Linux, macOS, Windows) equivalent of scripts/verify-nodes.ps1.
 *
 *   npm run verify:nodes [-- --env-file <path>] [-- --project <name>]
 *
 * Verifies, through `docker compose exec` (no host MySQL client needed):
 *   1. the app user's privileges are scoped to each node's database;
 *   2. InnoDB, utf8mb4_0900_ai_ci, no AUTO_INCREMENT, the canonical 5 columns,
 *      exactly 2 indexes, row counts, uniqueness, no NULLs, and odd/even parity;
 *   3. the odd and even fragments are disjoint and reconstruct Node 1 byte for byte.
 * Prints ALL_THREE_NODES_VERIFIED on success; exits non-zero on the first failure.
 *
 * Note: it checks the seeded baseline (20,000 / 10,000 / 10,000 rows). Run it
 * before adding orders, or after `docker compose down -v` to reseed.
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs, parseEnv } = require('node:util');

const REPO_ROOT = path.resolve(__dirname, '..');
const NODES = Object.freeze([
  { service: 'node1-central', db: 'roadrunner_central', expectedRows: 20000, parity: 'ALL' },
  { service: 'node2-odd', db: 'roadrunner_shard_odd', expectedRows: 10000, parity: 'ODD' },
  { service: 'node3-even', db: 'roadrunner_shard_even', expectedRows: 10000, parity: 'EVEN' },
]);

const METADATA_SQL = `
SELECT
  t.ENGINE,
  t.TABLE_COLLATION,
  COALESCE(CAST(t.AUTO_INCREMENT AS CHAR), 'NULL'),
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Orders'),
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
   WHERE c.TABLE_SCHEMA = DATABASE() AND c.TABLE_NAME = 'Orders'),
  (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Orders'),
  (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Orders' AND INDEX_NAME = 'PRIMARY' AND NON_UNIQUE = 0 AND SEQ_IN_INDEX = 1 AND COLUMN_NAME = 'id'),
  (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Orders' AND INDEX_NAME <> 'PRIMARY' AND NON_UNIQUE = 0 AND SEQ_IN_INDEX = 1 AND COLUMN_NAME = 'orderNumber'),
  (SELECT COUNT(*) FROM Orders),
  (SELECT COUNT(DISTINCT id) FROM Orders),
  (SELECT COUNT(DISTINCT orderNumber) FROM Orders),
  (SELECT COUNT(DISTINCT CAST(orderNumber AS BINARY)) FROM Orders),
  (SELECT COUNT(*) FROM Orders WHERE id IS NULL OR orderNumber IS NULL OR userId IS NULL OR deliveryDate IS NULL OR deliveryRiderId IS NULL),
  (SELECT SUM(CASE WHEN MOD(id, 2) = 1 THEN 1 ELSE 0 END) FROM Orders),
  (SELECT SUM(CASE WHEN MOD(id, 2) = 0 THEN 1 ELSE 0 END) FROM Orders)
FROM information_schema.TABLES t
WHERE t.TABLE_SCHEMA = DATABASE() AND t.TABLE_NAME = 'Orders';
`;

const ROWS_SQL =
  "SELECT CONCAT_WS('|', id, orderNumber, userId, DATE_FORMAT(deliveryDate, '%Y-%m-%d'), deliveryRiderId) FROM Orders ORDER BY id ASC;";

class VerificationError extends Error {}

function fail(message) {
  throw new VerificationError(message);
}

function readComposeEnv(envFile) {
  if (!fs.existsSync(envFile)) {
    fail(`Environment file not found at '${envFile}'. Run "npm run setup:env" (or copy .env.example to .env) first.`);
  }
  const env = parseEnv(fs.readFileSync(envFile, 'utf8'));
  const appUser = env.MYSQL_APP_USER || 'roadrunner_app';
  const appPassword = env.MYSQL_APP_PASSWORD;
  if (!appPassword) fail(`MYSQL_APP_PASSWORD is missing or empty in ${envFile}.`);
  if (appPassword === 'replace_with_local_app_password') {
    fail(`MYSQL_APP_PASSWORD in ${envFile} still uses the placeholder value.`);
  }
  return { appUser, appPassword };
}

function createComposeRunner(envFile, projectName) {
  const baseArgs = ['compose', '--env-file', envFile, '-f', path.join(REPO_ROOT, 'compose.yaml')];
  if (projectName) baseArgs.push('-p', projectName);

  function compose(args, input) {
    const result = spawnSync('docker', [...baseArgs, ...args], {
      input,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.error) {
      fail(`Could not run docker (${result.error.code || result.error.message}). Is Docker installed and running?`);
    }
    return result;
  }

  return { compose };
}

/** Runs SQL inside a node's container and returns raw tab-separated rows. */
function queryRows(runner, node, cnfPath, sql) {
  const result = runner.compose(
    ['exec', '-T', node.service, 'mysql', `--defaults-extra-file=${cnfPath}`, '-N', '-B', node.db],
    sql
  );
  if (result.status !== 0) {
    fail(`Query failed on service '${node.service}' (${node.db}): ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout.split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => line !== '');
}

function verifyGrants(runner, node, cnfPath, appUser) {
  const grants = queryRows(runner, node, cnfPath, 'SHOW GRANTS FOR CURRENT_USER();').join('\n');
  if (/ON \*\.\*/.test(grants) && !/GRANT USAGE ON \*\.\*/.test(grants)) {
    fail(`Unexpected global privileges for '${appUser}' on ${node.service}: ${grants}`);
  }
  const normalized = grants.replace(/\\\\_/g, '_').replace(/\\_/g, '_');
  if (!normalized.includes(`\`${node.db}\`.*`)) {
    fail(`Missing expected database privilege for '${appUser}' on ${node.db}. Actual grants: ${grants}`);
  }
}

function verifyMetadata(runner, node, cnfPath) {
  const line = queryRows(runner, node, cnfPath, METADATA_SQL).at(-1) || '';
  const p = line.split('\t');
  if (p.length !== 15) fail(`Unexpected metadata columns on ${node.service}: ${line}`);
  if (p[0] !== 'InnoDB' || p[1] !== 'utf8mb4_0900_ai_ci' || p[2] !== 'NULL') {
    fail(`Table engine/collation/auto_increment mismatch on ${node.service}: ${p.slice(0, 3).join(',')}`);
  }
  if (p[3] !== '5' || p[4] !== '5') {
    fail(`Canonical 5-column schema check failed on ${node.service}: actual=${p[3]} matched=${p[4]}`);
  }
  if (p[5] !== '2' || p[6] !== '1' || p[7] !== '1') {
    fail(`Index check failed on ${node.service}: total=${p[5]} pk=${p[6]} uq=${p[7]}`);
  }
  const [count, ids, ci, exact] = p.slice(8, 12).map(Number);
  if ([count, ids, ci, exact].some((v) => v !== node.expectedRows)) {
    fail(`Row count or uniqueness mismatch on ${node.service}: count=${count} ids=${ids} ci=${ci} exact=${exact}`);
  }
  if (Number(p[12]) !== 0) fail(`NULL violation detected on ${node.service}: ${p[12]}`);
  const odd = Number(p[13]);
  const even = Number(p[14]);
  if (node.parity === 'ODD' && (odd !== 10000 || even !== 0)) {
    fail(`Odd-ID parity violation on ${node.service}: odd=${odd} even=${even}`);
  }
  if (node.parity === 'EVEN' && (odd !== 0 || even !== 10000)) {
    fail(`Even-ID parity violation on ${node.service}: odd=${odd} even=${even}`);
  }
}

function idOf(line) {
  return Number(line.slice(0, line.indexOf('|')));
}

function verifyReconstruction(rowsByService) {
  const central = rowsByService['node1-central'];
  const odd = rowsByService['node2-odd'];
  const even = rowsByService['node3-even'];

  const oddIds = new Set();
  for (const line of odd) {
    const id = idOf(line);
    if (oddIds.has(id)) fail(`Duplicate ID ${id} in node2-odd`);
    oddIds.add(id);
  }
  const overlap = even.filter((line) => oddIds.has(idOf(line))).length;
  if (overlap !== 0) fail(`Disjointness failure: ${overlap} overlapping IDs between node2-odd and node3-even.`);

  const combined = [...odd, ...even].sort((a, b) => idOf(a) - idOf(b));
  if (combined.length !== central.length) {
    fail(`Reconstruction count mismatch: combined=${combined.length} vs central=${central.length}`);
  }
  let mismatches = 0;
  for (let i = 0; i < central.length; i += 1) {
    if (central[i] !== combined[i]) mismatches += 1;
  }
  if (mismatches !== 0) fail(`Byte-exact cross-instance reconstruction failed with ${mismatches} mismatched row(s).`);
  return central.length;
}

function verifyAllNodes({ envFile, projectName }) {
  const { appUser, appPassword } = readComposeEnv(envFile);
  const runner = createComposeRunner(envFile, projectName);
  const cnfPath = `/tmp/.roadrunner_verify_${process.pid}.cnf`;
  const cnfContent = `[client]\nuser=${appUser}\npassword=${appPassword}\n`;
  const rowsByService = {};

  try {
    for (const node of NODES) {
      const init = runner.compose(['exec', '-T', node.service, 'sh', '-c', `umask 077 && cat > ${cnfPath}`], cnfContent);
      if (init.status !== 0) {
        fail(`Failed to create temporary client config on ${node.service}: ${(init.stderr || init.stdout).trim()}`);
      }
      verifyGrants(runner, node, cnfPath, appUser);
      verifyMetadata(runner, node, cnfPath);
      rowsByService[node.service] = queryRows(runner, node, cnfPath, ROWS_SQL);
      console.log(
        `[OK] ${node.service} (${node.db}): ${rowsByService[node.service].length} rows, InnoDB utf8mb4_0900_ai_ci, canonical 5-col schema, scoped user '${appUser}'`
      );
    }

    const total = verifyReconstruction(rowsByService);
    console.log('[OK] Cross-instance disjointness verified: 0 overlapping IDs');
    console.log(`[OK] Cross-instance byte-exact reconstruction verified: ${total.toLocaleString('en-US')}/${total.toLocaleString('en-US')} rows identical`);
    console.log('ALL_THREE_NODES_VERIFIED');
  } finally {
    for (const node of NODES) {
      runner.compose(['exec', '-T', node.service, 'rm', '-f', cnfPath]);
    }
  }
}

if (require.main === module) {
  const { values } = parseArgs({
    options: {
      'env-file': { type: 'string', default: path.join(REPO_ROOT, '.env') },
      project: { type: 'string', default: '' },
    },
  });
  try {
    verifyAllNodes({ envFile: path.resolve(values['env-file']), projectName: values.project });
  } catch (err) {
    console.error(err instanceof VerificationError ? `VERIFICATION FAILED: ${err.message}` : err);
    process.exitCode = 1;
  }
}

module.exports = { verifyAllNodes, verifyReconstruction };
