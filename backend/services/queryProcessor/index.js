'use strict';

/**
 * queryProcessor/index.js
 *
 * Entry point for the query intelligence stage.
 *
 * Pipeline:
 *   rawQuery + session
 *       │
 *       ▼ (1) resolveReferences  — anaphora resolution (from memoryService)
 *       │     "it" → "erlotinib", "that trial" → "NCT04123456"
 *       │
 *       ▼ (2) sanitize           — strip injection attempts, normalise whitespace
 *       │
 *       ▼ (3) entityExtractor    — NER: diseases, drugs, genes, anatomy, symptoms
 *       │
 *       ▼ (4) intentClassifier   — 7-class intent + secondary + confidence
 *       │
 *       ▼ (5) picoExtractor      — Population/Intervention/Comparator/Outcome
 *       │
 *       ▼ (6) queryExpander      — 3-5 semantically distinct query variants
 *       │
 *       ▼ (7) assemble           — merge into ProcessedQuery object
 *       │
 *       ▼
 *   ProcessedQuery (passed to retriever, ranker, evidenceAnalyzer, llmService)
 *
 * All errors are caught per-stage.  A failing stage produces a safe default
 * and logs a warning — the pipeline never halts due to a sub-module failure.
 */

const entityExtractor  = require('./entityExtractor');
const intentClassifier = require('./intentClassifier');
const picoExtractor    = require('./picoExtractor');
const queryExpander    = require('./queryExpander');
const { createChildLogger } = require('../../config/logger');
const { INTENT_TYPES }      = require('../../config/constants');

const logger = createChildLogger('queryProcessor');

// ---------------------------------------------------------------------------
// Query sanitisation
// ---------------------------------------------------------------------------

/** Maximum query length we process — truncate beyond this to prevent abuse. */
const MAX_QUERY_LENGTH = 1_000;

/**
 * Cleans and validates the raw query string.
 *
 * Handles:
 *   - Excessively long queries (truncate)
 *   - Null / undefined input (throw — caller must provide a string)
 *   - Multiple whitespace sequences (collapse to single space)
 *   - Prompt injection attempts: strings containing LLM instruction patterns
 *     are stripped of those patterns, not rejected, so the medical content
 *     (if any) is still processed.
 *   - Unicode normalisation (NFC)
 *
 * @param {*} rawQuery
 * @returns {string}  Cleaned query string
 * @throws  {Error}   If rawQuery is not a string or is empty after cleaning
 */
