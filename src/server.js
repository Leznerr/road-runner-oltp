'use strict';

const http = require('node:http');
const { loadConfig } = require('./config');
const { initPools, getPoolManager, closeAllPools } = require('./db');
const { createApp } = require('./app');

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5000;

function formatListenError(err, host, port) {
  if (!err || !err.code) {
    return 'Failed to bind HTTP server';
  }
  if (err.code === 'EADDRINUSE') {
    return `HTTP port ${port} on ${host} is already in use`;
  }
  if (err.code === 'EACCES') {
    return `Insufficient permissions to bind HTTP server on ${host}:${port}`;
  }
  if (err.code === 'EADDRNOTAVAIL') {
    return `Configured bind address ${host} is not available on this host`;
  }
  return `HTTP server startup failed (${err.code})`;
}

/**
 * Starts the HTTP server with lazy database pool initialization and bounded,
 * idempotent graceful shutdown.
 */
async function startServer(options = {}) {
  const config = options.config || loadConfig();
  const usingInjectedPools = Boolean(options.poolManager);
  const poolManager = options.poolManager || initPools(config) || getPoolManager();
  const shutdownTimeoutMs =
    Number.isSafeInteger(options.shutdownTimeoutMs) && options.shutdownTimeoutMs > 0
      ? options.shutdownTimeoutMs
      : DEFAULT_SHUTDOWN_TIMEOUT_MS;

  const app = createApp({
    config,
    poolManager,
    services: options.services,
  });

  const server = http.createServer(app);
  const host = options.host ?? config.app.host;
  const port = options.port ?? config.app.port;

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      const safeErr = new Error(formatListenError(err, host, port));
      safeErr.code = err && err.code ? err.code : 'SERVER_START_ERROR';
      reject(safeErr);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  let shutdownPromise = null;

  function closeHttpServer() {
    if (!server.listening) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      server.close((err) => {
        if (err && err.code !== 'ERR_SERVER_NOT_RUNNING') {
          reject(err);
          return;
        }
        resolve();
      });
      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
    });
  }

  async function shutdown() {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      let timer = null;
      let timedOut = false;

      const work = (async () => {
        await closeHttpServer();
        if (typeof options.closePools === 'function') {
          await options.closePools();
        } else if (usingInjectedPools) {
          await poolManager.close();
        } else {
          await closeAllPools();
        }
      })();

      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          if (typeof server.closeAllConnections === 'function') {
            server.closeAllConnections();
          }
          const err = new Error(`Graceful shutdown exceeded ${shutdownTimeoutMs}ms deadline`);
          err.code = 'SHUTDOWN_TIMEOUT';
          reject(err);
        }, shutdownTimeoutMs);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
      });

      try {
        await Promise.race([work, deadline]);
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
        if (timedOut) {
          // Ensure pool close rejection cannot surface as an unhandled rejection after deadline.
          work.catch(() => {});
        }
      }
    })();

    return shutdownPromise;
  }

  return Object.freeze({
    config,
    poolManager,
    app,
    server,
    address: server.address(),
    shutdown,
  });
}

async function main() {
  let runtime;
  try {
    runtime = await startServer();
  } catch (err) {
    console.error(`[road-runner] Startup failed: ${err && err.message ? err.message : 'Unknown error'}`);
    process.exitCode = 1;
    return;
  }

  const { config, address, shutdown } = runtime;
  console.log(
    `[road-runner] Node "${config.nodeId}" listening on http://${address.address}:${address.port}`
  );

  const handleSignal = (signal) => {
    console.log(`[road-runner] Received ${signal}; shutting down...`);
    shutdown()
      .then(() => {
        process.exitCode = 0;
      })
      .catch((err) => {
        console.error(
          `[road-runner] Shutdown error: ${err && err.message ? err.message : 'Unknown error'}`
        );
        process.exitCode = 1;
      });
  };

  process.once('SIGINT', () => handleSignal('SIGINT'));
  process.once('SIGTERM', () => handleSignal('SIGTERM'));
}

if (require.main === module) {
  main();
}

module.exports = {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  formatListenError,
  startServer,
};
