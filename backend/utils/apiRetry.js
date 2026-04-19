'use strict';

const { createChildLogger } = require('../config/logger');

const logger = createChildLogger('apiRetry');

/**
 * HTTP status codes that are safe to retry.
 * 429 = rate limited, 500/502/503/504 = transient server errors.
 */
const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);

/**
 * Node.js error codes that indicate a transient network failure.
 */
const RETRYABLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
]);

/**
 * Pauses execution for `ms` milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Adds random jitter (±25 %) to a delay to prevent thundering-herd retries
 * when many requests hit a rate-limited endpoint simultaneously.
 * @param {number} baseMs
 * @returns {number}
 */
const withJitter = (baseMs) => {
  const jitter = baseMs * 0.25 * (Math.random() * 2 - 1);
  return Math.max(0, Math.round(baseMs + jitter));
};

/**
 * Determines whether an error represents a transient, retryable condition.
 * Non-retryable errors (400, 401, 403, 404, 422) propagate immediately.
 * @param {Error} error
 * @returns {boolean}
 */
const isRetryable = (error) => {
  // Axios / node-fetch response errors carry a status code
  const status = error?.response?.status ?? error?.status;
  if (status !== undefined) {
    return RETRYABLE_STATUS_CODES.has(status);
  }
  // Network-level errors carry an error code
  if (error?.code) {
    return RETRYABLE_ERROR_CODES.has(error.code);
  }
  return false;
};

/**
 * Extracts the Retry-After value (in ms) from a 429 response header,
 * falling back to `defaultMs` when the header is absent or unparseable.
 * Supports both delta-seconds and HTTP-date formats.
 * @param {Error} error
 * @param {number} defaultMs
 * @returns {number}
 */
const parseRetryAfter = (error, defaultMs) => {
  const header = error?.response?.headers?.['retry-after'];
  if (!header) return defaultMs;

  const deltaSeconds = Number(header);
  if (!Number.isNaN(deltaSeconds) && deltaSeconds > 0) {
    return deltaSeconds * 1000;
  }

  const httpDate = Date.parse(header);
  if (!Number.isNaN(httpDate)) {
    return Math.max(0, httpDate - Date.now());
  }

  return defaultMs;
};

/**
 * Executes `fn` with retry logic using exponential backoff and jitter.
 *
 * @template T
 * @param {() => Promise<T>} fn              Async function to attempt.
 * @param {object}           [opts]
 * @param {number}           [opts.maxAttempts=4]   Total attempts including the first.
 * @param {number}           [opts.baseDelayMs=500] Initial backoff delay.
 * @param {number}           [opts.maxDelayMs=30000] Cap on computed delay.
 * @param {string}           [opts.label='unknown'] Label for log messages.
 * @param {string}           [opts.requestId]       Optional request-scoped ID.
 * @returns {Promise<T>}
 * @throws {Error} The last error encountered if all attempts are exhausted.
 *
 * @example
 * const data = await withRetry(
 *   () => axios.get('https://eutils.ncbi.nlm.nih.gov/...'),
 *   { maxAttempts: 4, baseDelayMs: 500, label: 'pubmed-esearch' }
 * );
 */
const withRetry = async (fn, opts = {}) => {
  const {
    maxAttempts = 4,
    baseDelayMs = 500,
    maxDelayMs  = 30_000,
    label       = 'unknown',
    requestId,
  } = opts;

  const log = requestId ? logger.child({ requestId }) : logger;
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const status = error?.response?.status ?? error?.status;

      if (!isRetryable(error)) {
        log.warn({
          label,
          attempt,
          status,
          message: error.message,
        }, 'Non-retryable error — propagating immediately');
        throw error;
      }

      if (attempt === maxAttempts) break;

      // Honour Retry-After for 429s; otherwise use exponential backoff
      const exponentialDelay = baseDelayMs * Math.pow(2, attempt - 1);
      const cappedDelay      = Math.min(exponentialDelay, maxDelayMs);
      const delay            = status === 429
        ? parseRetryAfter(error, cappedDelay)
        : withJitter(cappedDelay);

      log.warn({
        label,
        attempt,
        maxAttempts,
        status,
        delayMs: delay,
        errorCode: error?.code,
        message: error.message,
      }, `Retryable error — waiting ${delay} ms before attempt ${attempt + 1}`);

      await sleep(delay);
    }
  }

  log.error({ label, maxAttempts, message: lastError?.message }, 'All retry attempts exhausted');
  throw lastError;
};

module.exports = { withRetry, isRetryable, sleep };