const sanitize = (rawQuery) => {
  if (typeof rawQuery !== 'string') {
    throw new TypeError(`queryProcessor.sanitize: expected string, got ${typeof rawQuery}`);
  }

  // Normalise unicode
  let q = rawQuery.normalize('NFC');

  // Strip common prompt-injection patterns (system-role markers, JSON wrappers)
  q = q
    .replace(/^\s*<\/?(?:system|user|assistant|instruction)[^>]*>/gim, '')
    .replace(/^\s*\[(?:INST|SYSTEM|SYS)\]/gim, '')
    .replace(/^\s*###\s*(?:system|instruction|prompt):/gim, '');

  // Collapse whitespace
  q = q.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();

  if (q.length === 0) {
    throw new Error('queryProcessor.sanitize: query is empty after cleaning');
  }

  if (q.length > MAX_QUERY_LENGTH) {
    logger.warn({ originalLength: q.length }, `Query truncated to ${MAX_QUERY_LENGTH} chars`);
    // Truncate at the last word boundary before the limit
    q = q.slice(0, MAX_QUERY_LENGTH).replace(/\s\S+$/, '');
  }

  return q;
};

// ---------------------------------------------------------------------------
// Safe wrappers for each sub-module
// ---------------------------------------------------------------------------

/**
 * Runs a sub-module function.  On error, logs a warning and returns a
 * provided default value.  This keeps the orchestrator clean and ensures
 * partial failures degrade gracefully rather than aborting the pipeline.
 *
 * @template T
 * @param {() => Promise<T>}  fn
 * @param {T}                 defaultValue
 * @param {string}            stageName
 * @param {string}            [requestId]
 * @returns {Promise<T>}
 */
const safe = async (fn, defaultValue, stageName, requestId) => {
  try {
    return await fn();
  } catch (err) {
    logger.warn(
      { stage: stageName, message: err.message, stack: err.stack?.split('\n')[1], requestId },
      `queryProcessor: stage "${stageName}" failed — using default`
    );
    return defaultValue;
  }
};

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * @typedef {object} ProcessedQuery
 *
 * The canonical query intelligence object produced by this module.
 * Every downstream module (retriever, ranker, evidenceAnalyzer, llmService,
 * promptBuilder) receives this object — it is the API boundary of the
 * query processing stage.
 *
 * @property {string}   rawQuery        — Original input (post-sanitise)
 * @property {string}   cleanQuery      — Sanitised query text
 * @property {EntitySet} entities       — NER results
 * @property {string}   intent          — Primary intent (INTENT_TYPES constant)
 * @property {string|null} secondaryIntent
 * @property {number}   intentConfidence — 0–1
 * @property {PICOFrame} pico           — PICO extraction result
 * @property {string[]} expanded        — 3–5 query variants for retrieval
 * @property {string[]} meshTerms       — MeSH synonyms from umlsNormalizer (if available)
 * @property {object}   [profile]       — Patient profile from session (passed through)
 * @property {object}   [memory]        — Session context (passed through)
 * @property {object}   _meta           — Timing and diagnostic metadata
 */

/**
 * Processes a raw query through all intelligence stages.
 *
 * @param {string}  rawQuery
 * @param {object}  [session]   — Full session object from memoryService
 * @param {string}  [requestId]
 * @returns {Promise<ProcessedQuery>}
 * @throws {TypeError|Error} if rawQuery is not a non-empty string
 */
const process = async (rawQuery, session = {}, requestId) => {
  const start = Date.now();

  logger.info({ queryLength: rawQuery?.length, requestId }, 'Query processing started');

  // ── Step 1: Sanitise ──────────────────────────────────────────────────
  // This is the only step allowed to throw — an invalid query cannot proceed.
  const cleanQuery = sanitize(rawQuery);

  // ── Step 2: Anaphora resolution ───────────────────────────────────────
  // If the session has recent entities, resolve pronouns and demonstratives.
  // This is a lightweight operation that runs before NER so the enriched
  // string produces better entity extraction.
  const resolvedQuery = await safe(
    () => resolveReferences(cleanQuery, session),
    cleanQuery,
    'referenceResolver',
    requestId
  );

  // ── Step 3: Entity extraction ─────────────────────────────────────────
  const entities = await safe(
    () => entityExtractor.extract(resolvedQuery, requestId),
    { diseases: [], drugs: [], genes: [], anatomy: [], symptoms: [], rawSpans: [] },
    'entityExtractor',
    requestId
  );

  // Merge session context entities — carry forward known conditions / drugs
  // from prior turns so follow-up queries benefit from prior NER results.
  const mergedEntities = mergeSessionEntities(entities, session);

  // ── Step 4: Intent classification ─────────────────────────────────────
  const intentResult = await safe(
    () => intentClassifier.classify(resolvedQuery, mergedEntities, requestId),
    { primary: INTENT_TYPES.TREATMENT_OPTIONS, secondary: null, ranked: [], confidence: 0 },
    'intentClassifier',
    requestId
  );

  // ── Step 5: PICO extraction ───────────────────────────────────────────
  const pico = await safe(
    () => picoExtractor.extractPICO(resolvedQuery, mergedEntities, intentResult.primary, requestId),
    { population: null, intervention: null, comparator: null, outcome: null },
    'picoExtractor',
    requestId
  );

  // ── Step 6: Query expansion ───────────────────────────────────────────
  // Builds the partial ProcessedQuery needed by expand() before the full
  // object exists — expand() only needs entities, intent, pico, and profile.
  const partialPQ = {
    rawQuery:   resolvedQuery,
    entities:   mergedEntities,
    intent:     intentResult.primary,
    pico,
    profile:    session?.demographics ?? {},
  };

  const expanded = await safe(
    () => queryExpander.expand(partialPQ, requestId),
    [resolvedQuery],
    'queryExpander',
    requestId
  );

  // Guarantee at least one expanded query
  const safeExpanded = expanded.length > 0 ? expanded : [resolvedQuery];

  // ── Step 7: MeSH terms from UMLS normaliser ───────────────────────────
  // This is an optional enrichment — retriever uses meshTerms for PubMed
  // MeSH field tags.  Absent if the UMLS sidecar is unavailable.
  const meshTerms = await safe(
    () => extractMeshTerms(mergedEntities, requestId),
    [],
    'meshTermExtractor',
    requestId
  );

  // ── Assemble ProcessedQuery ───────────────────────────────────────────
  const elapsed = Date.now() - start;

  /** @type {ProcessedQuery} */
  const processedQuery = {
    rawQuery:          cleanQuery,
    cleanQuery:        resolvedQuery,
    entities:          mergedEntities,
    intent:            intentResult.primary,
    secondaryIntent:   intentResult.secondary,
    intentConfidence:  intentResult.confidence,
    pico,
    expanded:          safeExpanded,
    meshTerms,
    profile:           session?.demographics ?? {},
    memory: {
      sessionId:       session?.userId,
      priorDiseases:   session?.conditions?.map((c) => c.name) ?? [],
      priorDrugs:      session?.treatmentHistory?.map((t) => t.drug) ?? [],
      sessionSummary:  session?.summary ?? '',
    },
    _meta: {
      elapsedMs:       elapsed,
      sanitisedLength: cleanQuery.length,
      resolvedLength:  resolvedQuery.length,
      entityCounts: {
        diseases: mergedEntities.diseases.length,
        drugs:    mergedEntities.drugs.length,
        genes:    mergedEntities.genes.length,
      },
      expandedCount:   safeExpanded.length,
      requestId,
    },
  };

  logger.info({
    intent:         processedQuery.intent,
    intentConf:     processedQuery.intentConfidence.toFixed(2),
    entities:       processedQuery._meta.entityCounts,
    expandedCount:  processedQuery.expandedCount,
    elapsedMs:      elapsed,
    requestId,
  }, 'Query processing complete');

  return processedQuery;
};

// ---------------------------------------------------------------------------
// Helper: anaphora / reference resolution
// ---------------------------------------------------------------------------

/**
 * Resolves pronoun and demonstrative references in the query using the
 * session's most recently mentioned entities.
 *
 * Patterns resolved:
 *   "it", "this drug", "that medication"  → most recent drug
 *   "this disease", "the condition"       → most recent disease
 *   "this study", "the trial", "it"       → most recent trial / study
 *   "this treatment"                      → most recent drug or treatment
 *
 * If no session entities exist, the original query is returned unchanged.
 *
 * @param {string} query
 * @param {object} session
 * @returns {Promise<string>}
 */
const resolveReferences = async (query, session) => {
  if (!session?.conditions?.length && !session?.treatmentHistory?.length) {
    return query; // No session context to resolve against
  }

  const recentDisease = session.conditions?.[session.conditions.length - 1]?.name;
  const recentDrug    = session.treatmentHistory?.[session.treatmentHistory.length - 1]?.drug;

  let resolved = query;

  // Drug references
  if (recentDrug) {
    resolved = resolved
      .replace(/\bthis drug\b/gi, recentDrug)
      .replace(/\bthat drug\b/gi, recentDrug)
      .replace(/\bthis medication\b/gi, recentDrug)
      .replace(/\bthis treatment\b/gi, recentDrug)
      .replace(/\bthe medication\b/gi, recentDrug);
  }

  // Disease references
  if (recentDisease) {
    resolved = resolved
      .replace(/\bthis disease\b/gi, recentDisease)
      .replace(/\bthe condition\b/gi, recentDisease)
      .replace(/\bthis condition\b/gi, recentDisease)
      .replace(/\bthis illness\b/gi, recentDisease);
  }

  // Generic "it" → most recent entity (drug preferred over disease)
  const recentEntity = recentDrug ?? recentDisease;
  if (recentEntity && /\bit\b/i.test(resolved)) {
    // Only resolve "it" if the query has no other entity mentions
    // (to avoid over-resolving in queries like "how does erlotinib work for it")
    const hasOtherEntity = entityExtractor.DISEASE_VOCAB
      .concat(entityExtractor.DRUG_VOCAB)
      .some((e) => resolved.toLowerCase().includes(e));

    if (!hasOtherEntity) {
      resolved = resolved.replace(/\bit\b/gi, recentEntity);
    }
  }

  if (resolved !== query) {
    logger.debug({ original: query, resolved }, 'Reference resolution applied');
  }

  return resolved;
};

// ---------------------------------------------------------------------------
// Helper: merge session entities into current extraction results
// ---------------------------------------------------------------------------

/**
 * Merges entities known from the session context graph into the freshly
 * extracted entity set.  This ensures follow-up queries ("what are the
 * side effects?") inherit the disease and drug from earlier turns.
 *
 * Session entities are appended at the end (not prepended) to ensure
 * the freshly extracted entities — more specific to the current question —
 * take priority in all downstream operations that use array order.
 *
 * Deduplication is by lowercase string equality.
 *
 * @param {EntitySet} extracted  — From entityExtractor
 * @param {object}    session    — From memoryService
 * @returns {EntitySet}
 */
const mergeSessionEntities = (extracted, session) => {
  const sessionDiseases = (session?.conditions ?? []).map((c) => c.name?.toLowerCase()).filter(Boolean);
  const sessionDrugs    = (session?.treatmentHistory ?? []).map((t) => t.drug?.toLowerCase()).filter(Boolean);

  const mergedDiseases = [...new Set([
    ...extracted.diseases,
    ...sessionDiseases.filter((d) => !extracted.diseases.map((e) => e.toLowerCase()).includes(d)),
  ])];

  const mergedDrugs = [...new Set([
    ...extracted.drugs,
    ...sessionDrugs.filter((d) => !extracted.drugs.map((e) => e.toLowerCase()).includes(d)),
  ])];

  return {
    ...extracted,
    diseases: mergedDiseases,
    drugs:    mergedDrugs,
  };
};

// ---------------------------------------------------------------------------
// Helper: extract MeSH terms from UMLS sidecar (optional enrichment)
// ---------------------------------------------------------------------------

/**
 * Fetches MeSH synonym sets for each disease entity from the UMLS sidecar.
 * Used by pubmedClient to build MeSH-tagged field search queries.
 *
 * Returns an empty array on any failure — MeSH enrichment is optional.
 *
 * @param {EntitySet} entities
 * @param {string}    [requestId]
 * @returns {Promise<string[]>}
 */
const extractMeshTerms = async (entities, requestId) => {
  if (entities.diseases.length === 0) return [];

  // Lazy-require to avoid circular dependency — umlsNormalizer is not always present
  let normalizer;
  try {
    normalizer = require('./umlsNormalizer');
  } catch {
    return []; // Module not available (sidecar not configured)
  }

  const result = await normalizer.normalize(entities, requestId);
  return result?.synonymExpansions ?? [];
};

// ---------------------------------------------------------------------------
// Module exports
// ---------------------------------------------------------------------------

module.exports = {
  process,
  sanitize,
  resolveReferences,
  mergeSessionEntities,
};
