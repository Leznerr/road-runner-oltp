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
 * idempotent graceful shutdown. Cleans up internally owned pools on startup failure,
 * while preserving caller ownership for externally injected pool managers.
 */
async function startServer(options = {}) {
  const config = options.config || loadConfig();
  const usingInjectedPools = Boolean(options.poolManager);
  const poolManager = options.poolManager || initPools(config) || getPoolManager();
  const shutdownTimeoutMs =
    Number.isSafeInteger(options.shutdownTimeoutMs) && options.shutdownTimeoutMs > 0
      ? options.shutdownTimeoutMs
      : DEFAULT_SHUTDOWN_TIMEOUT_MS;

  const closeOwnedPools = async () => {
    if (typeof options.closePools === 'function') {
      await options.closePools();
    } else if (usingInjectedPools) {
      await poolManager.close();
    } else {
      await closeAllPools();
    }
  };

  let server;
  let app;

  try {
    app = createApp({
      config,
      poolManager,
      services: options.services,
    });

    server = http.createServer(app);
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
  } catch (startupErr) {
    if (!usingInjectedPools) {
      await closeOwnedPools().catch(() => {});
    }
    throw startupErr;
  }

  // Role D: replay missed writes on startup and periodically catch up recovered nodes.
  const recovery = app.locals && app.locals.recoveryManager;
  // Skipped under NODE_ENV=test so startup stays free of database calls there.
  const startRecovery = options.startRecovery ?? config.env !== 'test';
  if (recovery && typeof recovery.start === 'function' && startRecovery) {
    recovery.start();
  }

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
        if (recovery && typeof recovery.stop === 'function') {
          recovery.stop();
        }
        await closeHttpServer();
        await closeOwnedPools();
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
          // Ensure post-deadline pool rejection cannot surface as an unhandled rejection.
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

/**
 * Installs SIGINT/SIGTERM handlers that enforce a hard process exit fallback
 * if graceful shutdown stalls past its bounded deadline.
 */
function installSignalHandlers({ getRuntime, proc = process, logger = console, exit = process.exit }) {
  let pendingSignal = null;
  let signalHandlingPromise = null;

  const onSignal = (signal) => {
    if (signalHandlingPromise) {
      return signalHandlingPromise;
    }

    const runtime = getRuntime();
    if (!runtime) {
      pendingSignal = signal;
      return null;
    }

    logger.log(`[road-runner] Received ${signal}; shutting down...`);
    signalHandlingPromise = runtime
      .shutdown()
      .then(() => {
        exit(0);
      })
      .catch((err) => {
        logger.error(
          `[road-runner] Shutdown error: ${err && err.message ? err.message : 'Unknown error'}`
        );
        exit(1);
      });

    return signalHandlingPromise;
  };

  proc.once('SIGINT', () => onSignal('SIGINT'));
  proc.once('SIGTERM', () => onSignal('SIGTERM'));

  return {
    onSignal,
    hasPendingSignal: () => pendingSignal,
  };
}

async function main() {
  let runtime = null;
  const signalState = installSignalHandlers({
    getRuntime: () => runtime,
  });

  try {
    runtime = await startServer();
  } catch (err) {
    console.error(
      `[road-runner] Startup failed: ${err && err.message ? err.message : 'Unknown error'}`
    );
    process.exitCode = 1;
    return;
  }

  const pendingSignal = signalState.hasPendingSignal();
  if (pendingSignal) {
    await signalState.onSignal(pendingSignal);
    return;
  }

  const { config, address } = runtime;
  console.log(
    `[road-runner] Node "${config.nodeId}" listening on http://${address.address}:${address.port}`
  );
}

if (require.main === module) {
  main();
}

module.exports = {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  formatListenError,
  installSignalHandlers,
  main,
  startServer,
};
