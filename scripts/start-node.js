#!/usr/bin/env node
'use strict';

/**
 * Starts one local app instance as a given node, on any OS, without shell-specific
 * environment-variable syntax:
 *
 *   npm run start:central   # NODE_ID=central on port 3001
 *   npm run start:odd       # NODE_ID=odd     on port 3002
 *   npm run start:even      # NODE_ID=even    on port 3003
 *
 * Values already present in the environment win, and `.env.app` supplies the rest
 * (process.loadEnvFile never overrides variables that are already set).
 */

const LOCAL_PORTS = Object.freeze({ central: '3001', odd: '3002', even: '3003' });

const nodeId = process.argv[2];
if (!Object.hasOwn(LOCAL_PORTS, nodeId)) {
  console.error('Usage: node scripts/start-node.js <central|odd|even>');
  process.exit(2);
}

process.env.NODE_ID = nodeId;
process.env.APP_PORT ??= LOCAL_PORTS[nodeId];

// Same entrypoint as `npm start`: graceful SIGINT/SIGTERM shutdown included.
require('../src/server').main();
