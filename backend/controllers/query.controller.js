'use strict';

/**
 * controllers/query.controller.js
 *
 * HTTP layer for the query pipeline.
 *
 * Responsibilities:
 *   - Extract and validate sessionId (generate one if absent)
 *   - Merge any one-time profile data from request body into session
 *   - Invoke the orchestrator
 *   - Shape the HTTP response
 *   - Set the sessionId cookie for session continuity
 *
 * Does NOT contain any pipeline logic — it only calls orchestrator.run()
 * and maps the result to HTTP primitives.
 */

const memoryService = require('../services/memoryService/index.js');
const orchestrator = require('../pipeline/orchestrator');
const { createChildLogger } = require('../config/logger');


const logger = createChildLogger('queryController');

// Cookie configuration for sessionId
const SESSION_COOKIE_OPTS = {
  httpOnly: true,
  sameSite: 'strict',
  maxAge:   24 * 60 * 60 * 1000, // 24 hours — matches session TTL
  secure:   process.env.NODE_ENV === 'production',
};

// ---------------------------------------------------------------------------
// Session ID resolution
// ---------------------------------------------------------------------------

/**
 * Resolves the sessionId from (in priority order):
 *   1. Request body (explicit sessionId from client)
 *   2. HTTP-only cookie  (continuity across browser requests)
 *   3. Generated fresh   (new session)
 *
 * @param {import('express').Request} req
 * @returns {string}
 */
const resolveSessionId = (req) => {
  return req.body.sessionId
    ?? req.cookies?.medresearch_session
    ?? memoryService.createSessionId();
};

// ---------------------------------------------------------------------------
// Response shaper
// ---------------------------------------------------------------------------

/**
 * Strips internal pipeline metadata from the response before sending
 * to the client.  Internal fields (prefixed _) are logged but not exposed.
 *
 * @param {object} pipelineResult
 * @returns {object}  Client-safe response
 */
const shapeResponse = (pipelineResult) => {
  const {
    conditionOverview,
    researchInsights,
    clinicalTrials,
    whyThisMatters,
    sources,
    conflictReport,
    insufficientEvidence,
    _mode,
    _sessionId,
    _requestId,
    _enrichmentLog,
    _timing,
    _docCounts,
    _cacheHit,
    processedQuery,
  } = pipelineResult;

  return {
    conditionOverview,
    researchInsights,
    clinicalTrials,
    whyThisMatters,
    sources,
    conflictReport,
    insufficientEvidence: insufficientEvidence ?? false,
    mode:        _mode,
    sessionId:   _sessionId,
    requestId:   _requestId,
    contextUsed: _enrichmentLog?.length > 0 ? _enrichmentLog : undefined,
    meta: {
      cacheHit:  _cacheHit ?? false,
      docCounts: _docCounts,
      timing:    _timing,
      intent:    processedQuery?.intent,
      pico:      processedQuery?.pico,
    },
  };
};

// ---------------------------------------------------------------------------
// handleQuery — blocking POST /api/query
// ---------------------------------------------------------------------------

/**
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
const handleQuery = async (req, res, next) => {
  const requestId = req.requestId;
  const sessionId = resolveSessionId(req);
  const { query, mode, profile } = req.body;

  logger.info({ sessionId, mode, queryLength: query.length, requestId }, 'POST /api/query');

  try {
    // Apply one-time profile data if provided in this request
    if (profile && Object.keys(profile).length > 0) {
      await applyProfileUpdate(sessionId, profile, requestId);
    }

    const result = await orchestrator.run({
      rawQuery:  query,
      sessionId,
      mode,
      requestId,
    });

    // Set/refresh the session cookie
    res.cookie('medresearch_session', sessionId, SESSION_COOKIE_OPTS);

    res.status(200).json(shapeResponse({ ...result, _sessionId: sessionId }));

  } catch (err) {
    next(err);
  }
};

// ---------------------------------------------------------------------------
// handleQueryStream — SSE POST /api/query/stream
// ---------------------------------------------------------------------------

/**
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
const handleQueryStream = async (req, res, next) => {
  const requestId = req.requestId;
  const sessionId = resolveSessionId(req);
  const { query, mode, profile } = req.body;

  logger.info({ sessionId, mode, queryLength: query.length, requestId }, 'POST /api/query/stream');

  try {
    if (profile && Object.keys(profile).length > 0) {
      await applyProfileUpdate(sessionId, profile, requestId);
    }

    // Send sessionId as the first SSE frame so the client can persist it
    res.write(`event: session\ndata: ${JSON.stringify({ sessionId })}\n\n`);

    await orchestrator.runStream(
      { rawQuery: query, sessionId, mode, requestId },
      res,
      req
    );

  } catch (err) {
    // SSE stream may already be open — errorHandler cannot send JSON
    if (!res.headersSent) return next(err);
    try {
      res.write(`event: error\ndata: ${JSON.stringify({ code: 'PIPELINE_ERROR', message: err.message })}\n\n`);
      res.write(`event: done\ndata: {}\n\n`);
      res.end();
    } catch { /* connection gone */ }
  }
};

