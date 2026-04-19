'use strict';

/**
 * middleware/asyncWrapper.js
 * Wraps async route handlers so rejected promises reach Express error handler.
 */
const asyncWrapper = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

/**
 * middleware/rateLimiter.js
 * Two-tier rate limiting using a simple token-bucket per IP.
 * Production should replace with express-rate-limit + Redis store.
 */
const ipBuckets = new Map();

const createLimiter = (windowMs, maxRequests) => (req, res, next) => {
  const ip  = req.ip ?? req.connection.remoteAddress ?? 'unknown';
  const now = Date.now();
  let bucket = ipBuckets.get(ip);

  if (!bucket || now > bucket.resetAt) {
    bucket = { count: 0, resetAt: now + windowMs };
    ipBuckets.set(ip, bucket);
  }

  bucket.count++;

  if (bucket.count > maxRequests) {
    const retryAfter = Math.ceil((bucket.resetAt - now) / 1000);
    res.set('Retry-After', String(retryAfter));
    return res.status(429).json({
      error:   'TOO_MANY_REQUESTS',
      message: `Rate limit exceeded. Retry after ${retryAfter}s.`,
    });
  }

  next();
};

const standardLimiter = createLimiter(60_000, 60);   // 60 req/min
const llmLimiter      = createLimiter(60_000, 10);   // 10 req/min for LLM endpoints

// Periodically clean up stale buckets
setInterval(() => {
  const now = Date.now();
  for (const [ip, bucket] of ipBuckets.entries()) {
    if (now > bucket.resetAt) ipBuckets.delete(ip);
  }
}, 5 * 60 * 1000).unref();

/**
 * middleware/sseHeaders.js
 * Sets SSE-required response headers before any data is written.
 */
const sseHeaders = (_req, res, next) => {
  res.set({
    'Content-Type':      'text/event-stream',
    'Cache-Control':     'no-cache',
    'Connection':        'keep-alive',
    'X-Accel-Buffering': 'no', // Prevent Nginx from buffering SSE
  });
  // Flush headers immediately so the client knows the stream is open
  res.flushHeaders?.();
  next();
};

/**
 * middleware/requestLogger.js
 * Attaches a requestId to every request and logs method/path/status/duration.
 */
const { randomUUID } = require('crypto');
const { createChildLogger } = require('../config/logger');
const log = createChildLogger('http');

const requestLogger = (req, res, next) => {
  const requestId  = randomUUID();
  req.requestId    = requestId;
  res.set('X-Request-ID', requestId);

  const start = Date.now();
  res.on('finish', () => {
    log.info({
      method:    req.method,
      path:      req.path,
      status:    res.statusCode,
      ms:        Date.now() - start,
      requestId,
    });
  });

  next();
};

/**
 * middleware/errorHandler.js
 * Global Express error handler — maps error types to HTTP status codes.
 */
const errorHandler = (err, req, res, _next) => {
  const log = createChildLogger('errorHandler');

  // Map error class to HTTP status
  const statusMap = {
    ValidationError:  400,
    UnauthorizedError: 401,
    ForbiddenError:    403,
    NotFoundError:     404,
    PipelineError:     500,
  };

  const status  = err.status ?? statusMap[err.name] ?? 500;
  const code    = err.code   ?? err.name ?? 'INTERNAL_ERROR';
  const message = status < 500 ? err.message : 'An internal error occurred';

  if (status >= 500) {
    log.error({
      code,
      stage:     err.stage,
      message:   err.message,
      stack:     err.stack,
      requestId: req.requestId,
    });
  } else {
    log.warn({
      code,
      message:   err.message,
      details:   err.details,
      requestId: req.requestId,
    });
  }

  res.status(status).json({
    error:     code,
    message,
    requestId: req.requestId,
    ...(err.details ? { details: err.details } : {}),
  });
};

/**
 * middleware/validate.js
 * Validates request body/params/query against a Joi schema.
 */
const validate = (schema, target = 'body') => {
  return (req, res, next) => {
    const { error, value } = schema.validate(req[target], {
      abortEarly: false,
      stripUnknown: true,
    });

    if (error) {
      const details = error.details.map(d => ({
        field: d.path.join('.'),
        message: d.message,
      }));
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        details,
        requestId: req.requestId,
      });
    }

    // Replace the request object with validated data
    req[target] = value;
    next();
  };
};

module.exports = {
  asyncWrapper,
  standardLimiter,
  llmLimiter,
  sseHeaders,
  requestLogger,
  errorHandler,
  validate,
};