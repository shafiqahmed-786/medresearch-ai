'use strict';

const pubmedClient         = require('./pubmedClient');
const openAlexClient       = require('./openAlexClient');
const clinicalTrialsClient = require('./clinicalTrialsClient');
const { calculateDepth }   = require('./adaptiveDepth');
const { createChildLogger } = require('../../config/logger');

const logger = createChildLogger('retriever');

// ---------------------------------------------------------------------------
// Deduplication
// ---------------------------------------------------------------------------

/**
 * Minimum trigram Jaccard similarity to treat two titles as the same paper.
 * Lowering this catches more duplicates but risks false positives.
 */
const TITLE_DEDUP_THRESHOLD = 0.85;

/**
 * Generates a set of character trigrams from a string.
 * @param {string} str
 * @returns {Set<string>}
 */
const trigrams = (str) => {
  const s   = str.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
  const set = new Set();
  for (let i = 0; i < s.length - 2; i++) {
    set.add(s.slice(i, i + 3));
  }
  return set;
};

/**
 * Jaccard similarity between two sets.
 * @param {Set<string>} a
 * @param {Set<string>} b
 * @returns {number}
 */
const jaccard = (a, b) => {
  if (a.size === 0 && b.size === 0) return 1;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection++;
  }
  return intersection / (a.size + b.size - intersection);
};

/**
 * Deduplicates documents across sources using a two-pass strategy:
 *
 * Pass 1 — Exact DOI match (O(n) using Map)
 * Pass 2 — Fuzzy title similarity via trigram Jaccard (O(n²) but n ≤ 300)
 *
 * When duplicates are found, we keep the document with the richer profile:
 * one that has a PMCID (full text available), more citation data, or a
 * more informative abstract.
 *
 * @param {import('./normalizer').Document[]} documents
 * @returns {import('./normalizer').Document[]}
 */
const deduplicate = (documents) => {
  // Pass 1: DOI deduplication
  const doiMap = new Map(); // doi → index in `unique`
  const unique  = [];

  for (const doc of documents) {
    if (doc.doi) {
      const existing = doiMap.get(doc.doi);
      if (existing !== undefined) {
        // Keep the richer of the two
        if (richness(doc) > richness(unique[existing])) {
          unique[existing] = doc;
        }
        continue; // Skip this duplicate
      }
      doiMap.set(doc.doi, unique.length);
    }
    unique.push(doc);
  }

  // Pass 2: Title similarity deduplication
  // Pre-compute trigrams to avoid repeating work in the inner loop
  const titleTrigrams = unique.map((d) => trigrams(d.title));
  const kept          = new Array(unique.length).fill(true);

  for (let i = 0; i < unique.length; i++) {
    if (!kept[i]) continue;
    for (let j = i + 1; j < unique.length; j++) {
      if (!kept[j]) continue;
      if (unique[i].docType !== unique[j].docType) continue; // Never conflate article with trial

      const sim = jaccard(titleTrigrams[i], titleTrigrams[j]);
      if (sim >= TITLE_DEDUP_THRESHOLD) {
        // Mark the less rich document as a duplicate
        if (richness(unique[i]) >= richness(unique[j])) {
          kept[j] = false;
        } else {
          kept[i] = false;
          break; // No need to compare i further
        }
      }
    }
  }

  return unique.filter((_, i) => kept[i]);
};

/**
 * Computes a richness score for a document used to resolve deduplication ties.
 * Higher = more information available.
 * @param {import('./normalizer').Document} doc
 * @returns {number}
 */
const richness = (doc) => {
  let score = 0;
  if (doc.pmcid)                    score += 10; // Full text available
  if (doc.abstract.length > 200)    score += 5;
  if (doc.citationCount > 0)        score += 3;
  if (doc.doi)                      score += 2;
  if (doc.meshTerms.length > 0)     score += 2;
  if (doc.authors.length > 0)       score += 1;
  return score;
};

// ---------------------------------------------------------------------------
// Source tagging
// ---------------------------------------------------------------------------

/**
 * Adds a _sourcePriority field that downstream scorers can use as a
 * credibility signal when citation data is absent.
 * PubMed (peer-reviewed index) > OpenAlex (aggregate) > ClinicalTrials (registry)
 *
 * @param {import('./normalizer').Document[]} documents
 * @returns {import('./normalizer').Document[]}
 */
