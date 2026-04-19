'use strict';

const express        = require('express');
const cookieParser   = require('cookie-parser');
const cors           = require('cors');
const helmet         = require('helmet');
const compression    = require('compression');
const routes         = require('./routes/index');
const { requestLogger, errorHandler } = require('./middleware/index');

/**
 * Creates and configures the Express application.
 * Separated from server.js so the app can be imported in tests
 * without starting the HTTP server.
 *
 * @returns {import('express').Application}
 */
const createApp = () => {
  const app = express();

  // ── Security headers ────────────────────────────────────────────────
  app.use(helmet({
    contentSecurityPolicy: false, // Configured separately in production
  }));

  // ── CORS ────────────────────────────────────────────────────────────
  app.use(cors({
    origin:      process.env.ALLOWED_ORIGINS?.split(',') ?? ['http://localhost:3000'],
    credentials: true,   // Required for session cookies
    methods:     ['GET', 'POST', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'X-Request-ID'],
  }));

  // ── Body parsing ────────────────────────────────────────────────────
  app.use(express.json({ limit: '50kb' }));       // Queries are short
  app.use(express.urlencoded({ extended: false }));
  app.use(cookieParser());

  // ── Compression ─────────────────────────────────────────────────────
  // Exclude SSE routes — compression breaks streaming
  app.use((req, res, next) => {
    if (req.path.endsWith('/stream')) return next();
    compression()(req, res, next);
  });

  // ── Request logging ─────────────────────────────────────────────────
  app.use(requestLogger);

  // ── Routes ──────────────────────────────────────────────────────────
  app.use('/api', routes);

  // ── 404 handler ──────────────────────────────────────────────────────
  app.use((req, res) => {
    res.status(404).json({ error: 'NOT_FOUND', message: `${req.method} ${req.path} not found` });
  });

  // ── Global error handler (must be last) ──────────────────────────────
  app.use(errorHandler);

  return app;
};

module.exports = { createApp };