// ---------------------------------------------------------------------------
// handleClearSession — DELETE /api/session/:sessionId
// ---------------------------------------------------------------------------

/**
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
const handleClearSession = async (req, res, next) => {
  const { sessionId } = req.params;
  const requestId     = req.requestId;

  try {
    const { deleted } = await memoryService.clearContext(sessionId, requestId);

    // Invalidate the pipeline cache for this session
    // (We don't have a per-session cache invalidation API, so we can't do this
    // without iterating — an acceptable limitation for a hackathon project)

    res.clearCookie('medresearch_session');
    res.status(200).json({ deleted, sessionId });
  } catch (err) {
    next(err);
  }
};

// ---------------------------------------------------------------------------
// handleGetSession — GET /api/session/:sessionId
// ---------------------------------------------------------------------------

/**
 * Returns the current session context (for debug / admin UI).
 */
const handleGetSession = async (req, res, next) => {
  try {
    const session = await memoryService.getContext(req.params.sessionId, req.requestId);
    res.status(200).json({
      sessionId:   session.sessionId,
      diseases:    session.diseases,
      drugs:       session.drugs,
      entities:    session.entities,
      intents:     session.intents,
      activeIntent: session.activeIntent,
      totalTurns:  session.totalTurns,
      summary:     session.summary,
      profile:     session.profile,
      mode:        session.mode,
      updatedAt:   session.updatedAt,
    });
  } catch (err) {
    next(err);
  }
};

// ---------------------------------------------------------------------------
// handleUpdateMode — PATCH /api/session/:sessionId/mode
// ---------------------------------------------------------------------------

const handleUpdateMode = async (req, res, next) => {
  const { sessionId }  = req.params;
  const { mode }       = req.body;
  const requestId      = req.requestId;

  if (!['research', 'patient'].includes(mode)) {
    return res.status(400).json({ error: 'INVALID_MODE', message: 'mode must be "research" or "patient"' });
  }

  try {
    await memoryService.updateMode(sessionId, mode, requestId);
    res.status(200).json({ sessionId, mode });
  } catch (err) {
    next(err);
  }
};

// ---------------------------------------------------------------------------
// handleHealth — GET /api/health
// ---------------------------------------------------------------------------

const handleHealth = (_req, res) => {
  res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Applies a one-time profile update from the request body.
 * Called when the user provides demographic information alongside their query.
 *
 * @param {string} sessionId
 * @param {object} profile
 * @param {string} requestId
 */
const applyProfileUpdate = async (sessionId, profile, requestId) => {
  // Encode the profile as a synthetic "turn" with no query so the updater
  // can merge the profile fields without creating a history entry
  const session = await memoryService.getContext(sessionId, requestId);
  await memoryService.updateContext(sessionId, {
    rawQuery:      '',
    resolvedQuery: '',
    intent:        session.activeIntent ?? 'TREATMENT_OPTIONS',
    entities:      { diseases: [], drugs: [], genes: [], anatomy: [], symptoms: [] },
    wasEnriched:   false,
    enrichmentLog: [],
    profileOverride: profile,
  }, requestId);
};

module.exports = {
  handleQuery,
  handleQueryStream,
  handleClearSession,
  handleGetSession,
  handleUpdateMode,
  handleHealth,
};