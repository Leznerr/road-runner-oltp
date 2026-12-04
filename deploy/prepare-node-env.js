#!/usr/bin/env node
'use strict';

/**
 * Generates /etc/roadrunner/roadrunner.env directly on a CCS Cloud VM by reading
 * local .roadrunner_*.cnf files without echoing credentials.
 */

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');

const NODE_MAP = Object.freeze({
  central: { serverNum: 0, port: 3001, dbName: 'roadrunner_central', prefix: 'DB_CENTRAL' },
  odd: { serverNum: 1, port: 3002, dbName: 'roadrunner_shard_odd', prefix: 'DB_ODD' },
  even: { serverNum: 2, port: 3003, dbName: 'roadrunner_shard_even', prefix: 'DB_EVEN' },
});
const ALLOWED_NODE_ENVS = new Set(['development', 'production', 'test']);

function parseClientCnf(text, fileLabel = 'client.cnf') {
  const result = {};
  let inClient = false;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const section = /^\[([^\]]+)\]$/.exec(trimmed);
    if (section) {
      inClient = section[1].trim().toLowerCase() === 'client';
      continue;
    }
    if (!inClient) continue;
    const eq = rawLine.indexOf('=');
    if (eq === -1) continue;
    const key = rawLine.slice(0, eq).trim().toLowerCase();
    // Preserve interior/trailing characters verbatim after the first '=' and strip single-line CR.
    let val = rawLine.slice(eq + 1).replace(/\r$/, '');
    if (val.startsWith(' ') && !val.startsWith('  ')) val = val.slice(1);
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  if (Object.keys(result).length === 0) {
    throw new Error(`Missing [client] section in ${fileLabel}`);
  }
  return result;
}

function serializeEnvValue(val, fieldName) {
  const str = String(val);
  if (/[\n\r\0]/.test(str)) {
    throw new Error(`${fieldName} contains unsupported control/newline characters`);
  }
  // Single-quoted values preserve #, $, \, ", =, and spaces verbatim in both systemd EnvironmentFile and Node loadEnvFile.
  if (!str.includes("'")) {
    return `'${str}'`;
  }
  if (!/["\\$`]/.test(str)) {
    return `"${str}"`;
  }
  throw new Error(
    `${fieldName} mixes single quotes with characters parsed differently by systemd EnvironmentFile and Node loadEnvFile`
  );
}

function generateNodeEnvFile({
  nodeId = '',
  nodeEnv = 'production',
  appHost = '127.0.0.1',
  cnfDir = '/root',
  caPath = '/etc/mysql/tls/ca.pem',
  outFile = '/etc/roadrunner/roadrunner.env',
} = {}) {
  const appCnfPath = path.join(cnfDir, '.roadrunner_app.cnf');
  if (!fs.existsSync(appCnfPath)) {
    throw new Error(`Missing ${appCnfPath} on this VM.`);
  }
  const appCnf = parseClientCnf(fs.readFileSync(appCnfPath, 'utf8'), '.roadrunner_app.cnf');
  const detectedDb = (appCnf.database || '').trim();
  let resolvedNode = String(nodeId || '').trim();
  if (!resolvedNode) {
    for (const [candidate, meta] of Object.entries(NODE_MAP)) {
      if (meta.dbName === detectedDb) {
        resolvedNode = candidate;
        break;
      }
    }
  }
  if (!Object.hasOwn(NODE_MAP, resolvedNode)) {
    throw new Error(`Could not map database '${detectedDb}' to central|odd|even; pass --node.`);
  }
  const resolvedEnv = String(nodeEnv || '').trim();
  if (!ALLOWED_NODE_ENVS.has(resolvedEnv)) {
    throw new Error(`Unsupported NODE_ENV '${resolvedEnv}'.`);
  }
  const resolvedCa = String(caPath || '').trim();
  if (!fs.existsSync(resolvedCa) || !fs.statSync(resolvedCa).isFile()) {
    throw new Error(`Missing TLS CA file at ${resolvedCa}`);
  }

  const lines = [
    '# Generated on-VM from .roadrunner_*.cnf — do not commit.',
    `NODE_ENV=${resolvedEnv}`,
    `NODE_ID=${resolvedNode}`,
    `APP_HOST=${String(appHost).trim()}`,
    `APP_PORT=${NODE_MAP[resolvedNode].port}`,
    'DB_POOL_LIMIT=10',
    'DB_QUEUE_LIMIT=50',
    'DB_CONNECT_TIMEOUT_MS=3000',
    'DB_QUERY_TIMEOUT_MS=10000',
    'DB_ACQUIRE_TIMEOUT_MS=5000',
    'TX_ISOLATION_LEVEL=READ COMMITTED',
    'LOCK_TIMEOUT_S=5',
  ];

  for (const [targetKey, meta] of Object.entries(NODE_MAP)) {
    const prefix = meta.prefix;
    let user;
    let password;
    let host;
    let port;
    let tlsMode;
    let sslCa;
    if (targetKey === resolvedNode) {
      user = (appCnf.user || '').trim();
      password = appCnf.password;
      host = '127.0.0.1';
      port = '3306';
      tlsMode = 'disabled';
      sslCa = '';
    } else {
      const peerPath = path.join(cnfDir, `.roadrunner_peer_to_server${meta.serverNum}.cnf`);
      const peerCnf = parseClientCnf(
        fs.readFileSync(peerPath, 'utf8'),
        `.roadrunner_peer_to_server${meta.serverNum}.cnf`
      );
      user = (peerCnf.user || '').trim();
      password = peerCnf.password;
      // src/config/env.js mandates SAN-compatible DNS hostnames under verify_identity.
      host = `stadvdb-s01-02-server${meta.serverNum}`;
      port = String(peerCnf.port || '3306').trim();
      tlsMode = 'verify_identity';
      sslCa = resolvedCa;
    }

    if (!password) {
      throw new Error(`Empty password for ${targetKey}`);
    }

    lines.push(
      `${prefix}_HOST=${host}`,
      `${prefix}_PORT=${port}`,
      `${prefix}_NAME=${meta.dbName}`,
      `${prefix}_USER=${serializeEnvValue(user, `${prefix}_USER`)}`,
      `${prefix}_PASSWORD=${serializeEnvValue(password, `${prefix}_PASSWORD`)}`,
      `${prefix}_TLS_MODE=${tlsMode}`,
      `${prefix}_SSL_CA=${sslCa}`
    );
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o640 });
  fs.chmodSync(outFile, 0o640);
  return { outFile, nodeId: resolvedNode };
}

if (require.main === module) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      node: { type: 'string', default: '' },
      'node-env': { type: 'string', default: 'production' },
      'app-host': { type: 'string', default: '127.0.0.1' },
      'cnf-dir': { type: 'string', default: '/root' },
      'ca-path': { type: 'string', default: '/etc/mysql/tls/ca.pem' },
      out: { type: 'string', default: '/etc/roadrunner/roadrunner.env' },
    },
  });
  try {
    const result = generateNodeEnvFile({
      nodeId: values.node,
      nodeEnv: values['node-env'],
      appHost: values['app-host'],
      cnfDir: values['cnf-dir'],
      caPath: values['ca-path'],
      outFile: values.out,
    });
    console.log(`Wrote ${path.basename(result.outFile)} cleanly (permissions 0640, secrets redacted).`);
  } catch (err) {
    console.error(`ENV_PREP_FAILED: ${err.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  NODE_MAP,
  parseClientCnf,
  serializeEnvValue,
  generateNodeEnvFile,
};
