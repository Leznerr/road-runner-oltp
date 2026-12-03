import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { loadConfig } = require('../../src/config');
const { createPoolManager } = require('../../src/db');
const { startServer } = require('../../src/server');

async function main() {
  const repoRoot = path.resolve(import.meta.dirname, '../..');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-empty-reports-'));
  const composeFile = path.join(tmpDir, 'compose.empty.yaml');
  const schemaPath = path.join(repoRoot, 'sql', '01_schema.sql').replace(/\\/g, '/');

  const appPass = 'empty_val_app_pw_18';
  const rootPass = 'empty_val_root_pw_18';

  const yaml = `services:
  node1-central:
    image: mysql:8.0.46
    command: ["--character-set-server=utf8mb4", "--collation-server=utf8mb4_0900_ai_ci", "--default-storage-engine=InnoDB"]
    ports: ["127.0.0.1:3331:3306"]
    environment:
      MYSQL_DATABASE: roadrunner_central
      MYSQL_USER: roadrunner_app
      MYSQL_PASSWORD: ${appPass}
      MYSQL_ROOT_PASSWORD: ${rootPass}
    volumes:
      - "${schemaPath}:/docker-entrypoint-initdb.d/01_schema.sql:ro"
    healthcheck:
      test: ["CMD", "mysqladmin", "ping", "-h", "127.0.0.1", "-uroot", "-p${rootPass}", "--silent"]
      interval: 2s
      timeout: 3s
      retries: 30
  node2-odd:
    image: mysql:8.0.46
    command: ["--character-set-server=utf8mb4", "--collation-server=utf8mb4_0900_ai_ci", "--default-storage-engine=InnoDB"]
    ports: ["127.0.0.1:3332:3306"]
    environment:
      MYSQL_DATABASE: roadrunner_shard_odd
      MYSQL_USER: roadrunner_app
      MYSQL_PASSWORD: ${appPass}
      MYSQL_ROOT_PASSWORD: ${rootPass}
    volumes:
      - "${schemaPath}:/docker-entrypoint-initdb.d/01_schema.sql:ro"
    healthcheck:
      test: ["CMD", "mysqladmin", "ping", "-h", "127.0.0.1", "-uroot", "-p${rootPass}", "--silent"]
      interval: 2s
      timeout: 3s
      retries: 30
  node3-even:
    image: mysql:8.0.46
    command: ["--character-set-server=utf8mb4", "--collation-server=utf8mb4_0900_ai_ci", "--default-storage-engine=InnoDB"]
    ports: ["127.0.0.1:3333:3306"]
    environment:
      MYSQL_DATABASE: roadrunner_shard_even
      MYSQL_USER: roadrunner_app
      MYSQL_PASSWORD: ${appPass}
      MYSQL_ROOT_PASSWORD: ${rootPass}
    volumes:
      - "${schemaPath}:/docker-entrypoint-initdb.d/01_schema.sql:ro"
    healthcheck:
      test: ["CMD", "mysqladmin", "ping", "-h", "127.0.0.1", "-uroot", "-p${rootPass}", "--silent"]
      interval: 2s
      timeout: 3s
      retries: 30
`;

  fs.writeFileSync(composeFile, yaml, 'utf8');
  const results = {};

  try {
    execFileSync('docker', ['compose', '-f', composeFile, '-p', 'rrempty18', 'up', '-d', '--wait'], {
      stdio: 'inherit',
    });

    for (const [idx, nodeId] of ['central', 'odd', 'even'].entries()) {
      const cfg = loadConfig({
        env: {
          NODE_ENV: 'test',
          NODE_ID: nodeId,
          APP_HOST: '127.0.0.1',
          APP_PORT: String(3110 + idx),
          DB_POOL_LIMIT: '10',
          DB_QUEUE_LIMIT: '50',
          DB_CONNECT_TIMEOUT_MS: '2000',
          DB_QUERY_TIMEOUT_MS: '5000',
          DB_CENTRAL_HOST: '127.0.0.1',
          DB_CENTRAL_PORT: '3331',
          DB_CENTRAL_NAME: 'roadrunner_central',
          DB_CENTRAL_USER: 'roadrunner_app',
          DB_CENTRAL_PASSWORD: appPass,
          DB_CENTRAL_TLS_MODE: 'disabled',
          DB_ODD_HOST: '127.0.0.1',
          DB_ODD_PORT: '3332',
          DB_ODD_NAME: 'roadrunner_shard_odd',
          DB_ODD_USER: 'roadrunner_app',
          DB_ODD_PASSWORD: appPass,
          DB_ODD_TLS_MODE: 'disabled',
          DB_EVEN_HOST: '127.0.0.1',
          DB_EVEN_PORT: '3333',
          DB_EVEN_NAME: 'roadrunner_shard_even',
          DB_EVEN_USER: 'roadrunner_app',
          DB_EVEN_PASSWORD: appPass,
          DB_EVEN_TLS_MODE: 'disabled',
        },
      });
      const pm = createPoolManager(cfg);
      const runtime = await startServer({ config: cfg, poolManager: pm, port: 0 });
      try {
        results[nodeId] = {};
        for (const type of ['summary', 'integrity', 'delivery']) {
          const res = await fetch(`http://${runtime.address.address}:${runtime.address.port}/api/reports?type=${type}`);
          const text = await res.text();
          assert.equal(res.status, 200);
          assert.match(text, /Integrity status: MATCH OBSERVED/);
          if (type === 'integrity') assert.match(text, /Physical rows: 0/);
          else assert.match(text, /Total logical orders: 0/);
          if (type === 'delivery') assert.match(text, /No orders in selected source/);
          results[nodeId][type] = { status: res.status, matchedZero: true };
        }
      } finally {
        await runtime.shutdown();
        await pm.close();
      }
    }

    fs.writeFileSync(
      path.resolve(import.meta.dirname, 'empty_reports_e2e.json'),
      JSON.stringify({ status: 'PASS', testedAt: new Date().toISOString(), results }, null, 2) + '\n'
    );
    console.log(JSON.stringify({ status: 'PASS', results }, null, 2));
  } finally {
    try {
      execFileSync('docker', ['compose', '-f', composeFile, '-p', 'rrempty18', 'down', '-v', '--remove-orphans'], {
        stdio: 'ignore',
      });
    } catch {
      // ignore cleanup error
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
