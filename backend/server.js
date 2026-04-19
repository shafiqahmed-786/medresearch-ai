'use strict';

const http       = require('http');
const mongoose   = require('mongoose');
const { createApp }  = require('./app');
const config         = require('./config/index');
const { logger }     = require('./config/logger');

let server;

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

const start = async () => {
  // ── MongoDB connection ────────────────────────────────────────────────
  logger.info({ uri: config.MONGO_URI.replace(/\/\/[^@]+@/, '//***@') }, 'Connecting to MongoDB');

  await mongoose.connect(config.MONGO_URI, {
    serverSelectionTimeoutMS: 10_000,
    socketTimeoutMS:          45_000,
    maxPoolSize:              10,
    minPoolSize:              2,
  });

  logger.info('MongoDB connected');

  // ── Create Express app ────────────────────────────────────────────────
  const app = createApp();
  server    = http.createServer(app);

  // ── Start listening ───────────────────────────────────────────────────
  await new Promise((resolve) => server.listen(config.PORT, resolve));
  logger.info({ port: config.PORT, env: config.NODE_ENV }, 'Server listening');

  // ── Register shutdown handlers ────────────────────────────────────────
  process.on('SIGTERM', shutdown);
  process.on('SIGINT',  shutdown);

  // ── Mongoose error monitoring ─────────────────────────────────────────
  mongoose.connection.on('disconnected', () => logger.warn('MongoDB disconnected'));
  mongoose.connection.on('error', (err) => logger.error({ message: err.message }, 'MongoDB error'));
};

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------

const shutdown = async () => {
  logger.info('Shutdown signal received — draining connections');

  // Stop accepting new connections
  server.close(() => logger.info('HTTP server closed'));

  // Close MongoDB — allows in-flight writes to complete
  await mongoose.connection.close(false);
  logger.info('MongoDB connection closed');

  process.exit(0);
};

// ---------------------------------------------------------------------------
// Handle uncaught errors
// ---------------------------------------------------------------------------

process.on('uncaughtException',  (err) => { logger.error({ message: err.message, stack: err.stack }, 'Uncaught exception'); process.exit(1); });
process.on('unhandledRejection', (reason) => { logger.error({ reason: String(reason) }, 'Unhandled rejection'); });

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

start().catch((err) => {
  logger.error({ message: err.message, stack: err.stack }, 'Fatal startup error');
  process.exit(1);
});