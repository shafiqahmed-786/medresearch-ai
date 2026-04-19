'use strict';

/**
 * pipeline/orchestrator.js
 *
 * The single file that wires every module together into a linear pipeline.
 *
 * ┌─────────────────────────────────────────────────────────────────────────┐
 * │  Stage 1  Memory resolve                                                │
 * │           memoryService.resolveQuery()                                  │
 * │           → EnrichedQuery (anaphora + disease injection)                │
 * │                                                                         │
 * │  Stage 2  Query processor                                               │
 * │           queryProcessor.process()                                      │
 * │           → ProcessedQuery (entities, intent, PICO, 5 expanded variants)│
 * │                                                                         │
 * │  Stage 3  Retriever                                                     │
 * │           retriever.fetchAll()                                          │
 * │           → Document[] (PubMed + OpenAlex + ClinicalTrials, deduped)   │
 * │                                                                         │
 * │  Stage 4  Ranker                                                        │
 * │           ranker.rank()                                                 │
 * │           → Document[8] (bi-encoder → cross-encoder → hybrid → MMR)    │
 * │                                                                         │
 * │  Stage 5  LLM generation                                                │
 * │           llmService.generate() or generateStream()                     │
 * │           → FinalResponse (verified, mode-adapted, source-grounded)     │
 * │                                                                         │
 * │  Stage 6  Memory update (non-blocking, after response)                  │
 * │           memoryService.updateContext()                                  │
 * └─────────────────────────────────────────────────────────────────────────┘
 *
 * Error containment:
 *   Each stage is wrapped in runStage(), which times the stage and re-throws
 *   a typed PipelineError so the controller can return the correct HTTP status.
 *
 * Cache:
 *   The cache key is SHA-256(sessionId + enrichedQuery + mode).
 *   Cache hits skip stages 2–5 entirely.  Stage 6 (memory update) still
 *   runs because the user has submitted a new turn regardless of cache.
 */

const crypto              = require('crypto');
const memoryService       = require('../services/memoryService');
const queryProcessor      = require('../services/queryProcessor');
const retriever           = require('../services/retriever');
const ranker              = require('../services/ranker');
const llmService          = require('../services/llmService');
const { STAGES, TOP_K_FINAL } = require('../config/constants');
const { createChildLogger }   = require('../config/logger');

const logger = createChildLogger('orchestrator');

// ---------------------------------------------------------------------------
// Pipeline error type
// ---------------------------------------------------------------------------

class PipelineError extends Error {
  constructor(stage, cause) {
    super(`Pipeline failed at stage "${stage}": ${cause.message}`);
    this.stage  = stage;
    this.cause  = cause;
    this.code   = cause.code ?? 'PIPELINE_ERROR';
  }
}

// ---------------------------------------------------------------------------
// Stage runner (timing + error wrapping)
// ---------------------------------------------------------------------------

/**
 * Executes one pipeline stage, records its duration, and wraps errors.
 *
 * @template T
 * @param {string}       stageName
 * @param {() => Promise<T>} fn
 * @param {object}       timing    — Mutated in place: { [stageName]: ms }
 * @returns {Promise<T>}
 */
const runStage = async (stageName, fn, timing) => {
  const start = Date.now();
  try {
    const result   = await fn();
    timing[stageName] = Date.now() - start;
    return result;
  } catch (err) {
    timing[stageName] = Date.now() - start;
    throw new PipelineError(stageName, err);
  }
};

// ---------------------------------------------------------------------------
// Simple in-process LRU cache (30-minute TTL, 200-entry cap)
// ---------------------------------------------------------------------------

const CACHE_TTL_MS  = 30 * 60 * 1000;
const CACHE_MAX     = 200;

class LRUCache {
  constructor(max) {
    this._max   = max;
    this._map   = new Map(); // key → { value, expiresAt }
  }

  get(key) {
    const entry = this._map.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) { this._map.delete(key); return null; }
    // Refresh LRU order
    this._map.delete(key);
    this._map.set(key, entry);
    return entry.value;
  }

  set(key, value) {
    if (this._map.size >= this._max) {
      // Evict oldest
      this._map.delete(this._map.keys().next().value);
    }
    this._map.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  }

  delete(key) { this._map.delete(key); }
}

const cache = new LRUCache(CACHE_MAX);

/**
 * Builds the pipeline cache key.
 * Session-scoped so different users never collide.
 * Mode-scoped so research/patient produce different cached responses.
 *
 * @param {string} sessionId
 * @param {string} enrichedQuery
 * @param {string} mode
 * @returns {string}  12-char hex prefix of SHA-256
 */
const cacheKey = (sessionId, enrichedQuery, mode) =>
  crypto
    .createHash('sha256')
    .update(`${sessionId}:${enrichedQuery.toLowerCase().trim()}:${mode}`)
    .digest('hex')
    .slice(0, 24);

