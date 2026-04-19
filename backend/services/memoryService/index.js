'use strict';

/**
 * memoryService/index.js
 *
 * Public API for the intelligent context engine.
 *
 * This module is the ONLY file in the system that directly reads from or
 * writes to the Session MongoDB collection.  All other modules interact
 * with session state through this API.
 *
 * The four public functions map directly to the four lifecycle moments
 * where context matters:
 *
 *   getContext()                — Before processing: load session state
 *   resolveQueryWithContext()   — Before retrieval:  enrich query
 *   updateContext()             — After retrieval:   persist new knowledge
 *   clearContext()              — On demand:         wipe session
 *
 * Security model:
 *   All database operations are keyed by sessionId.  The sessionId is a
 *   UUIDv4 generated server-side and stored in an HTTP-only cookie.
 *   It is never constructed from user input — callers pass it as an opaque
 *   string.  Cross-session reads are structurally impossible because every
 *   query carries a WHERE sessionId = $input clause.
 *
 * Error policy:
 *   getContext()  — Returns an empty session on any DB error so the pipeline
 *                   can continue as a first-query experience.
 *   updateContext() — Logs and swallows DB errors (non-blocking, async-fired).
 *   clearContext()  — Propagates errors (caller decides how to handle).
 */

const { v4: uuidv4 }        = require('uuid');
const { Session }            = require('./session.model');
const contextResolver        = require('./contextResolver');
const contextUpdater         = require('./contextUpdater');
const sessionSummarizer      = require('./sessionSummarizer');
const { createChildLogger }  = require('../../config/logger');

const logger = createChildLogger('memoryService');

// ---------------------------------------------------------------------------
// Empty session factory
// ---------------------------------------------------------------------------

/**
 * Returns a plain object (NOT a Mongoose document) representing an empty
 * session.  Used as a safe fallback when no session exists yet or when DB
 * reads fail.
 *
 * @param {string} sessionId
 * @returns {object}
 */
const emptySession = (sessionId) => ({
  sessionId,
  diseases:    [],
  drugs:       [],
  entities:    [],
  intents:     [],
  activeIntent: null,
  history:     [],
  summary:     '',
  totalTurns:  0,
  profile:     {},
  mode:        'research',
});

// ---------------------------------------------------------------------------
// getContext
// ---------------------------------------------------------------------------

/**
 * Retrieves the session context for the given sessionId.
 *
 * Returns the full session document (as a plain JS object via .lean())
 * for efficient read access without Mongoose overhead.
 *
 * If no session exists, returns an emptySession() object.
 * If MongoDB is unavailable, returns emptySession() and logs a warning
 * so the system degrades to a first-query experience rather than crashing.
 *
 * @param {string}  sessionId
 * @param {string}  [requestId]
 * @returns {Promise<SessionContext>}
 */
const getContext = async (sessionId, requestId) => {
  if (!sessionId) {
    logger.warn({ requestId }, 'getContext called with no sessionId — returning empty session');
    return emptySession(uuidv4());
  }

  try {
    const session = await Session.findOne({ sessionId }).lean().exec();

    if (!session) {
      logger.debug({ sessionId, requestId }, 'No existing session — returning empty context');
      return emptySession(sessionId);
    }

    logger.debug({
      sessionId,
      totalTurns:  session.totalTurns,
      diseases:    session.diseases?.length,
      drugs:       session.drugs?.length,
      requestId,
    }, 'Session context loaded');

    return session;
  } catch (err) {
    logger.error({ message: err.message, sessionId, requestId }, 'getContext DB read failed — degrading gracefully');
    return emptySession(sessionId);
  }
};

// ---------------------------------------------------------------------------
// resolveQueryWithContext
// ---------------------------------------------------------------------------

/**
 * Enriches the current query using the session's accumulated context.
 *
 * This is the primary intelligence operation of the context engine.
 * It should be called BEFORE queryProcessor so the enriched query goes
 * through NER, intent classification, and expansion with full context.
 *
 * Returns an EnrichedQuery containing:
 *   - original:      The raw query as submitted
 *   - resolved:      After anaphora resolution
 *   - enriched:      After disease/drug/profile injection
 *   - wasEnriched:   Boolean flag
 *   - enrichmentLog: Human-readable list of changes
 *
 * @param {string}  rawQuery
 * @param {object}  session          — From getContext()
 * @param {object}  [currentEntities] — From entityExtractor (optional, improves injection decisions)
 * @param {string}  [requestId]
 * @returns {EnrichedQuery}
 */
const resolveQuery = (rawQuery, session, currentEntities = {}, requestId) => {
  return contextResolver.resolveQueryWithContext(rawQuery, session, currentEntities, requestId);
};

// ---------------------------------------------------------------------------
// updateContext
// ---------------------------------------------------------------------------