const tagSourcePriority = (documents) => {
  const PRIORITY = { pubmed: 1.0, openAlex: 0.9, clinicalTrials: 0.75 };
  return documents.map((doc) => ({
    ...doc,
    _sourcePriority: PRIORITY[doc.source] ?? 0.5,
  }));
};

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * @typedef {object} ProcessedQuery
 * @property {string[]} expanded    — 5 query variants from queryExpander
 * @property {string[]} [meshTerms] — MeSH synonyms from umlsNormalizer
 * @property {object}   entities    — Extracted entities
 * @property {string[]} entities.diseases
 * @property {string[]} entities.drugs
 * @property {string[]} [entities.conceptIds] — UMLS CUIs
 * @property {string}   intent
 * @property {object}   pico
 * @property {string|null} pico.comparator
 */

/**
 * Orchestrates parallel retrieval from all three sources.
 *
 * Design decisions:
 *  - Promise.allSettled: a single-source failure never aborts the pipeline.
 *    PubMed outages are common enough that this matters in production.
 *  - Adaptive depth: simpler queries get fewer results to reduce latency.
 *  - Citation enrichment via OpenAlex runs after deduplication so we only
 *    enrich documents we're actually going to keep.
 *  - Source priority tagging happens last so it's always present downstream.
 *
 * @param {ProcessedQuery}  processedQuery
 * @param {object}          [patientProfile]  — From session context graph
 * @param {string}          [requestId]
 * @returns {Promise<import('./normalizer').Document[]>}
 */
const fetchAll = async (processedQuery, patientProfile = {}, requestId) => {
  const startTime = Date.now();

  // 1. Compute per-source fetch depths from query complexity
  const depth = calculateDepth(processedQuery);
  logger.info(
    { depths: depth, intent: processedQuery.intent, requestId },
    'Starting parallel retrieval'
  );

  // 2. Fire all three sources concurrently
  const [pubmedResult, openAlexResult, trialsResult] = await Promise.allSettled([
    pubmedClient.fetch(processedQuery, depth.pubmed, requestId),
    openAlexClient.fetch(processedQuery, depth.openAlex, requestId),
    clinicalTrialsClient.fetch(processedQuery, patientProfile, depth.trials, requestId),
  ]);

  // 3. Collect results, logging failures without aborting
  const pubmedDocs   = extractSettled(pubmedResult,    'pubmed',         requestId);
  const openAlexDocs = extractSettled(openAlexResult,  'openAlex',       requestId);
  const trialsDocs   = extractSettled(trialsResult,    'clinicalTrials', requestId);

  logger.info(
    {
      pubmed:        pubmedDocs.length,
      openAlex:      openAlexDocs.length,
      clinicalTrials: trialsDocs.length,
      requestId,
    },
    'Raw retrieval counts before deduplication'
  );

  // 4. Merge all documents
  const merged = [...pubmedDocs, ...openAlexDocs, ...trialsDocs];

  if (merged.length === 0) {
    logger.warn({ requestId }, 'All retrieval sources returned 0 results');
    return [];
  }

  // 5. Deduplicate across sources
  const deduplicated = deduplicate(merged);
  const dupeCount    = merged.length - deduplicated.length;

  logger.info(
    { before: merged.length, after: deduplicated.length, duplicatesRemoved: dupeCount, requestId },
    'Deduplication complete'
  );

  // 6. Enrich PubMed docs with OpenAlex citation counts where missing
  // Only enrich article-type documents (not trials)
  const articles       = deduplicated.filter((d) => d.docType === 'article');
  const trials         = deduplicated.filter((d) => d.docType === 'trial');
  const enrichedArticles = await openAlexClient.enrichCitations(articles, requestId);

  // 7. Tag source priority for use as a credibility signal in hybridScorer
  const tagged = tagSourcePriority([...enrichedArticles, ...trials]);

  const elapsed = Date.now() - startTime;
  logger.info(
    { total: tagged.length, elapsedMs: elapsed, requestId },
    'Retrieval pipeline complete'
  );

  return tagged;
};

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

/**
 * Unwraps a Promise.allSettled result.  On rejection, logs the error and
 * returns an empty array so the rest of the pipeline can continue.
 *
 * @param {PromiseSettledResult<any>} settled
 * @param {string} sourceName
 * @param {string} [requestId]
 * @returns {import('./normalizer').Document[]}
 */
const extractSettled = (settled, sourceName, requestId) => {
  if (settled.status === 'fulfilled') {
    return settled.value ?? [];
  }
  logger.error(
    {
      source:  sourceName,
      message: settled.reason?.message ?? String(settled.reason),
      stack:   settled.reason?.stack,
      requestId,
    },
    `${sourceName} retrieval failed — continuing with remaining sources`
  );
  return [];
};

module.exports = { fetchAll, deduplicate, tagSourcePriority };
