'use strict';

const { Router } = require('express');
const controller = require('../controllers/query.controller');
const { querySchema }      = require('../validators/query.validator');
const {
  asyncWrapper,
  llmLimiter,
  standardLimiter,
  sseHeaders,
  validate,
} = require('../middleware/index');

const router = Router();

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

/**
 * GET /api/health
 * No auth, no rate limit — used by load balancers and Docker HEALTHCHECK.
 */
router.get('/health', controller.handleHealth);

// ---------------------------------------------------------------------------
// Query endpoints
// ---------------------------------------------------------------------------

/**
 * POST /api/query
 *
 * Blocking full-pipeline endpoint.
 * Returns a complete FinalResponse JSON when generation completes.
 *
 * Body: { query, sessionId?, mode?, profile? }
 * Response: 200 FinalResponse JSON
 */
router.post(
  '/query',
  llmLimiter,
  validate(querySchema, 'body'),
  asyncWrapper(controller.handleQuery)
);

/**
 * POST /api/query/stream
 *
 * SSE streaming endpoint.
 * Tokens stream progressively; metadata arrives in a final SSE frame.
 *
 * Body: { query, sessionId?, mode?, profile? }
 * Response: text/event-stream
 *   → event: session  { sessionId }
 *   → event: token    { text }       (many)
 *   → event: metadata { sources, conflictReport, ... }
 *   → event: done     { totalTokens }
 */
router.post(
  '/query/stream',
  llmLimiter,
  sseHeaders,
  validate(querySchema, 'body'),
  asyncWrapper(controller.handleQueryStream)
);

// ---------------------------------------------------------------------------
// Session management
// ---------------------------------------------------------------------------

/**
 * GET /api/session/:sessionId
 * Returns the structured session context (diseases, drugs, intents, summary).
 */
router.get(
  '/session/:sessionId',
  standardLimiter,
  asyncWrapper(controller.handleGetSession)
);

/**
 * PATCH /api/session/:sessionId/mode
 * Switches the session's output mode.
 * Body: { mode: 'research' | 'patient' }
 */
router.patch(
  '/session/:sessionId/mode',
  standardLimiter,
  asyncWrapper(controller.handleUpdateMode)
);

/**
 * DELETE /api/session/:sessionId
 * Hard-deletes the session and clears the cookie.
 */
router.delete(
  '/session/:sessionId',
  standardLimiter,
  asyncWrapper(controller.handleClearSession)
);

module.exports = router;