// ---------------------------------------------------------------------------
// Main blocking pipeline
// ---------------------------------------------------------------------------

/**
 * Runs the complete 6-stage pipeline and returns a FinalResponse.
 *
 * @param {object}  params
 * @param {string}  params.rawQuery
 * @param {string}  params.sessionId
 * @param {'research'|'patient'} params.mode
 * @param {string}  [params.requestId]
 * @returns {Promise<PipelineResult>}
 */
const run = async ({ rawQuery, sessionId, mode = 'research', requestId }) => {
  const pipelineStart = Date.now();
  const timing        = {};

  logger.info({ sessionId, mode, queryLength: rawQuery?.length, requestId }, 'Pipeline started');

  // ── Stage 1: Memory resolution ───────────────────────────────────────
  const session = await runStage(STAGES.MEMORY_RESOLVE, async () => {
    return memoryService.getContext(sessionId, requestId);
  }, timing);

  // Quick entity peek for injection decisions (no full NER — just regex)
  // This avoids a circular dependency between memoryService and queryProcessor
  const shallowEntities = shallowEntityPeek(rawQuery);

  const enrichedResult = memoryService.resolveQuery(rawQuery, session, shallowEntities, requestId);
  const queryForProcessing = enrichedResult.enriched;

  // ── Cache check ─────────────────────────────────────────────────────
  const ck = cacheKey(sessionId, queryForProcessing, mode);
  const cached = cache.get(ck);
  if (cached) {
    logger.info({ sessionId, requestId }, 'Pipeline cache hit — skipping stages 2–5');

    // Memory update still runs for the new turn
    fireMemoryUpdate(sessionId, {
      rawQuery,
      resolvedQuery: queryForProcessing,
      intent:        cached.processedQuery?.intent ?? 'TREATMENT_OPTIONS',
      entities:      cached.processedQuery?.entities ?? {},
      wasEnriched:   enrichedResult.wasEnriched,
      enrichmentLog: enrichedResult.enrichmentLog,
      mode,
    }, requestId);

    return { ...cached, _cacheHit: true, _timing: timing };
  }

  // ── Stage 2: Query processor ─────────────────────────────────────────
  const processedQuery = await runStage(STAGES.QUERY_PROCESS, async () => {
    return queryProcessor.process(queryForProcessing, session, requestId);
  }, timing);

  // ── Stage 3: Retriever ───────────────────────────────────────────────
  const rawDocuments = await runStage(STAGES.RETRIEVE, async () => {
    const patientProfile = session.profile ?? {};
    return retriever.fetchAll(processedQuery, patientProfile, requestId);
  }, timing);

  if (rawDocuments.length === 0) {
    logger.warn({ requestId }, 'Retriever returned 0 documents');
    // Still continue — llmService handles insufficient evidence gracefully
  }

  // ── Stage 4: Ranker ──────────────────────────────────────────────────
  const rankedDocuments = await runStage(STAGES.RANK, async () => {
    return ranker.rank(rawDocuments, processedQuery, TOP_K_FINAL, requestId);
  }, timing);

  // ── Stage 5: LLM generation ──────────────────────────────────────────
  const response = await runStage(STAGES.LLM_GENERATE, async () => {
    return llmService.generate({
      processedQuery,
      rankedDocs:    rankedDocuments,   // ONLY ranked results — no raw docs
      conflictReport: { hasConflict: false }, // populated by evidenceAnalyzer when integrated
      session,
      mode,
      requestId,
    });
  }, timing);

  // ── Stage 6: Memory update (non-blocking) ───────────────────────────
  fireMemoryUpdate(sessionId, {
    rawQuery,
    resolvedQuery: queryForProcessing,
    intent:        processedQuery.intent,
    entities:      processedQuery.entities,
    wasEnriched:   enrichedResult.wasEnriched,
    enrichmentLog: enrichedResult.enrichmentLog,
    mode,
  }, requestId);

  // ── Assemble final result ────────────────────────────────────────────
  const totalMs = Date.now() - pipelineStart;

  const result = {
    ...response,
    _sessionId:     sessionId,
    _requestId:     requestId,
    _enrichmentLog: enrichedResult.wasEnriched ? enrichedResult.enrichmentLog : [],
    _timing:        { ...timing, total: totalMs },
    _docCounts: {
      retrieved: rawDocuments.length,
      ranked:    rankedDocuments.length,
    },
    processedQuery: {
      intent:           processedQuery.intent,
      intentConfidence: processedQuery.intentConfidence,
      entities:         processedQuery.entities,
      pico:             processedQuery.pico,
      expanded:         processedQuery.expanded,
    },
  };

  // Cache the result
  result.processedQuery = processedQuery; // full object for cache re-use
  cache.set(ck, result);
  result.processedQuery = { // slim version for API response
    intent:           processedQuery.intent,
    intentConfidence: processedQuery.intentConfidence,
    entities:         processedQuery.entities,
    pico:             processedQuery.pico,
    expanded:         processedQuery.expanded,
  };

  logger.info({
    sessionId,
    totalMs,
    stages:   timing,
    docCounts: result._docCounts,
    requestId,
  }, 'Pipeline complete');

  return result;
};

