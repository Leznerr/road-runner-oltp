'use strict';

const path = require('node:path');
const express = require('express');
const { mapToHttpError, notFound } = require('./http/errors');
const { createRootRouter } = require('./routes');

const PUBLIC_DIR = path.resolve(__dirname, '../public');
const JSON_BODY_LIMIT = '64kb';

function securityHeadersMiddleware(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
  );
  next();
}

/**
 * Express application factory.
 * Accepts validated config and the shared database pool manager via dependency injection.
 * Does not start an HTTP listener or eagerly acquire database connections.
 */
function createApp({ config, poolManager, services = {} } = {}) {
  if (!config || typeof config !== 'object' || !config.nodeId) {
    throw new TypeError('createApp requires a validated configuration object');
  }
  if (!poolManager || typeof poolManager.acquireConnection !== 'function') {
    throw new TypeError('createApp requires the shared database pool manager');
  }

  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeadersMiddleware);
  app.use(express.json({ limit: JSON_BODY_LIMIT }));
  app.use(express.static(PUBLIC_DIR));

  const rootRouter = createRootRouter({ config, poolManager, services });
  app.locals.recoveryManager = rootRouter.locals.coordinators.recovery;
  app.use(rootRouter);

  app.use((req, res, next) => {
    next(notFound('Requested route was not found'));
  });

  app.use((err, req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const httpErr = mapToHttpError(err);
    res.status(httpErr.status).json(httpErr.toResponseBody());
  });

  return app;
}

module.exports = {
  PUBLIC_DIR,
  JSON_BODY_LIMIT,
  createApp,
};
