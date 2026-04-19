'use strict';

const biEncoder      = require('./biEncoder');
const crossEncoder   = require('./crossEncoder');
const hybridScorer   = require('./hybridScorer');
const mmrSelector    = require('./mmrSelector');
const evidenceScorer = require('../evidenceAnalyzer/evidenceScorer');
const embeddingService = require('../embeddingService');
const { INTENT_TYPES } = require('../../config/constants');
const { createChildLogger } = require('../../config/logger');

const logger = createChildLogger('ranker');

// ---------------------------------------------------------------------------
// Intent-based configuration
// ---------------------------------------------------------------------------

/**
 * Intents where ensuring at least one trial in the final top-K is warranted.
 * For these intents, mmrSelector runs in trial-aware mode.
 */
const TRIAL_AWARE_INTENTS = new Set([
  INTENT_TYPES.TRIAL_SEARCH,
  INTENT_TYPES.TREATMENT_OPTIONS,
]);

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Full ranking pipeline: 5 stages in sequence.
 *
 * ┌──────────────────────────────────────────────────────────────────────────┐
 * │  Stage 0  Evidence scoring — attaches _evidenceQualityRaw to each doc   │
 * │           Must run BEFORE hybridScorer which consumes this field.        │
 * │                                                                          │
 * │  Stage 1  Bi-encoder — fast recall filter                                │
 * │           Input:  all preprocessed documents (up to ~300)                │
 * │           Output: top-150 candidates                                     │
 * │           Method: cosine(queryEmb, docEmb) × 0.6 + BM25 × 0.4          │
 * │                                                                          │
 * │  Stage 2  Cross-encoder — precision reranker                             │
 * │           Input:  top-150 from Stage 1                                   │
 * │           Output: top-150 reranked by joint attention score              │
 * │           Method: ms-marco-MiniLM-L-6-v2 logits → sigmoid               │
 * │                                                                          │
 * │  Stage 3  Hybrid scorer — composite signal combination                  │
 * │           Input:  cross-encoder reranked candidates                      │
 * │           Output: all candidates with _hybridScore and _scoreBreakdown   │
 * │           Method: 5-signal weighted sum (see hybridScorer.js)            │
 * │                                                                          │
 * │  Stage 4  MMR selector — diversity-aware top-K selection                │
 * │           Input:  hybrid-scored candidates                               │
 * │           Output: 8 final documents (or k from config)                  │
 * │           Method: λ=0.6 Maximal Marginal Relevance                      │
 * └──────────────────────────────────────────────────────────────────────────┘
 *
 * @param {import('../retriever/normalizer').Document[]} documents
 *   Pre-processed documents from the preprocessor stage.
 * @param {import('../retriever/index').ProcessedQuery}  processedQuery
 *   Enriched query with expanded variants, PICO frame, entities, intent.
 * @param {number}  [k=8]       Final number of documents to return.
 * @param {string}  [requestId]
 * @returns {Promise<import('../retriever/normalizer').Document[]>}
 *   Top-k documents fully annotated with all ranking signals and evidence scores.
 */
const rank = async (documents, processedQuery, k = 8, requestId) => {
  const start = Date.now();

  logger.info({
    inputDocs: documents.length,
    intent:    processedQuery.intent,
    k,
    requestId,
  }, 'Ranking pipeline started');

  if (documents.length === 0) {
    logger.warn({ requestId }, 'Ranker received 0 documents — nothing to rank');
    return [];
  }

  // ── Stage 0: Evidence scoring ─────────────────────────────────────────
  // Run before bi-encoder so _evidenceQualityRaw is available for hybridScorer.
  // Evidence scoring is pure CPU — no async work, very fast (< 5 ms for 300 docs).
  const evidenceScored = evidenceScorer.scoreAll(documents, requestId);

  // ── Stage 1: Bi-encoder (fast candidate selection) ───────────────────
  const candidates = await biEncoder.selectCandidates(
    evidenceScored,
    processedQuery,
    requestId
  );

  if (candidates.length === 0) {
    logger.warn({ requestId }, 'Bi-encoder returned 0 candidates');
    return [];
  }

  // ── Stage 2: Cross-encoder (precision reranking) ─────────────────────
  // Use the primary expanded query as the cross-encoder query string.
  // The primary variant is the most representative; using all 5 would
  // produce inconsistent pair-scoring across candidates.
  const primaryQuery  = processedQuery.expanded?.[0] ?? processedQuery.rawQuery ?? '';
  const reranked      = await crossEncoder.rerank(primaryQuery, candidates, requestId);

  // ── Stage 3: Hybrid scoring ───────────────────────────────────────────
  // Attaches _hybridScore and _scoreBreakdown to each candidate.
  // Evidence quality is already on each doc from Stage 0.
  // PICO alignment (_picoAlignmentScore) is attached by evidenceAnalyzer/picoScorer
  // if that module has run; hybridScorer defaults to 0.5 if absent.
  const hybridScored  = hybridScorer.score(reranked, requestId);

  // ── Stage 4: MMR diversity selection ─────────────────────────────────
  // Embed the query for MMR diversity computation (cached — same embedding
  // as produced in biEncoder; we re-use via the cache, not a second call).
  let queryEmbedding;
  try {
    const queryText    = biEncoder.buildQueryText(processedQuery);
    queryEmbedding     = await embeddingService.embed(queryText, requestId);
  } catch {
    // If embedding service is unavailable, pass null — mmrSelector falls back
    // to relevance-only selection (no diversity penalty applied).
    logger.warn({ requestId }, 'Could not retrieve query embedding for MMR — using relevance-only selection');
    queryEmbedding = null;
  }

  const ensureTrial  = TRIAL_AWARE_INTENTS.has(processedQuery.intent);
  const finalTopK    = mmrSelector.selectWithTrials(
    hybridScored,
    queryEmbedding,
    k,
    mmrSelector.DEFAULT_LAMBDA,
    ensureTrial,
    requestId
  );

  // ── Logging / telemetry ───────────────────────────────────────────────
  const elapsed = Date.now() - start;

  const evidenceDist = { Strong: 0, Moderate: 0, Weak: 0 };
  for (const doc of finalTopK) {
    const level = doc._evidenceLevel ?? 'Weak';
    evidenceDist[level] = (evidenceDist[level] ?? 0) + 1;
  }

  logger.info({
    inputDocs:        documents.length,
    afterBiEncoder:   candidates.length,
    afterCrossEncoder: reranked.length,
    finalSelected:    finalTopK.length,
    evidenceDistribution: evidenceDist,
    topHybridScore:   finalTopK[0]?._hybridScore?.toFixed(4),
    elapsedMs:        elapsed,
    requestId,
  }, 'Ranking pipeline complete');

  return finalTopK;
};

// ---------------------------------------------------------------------------
// Lightweight re-export of sub-module utilities for testing / debugging
// ---------------------------------------------------------------------------

module.exports = {
  rank,
  // Sub-modules exposed for unit tests
  _biEncoder:    biEncoder,
  _crossEncoder: crossEncoder,
  _hybridScorer: hybridScorer,
  _mmrSelector:  mmrSelector,
  _evidenceScorer: evidenceScorer,
};