// ---------------------------------------------------------------------------
// Streaming pipeline
// ---------------------------------------------------------------------------

/**
 * Runs the pipeline with SSE streaming for the LLM generation stage.
 * Stages 1–4 run normally; Stage 5 writes tokens to the SSE stream.
 *
 * @param {object}                     params   — Same as run()
 * @param {import('express').Response} res
 * @param {import('express').Request}  req
 * @returns {Promise<void>}
 */
const runStream = async ({ rawQuery, sessionId, mode = 'research', requestId }, res, req) => {
  const timing = {};

  logger.info({ sessionId, mode, requestId }, 'Streaming pipeline started');

  try {
    // Stages 1–4 (identical to blocking path)
    const session = await runStage(STAGES.MEMORY_RESOLVE, () =>
      memoryService.getContext(sessionId, requestId), timing);

    const shallowEntities  = shallowEntityPeek(rawQuery);
    const enrichedResult   = memoryService.resolveQuery(rawQuery, session, shallowEntities, requestId);
    const queryForProcessing = enrichedResult.enriched;

    const processedQuery = await runStage(STAGES.QUERY_PROCESS, () =>
      queryProcessor.process(queryForProcessing, session, requestId), timing);

    const rawDocuments = await runStage(STAGES.RETRIEVE, () =>
      retriever.fetchAll(processedQuery, session.profile ?? {}, requestId), timing);

    const rankedDocuments = await runStage(STAGES.RANK, () =>
      ranker.rank(rawDocuments, processedQuery, TOP_K_FINAL, requestId), timing);

    // Stage 5: streaming — tokens flow directly to SSE
    await llmService.generateStream(
      {
        processedQuery,
        rankedDocs:    rankedDocuments,
        conflictReport: { hasConflict: false },
        session,
        mode,
        requestId,
      },
      res,
      req
    );

    // Stage 6: memory update (non-blocking)
    fireMemoryUpdate(sessionId, {
      rawQuery,
      resolvedQuery: queryForProcessing,
      intent:        processedQuery.intent,
      entities:      processedQuery.entities,
      wasEnriched:   enrichedResult.wasEnriched,
      enrichmentLog: enrichedResult.enrichmentLog,
      mode,
    }, requestId);

  } catch (err) {
    logger.error({ message: err.message, stage: err.stage, requestId }, 'Streaming pipeline error');
    // If headers not yet sent, fall through to Express error handler
    if (!res.headersSent) throw err;
    // Otherwise write an SSE error event
    try {
      res.write(`event: error\ndata: ${JSON.stringify({ code: err.code ?? 'PIPELINE_ERROR', message: err.message })}\n\n`);
      res.write(`event: done\ndata: {}\n\n`);
      res.end();
    } catch { /* connection gone */ }
  }
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Fires a non-blocking memory update.
 * The pipeline response has already been sent before this runs.
 * Errors are caught and logged — never propagated.
 *
 * @param {string} sessionId
 * @param {object} turnData
 * @param {string} [requestId]
 */
const fireMemoryUpdate = (sessionId, turnData, requestId) => {
  // setImmediate defers to the next event loop tick, after the response is sent
  setImmediate(() => {
    memoryService.updateContext(sessionId, turnData, requestId).catch((err) => {
      logger.error({ message: err.message, sessionId, requestId }, 'Non-blocking memory update failed');
    });
  });
};

/**
 * Lightweight entity detection without a full NER call.
 * Used only for injection decisions in contextResolver (not for retrieval).
 * False negatives are acceptable — the full queryProcessor runs next.
 *
 * @param {string} query
 * @returns {{ diseases: string[], drugs: string[] }}
 */
const shallowEntityPeek = (query) => {
  const lq = (query ?? '').toLowerCase();
  // Simple heuristic: look for known abbreviations and common disease names
  const COMMON_DISEASES = ['cancer', 'tumor', 'carcinoma', 'nsclc', 'sclc', 'diabetes',
    'alzheimer', 'parkinson', 'copd', 'asthma', 'hypertension', 'leukemia', 'lymphoma'];
  const DRUG_SUFFIXES   = ['mab', 'nib', 'lib', 'parin', 'statin', 'sartan'];

  const diseases = COMMON_DISEASES.filter((d) => lq.includes(d));
  const drugs    = DRUG_SUFFIXES
    .map((s) => { const m = lq.match(new RegExp(`\\b\\w+${s}\\b`, 'i')); return m ? m[0] : null; })
    .filter(Boolean);

  return { diseases, drugs };
};

module.exports = { run, runStream, PipelineError, cache };