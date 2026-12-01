#!/usr/bin/env node
'use strict';

/**
 * Cross-platform first-run setup: creates `.env` (Docker Compose) and `.env.app`
 * (Node.js app) from their templates with a freshly generated, matching local
 * MySQL app password and root password.
 *
 *   npm run setup:env            # create the files if they do not exist yet
 *   npm run setup:env -- --force # overwrite existing files (new passwords)
 *
 * Existing files are never overwritten without --force, because a database volume
 * initialized with the old password would no longer accept the new one. After
 * --force, run `docker compose down -v` so the nodes re-initialize.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');

const REPO_ROOT = path.resolve(__dirname, '..');
const COMPOSE_TEMPLATE = path.join(REPO_ROOT, '.env.example');
const APP_TEMPLATE = path.join(REPO_ROOT, '.env.app.example');
const COMPOSE_ENV = path.join(REPO_ROOT, '.env');
const APP_ENV = path.join(REPO_ROOT, '.env.app');

function generatePassword() {
  return crypto.randomBytes(16).toString('hex');
}

function setValue(text, key, value) {
  const pattern = new RegExp(`^${key}=.*$`, 'm');
  if (!pattern.test(text)) {
    throw new Error(`Template is missing ${key}`);
  }
  return text.replace(pattern, `${key}=${value}`);
}

function writePrivateFile(filePath, content) {
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Windows ignores POSIX modes; the file stays private to the user profile.
  }
}

function setupEnvironmentFiles({ force }) {
  const existing = [COMPOSE_ENV, APP_ENV].filter((f) => fs.existsSync(f));
  if (existing.length && !force) {
    console.log(`Keeping existing ${existing.map((f) => path.basename(f)).join(' and ')} (use --force to regenerate).`);
    if (existing.length === 2) return;
    throw new Error(
      `Only ${path.basename(existing[0])} exists. Remove it or rerun with --force so both files share one password.`
    );
  }

  const appPassword = generatePassword();
  const rootPassword = generatePassword();

  let composeEnv = fs.readFileSync(COMPOSE_TEMPLATE, 'utf8');
  composeEnv = setValue(composeEnv, 'MYSQL_APP_PASSWORD', appPassword);
  composeEnv = setValue(composeEnv, 'MYSQL_ROOT_PASSWORD', rootPassword);

  let appEnv = fs.readFileSync(APP_TEMPLATE, 'utf8');
  for (const key of ['DB_CENTRAL_PASSWORD', 'DB_ODD_PASSWORD', 'DB_EVEN_PASSWORD']) {
    appEnv = setValue(appEnv, key, appPassword);
  }

  writePrivateFile(COMPOSE_ENV, composeEnv);
  writePrivateFile(APP_ENV, appEnv);
  console.log('Created .env and .env.app with a new matching local database password (not printed).');
  if (force) {
    console.log('If the Docker volumes were created with the old password, run: docker compose down -v');
  }
}

if (require.main === module) {
  const { values } = parseArgs({ options: { force: { type: 'boolean', default: false } } });
  try {
    setupEnvironmentFiles({ force: values.force });
  } catch (err) {
    console.error(`setup:env failed: ${err.message}`);
    process.exitCode = 1;
  }
}

module.exports = { setupEnvironmentFiles };