/**
 * Persists the results of a completed pipeline turn into the session.
 *
 * Operations performed:
 *   1. Merge new diseases, drugs, entities into the session graph
 *   2. Update intent history and active intent
 *   3. Extract and merge any profile data from the raw query
 *   4. Append the turn to history (with enrichment log)
 *   5. Regenerate the session summary (every N turns or always via template)
 *   6. Upsert to MongoDB (findOneAndUpdate with upsert: true)
 *
 * This function is designed to be called NON-BLOCKING (fire-and-forget)
 * from the orchestrator so it does not add to the user-facing latency.
 * Errors are logged but not propagated.
 *
 * @param {string}  sessionId
 * @param {object}  turnData
 * @param {string}    turnData.rawQuery        — Original user query
 * @param {string}    turnData.resolvedQuery   — After context enrichment
 * @param {string}    turnData.intent          — From intentClassifier
 * @param {object}    turnData.entities        — From entityExtractor
 * @param {boolean}   turnData.wasEnriched
 * @param {string[]}  turnData.enrichmentLog
 * @param {'research'|'patient'} [turnData.mode]
 * @param {string}  [requestId]
 * @returns {Promise<void>}   Non-blocking — caller should not await in the hot path
 */
const updateContext = async (sessionId, turnData, requestId) => {
  if (!sessionId) return;

  try {
    // Load current session for merge computation (use findOne, not cached value,
    // to avoid race conditions in concurrent requests for the same session)
    const current = await Session.findOne({ sessionId }).lean().exec() ?? emptySession(sessionId);

    // Compute the merged update object
    const updates = contextUpdater.buildUpdate(current, turnData, requestId);

    // Regenerate summary based on the updated state
    const updatedSession = { ...current, ...updates };
    const summary = await sessionSummarizer.summarize(updatedSession, requestId);
    updates.summary = summary;

    // Apply mode if provided
    if (turnData.mode) updates.mode = turnData.mode;

    // Upsert — creates the session if this is the first turn
    await Session.findOneAndUpdate(
      { sessionId },
      { $set: updates },
      { upsert: true, new: true, runValidators: true }
    ).exec();

    logger.debug({
      sessionId,
      turnIndex:  updates.totalTurns,
      diseases:   updates.diseases?.length,
      drugs:      updates.drugs?.length,
      requestId,
    }, 'Session context updated');

  } catch (err) {
    logger.error({ message: err.message, sessionId, requestId }, 'updateContext failed — session state not persisted for this turn');
    // Non-blocking — error is logged but not propagated
  }
};

// ---------------------------------------------------------------------------
// updateMode
// ---------------------------------------------------------------------------

/**
 * Updates the session's mode preference (research ↔ patient).
 * Lightweight update — does not touch any other session fields.
 *
 * @param {string}  sessionId
 * @param {'research'|'patient'} mode
 * @param {string}  [requestId]
 * @returns {Promise<void>}
 */
const updateMode = async (sessionId, mode, requestId) => {
  if (!sessionId || !['research', 'patient'].includes(mode)) return;
  try {
    await Session.findOneAndUpdate(
      { sessionId },
      { $set: { mode, expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) } },
      { upsert: true }
    ).exec();
    logger.debug({ sessionId, mode, requestId }, 'Mode preference updated');
  } catch (err) {
    logger.warn({ message: err.message, sessionId, requestId }, 'updateMode failed');
  }
};

// ---------------------------------------------------------------------------
// clearContext
// ---------------------------------------------------------------------------

/**
 * Hard-deletes a session document.
 * Propagates errors — the controller decides how to respond.
 *
 * @param {string}  sessionId
 * @param {string}  [requestId]
 * @returns {Promise<{ deleted: boolean }>}
 */
const clearContext = async (sessionId, requestId) => {
  if (!sessionId) return { deleted: false };

  const result = await Session.deleteOne({ sessionId }).exec();
  const deleted = result.deletedCount > 0;

  logger.info({ sessionId, deleted, requestId }, 'Session context cleared');
  return { deleted };
};

// ---------------------------------------------------------------------------
// getOrCreateSessionId
// ---------------------------------------------------------------------------

/**
 * Generates a new session ID.  Called by the query controller when no
 * sessionId is provided (first-ever request from a client).
 *
 * @returns {string}  UUIDv4
 */
const createSessionId = () => uuidv4();

// ---------------------------------------------------------------------------
// getSessionStats (for /health/detailed and admin UI)
// ---------------------------------------------------------------------------

/**
 * Returns aggregate stats across all active sessions.
 * Non-critical — failures return safe defaults.
 *
 * @returns {Promise<object>}
 */
const getSessionStats = async () => {
  try {
    const total = await Session.countDocuments().exec();
    const activeSince = new Date(Date.now() - 60 * 60 * 1000); // Last hour
    const active = await Session.countDocuments({ updatedAt: { $gte: activeSince } }).exec();
    return { total, active };
  } catch {
    return { total: 0, active: 0 };
  }
};

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  getContext,
  resolveQuery,
  updateContext,
  updateMode,
  clearContext,
  createSessionId,
  getSessionStats,
  emptySession,
};