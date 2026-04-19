'use strict';

const axios  = require('axios');
const { withRetry, sleep } = require('../../utils/apiRetry');
const { normalize }        = require('./normalizer');
const { createChildLogger } = require('../../config/logger');

const logger = createChildLogger('pubmedClient');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const BASE_URL   = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils';
const PMC_OA_URL = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi';

/**
 * NCBI enforces:
 *   - Without API key: 3 requests/sec
 *   - With API key:   10 requests/sec
 * We add a conservative buffer to avoid 429s under load.
 * Set NCBI_API_KEY in .env for higher throughput in production.
 */
const REQUESTS_PER_SECOND = process.env.NCBI_API_KEY ? 9 : 2;
const MIN_REQUEST_INTERVAL_MS = Math.ceil(1000 / REQUESTS_PER_SECOND);

/** Maximum UIDs the NCBI efetch endpoint accepts in a single batch. */
const EFETCH_BATCH_SIZE = 200;

/** Maximum results per esearch call (NCBI hard cap). */
const ESEARCH_RETMAX = 200;

/** Supported publication type filters for medical literature. */
const DEFAULT_FILTERS = [
  'Journal Article',
  'Clinical Trial',
  'Meta-Analysis',
  'Systematic Review',
  'Randomized Controlled Trial',
].join(' OR ');

// ---------------------------------------------------------------------------
// Rate-limit token bucket
// ---------------------------------------------------------------------------

/** Timestamp of the most recent NCBI request — shared across all calls in process. */
let lastRequestTime = 0;

/**
 * Enforces the NCBI rate limit by sleeping until the minimum inter-request
 * interval has elapsed since the last outgoing call.
 */
const enforceRateLimit = async () => {
  const now     = Date.now();
  const elapsed = now - lastRequestTime;
  if (elapsed < MIN_REQUEST_INTERVAL_MS) {
    await sleep(MIN_REQUEST_INTERVAL_MS - elapsed);
  }
  lastRequestTime = Date.now();
};

// ---------------------------------------------------------------------------
// Low-level NCBI helpers
// ---------------------------------------------------------------------------

/**
 * Shared Axios instance with NCBI base configuration.
 */
const ncbiHttp = axios.create({
  baseURL: BASE_URL,
  timeout: 30_000,
  headers: { 'User-Agent': 'MedResearchAI/1.0 (mailto:admin@medresearch.ai)' },
});

/**
 * Builds the common query-string parameters sent with every NCBI request.
 * Injects the API key if available.
 * @returns {Record<string, string>}
 */
const ncbiBaseParams = () => {
  const params = { retmode: 'json' };
  if (process.env.NCBI_API_KEY) params.api_key = process.env.NCBI_API_KEY;
  return params;
};

/**
 * Runs an NCBI esearch to retrieve a list of PMIDs matching a query.
 * Handles pagination via esearch's retstart parameter.
 *
 * @param {string}  query      — Boolean search string
 * @param {number}  maxResults — Target number of PMIDs to retrieve
 * @param {string}  [requestId]
 * @returns {Promise<string[]>} Array of PMID strings
 */
const esearch = async (query, maxResults, requestId) => {
  const allUids = [];
  let retstart  = 0;
  let totalAvail = Infinity; // We'll know after first call

  while (allUids.length < maxResults && retstart < totalAvail) {
    const batchSize = Math.min(ESEARCH_RETMAX, maxResults - allUids.length);

    await enforceRateLimit();

    const response = await withRetry(
      () => ncbiHttp.get('/esearch.fcgi', {
        params: {
          ...ncbiBaseParams(),
          db:        'pubmed',
          term:      query,
          retmax:    batchSize,
          retstart,
          sort:      'relevance',
          usehistory: 'n',
        },
      }),
      { label: 'esearch', requestId, maxAttempts: 4 }
    );

    const result   = response.data?.esearchresult;
    if (!result)   break;

    const count    = parseInt(result.count ?? '0', 10);
    totalAvail     = count;

    const ids      = result.idlist ?? [];
    if (ids.length === 0) break;

    allUids.push(...ids);
    retstart += ids.length;

    logger.debug({ query: query.slice(0, 80), fetched: ids.length, total: allUids.length, available: totalAvail, requestId }, 'esearch page complete');
  }

  return allUids.slice(0, maxResults);
};

/**
 * Fetches article summaries for an array of PMIDs in batches.
 * Returns the raw NCBI efetch result JSON (keyed by PMID).
 *
 * @param {string[]} uids       — Array of PMIDs
 * @param {string}   [requestId]
 * @returns {Promise<object>}  Aggregated efetch result object
 */
const efetchSummaries = async (uids, requestId) => {
  const aggregated = { uids: [], result: {} };
  const batches    = chunkArray(uids, EFETCH_BATCH_SIZE);

  for (const batch of batches) {
    await enforceRateLimit();

    const response = await withRetry(
      () => ncbiHttp.get('/esummary.fcgi', {
        params: {
          ...ncbiBaseParams(),
          db:  'pubmed',
          id:  batch.join(','),
        },
      }),
      { label: 'esummary', requestId, maxAttempts: 4 }
    );

    const batchResult = response.data?.result ?? {};
    const batchUids   = batchResult.uids ?? [];

    aggregated.uids.push(...batchUids);
    for (const uid of batchUids) {
      aggregated.result[uid] = batchResult[uid];
    }

    logger.debug({ batchSize: batch.length, requestId }, 'esummary batch complete');
  }

  return aggregated;
};

/**
 * Fetches PMC full-text XML for documents that have a PMCID.
 * Returns a map of PMCID → raw XML string.
 * We limit PMC fetches to the top-N documents to stay within rate limits.
 *
 * @param {string[]} pmcids    — Array of PMC IDs (e.g. "PMC9123456")
 * @param {number}   maxFetch  — Max number of full texts to retrieve
 * @param {string}   [requestId]
 * @returns {Promise<Map<string, string>>}
 */
const fetchPMCFullTexts = async (pmcids, maxFetch = 30, requestId) => {
  const fullTextMap = new Map();
  const toFetch     = pmcids.slice(0, maxFetch);

  for (const pmcid of toFetch) {
    await enforceRateLimit();

    try {
      const response = await withRetry(
        () => axios.get(PMC_OA_URL, {
          params: {
            db:       'pmc',
            id:       pmcid.replace('PMC', ''),
            rettype:  'xml',
            retmode:  'xml',
            ...(process.env.NCBI_API_KEY ? { api_key: process.env.NCBI_API_KEY } : {}),
          },
          timeout: 20_000,
          responseType: 'text',
        }),
        { label: 'pmc-fulltext', requestId, maxAttempts: 3, baseDelayMs: 1000 }
      );

      fullTextMap.set(pmcid, response.data);
    } catch (err) {
      // Full-text fetch failures are non-critical — log and continue
      logger.warn({ pmcid, message: err.message, requestId }, 'PMC full-text fetch failed — using abstract only');
    }
  }

  return fullTextMap;
};

// ---------------------------------------------------------------------------
// Query builder
// ---------------------------------------------------------------------------

/**
 * Constructs a PubMed boolean search string from the expanded query variants
 * and MeSH synonyms provided by the query processor.
 *
 * @param {string[]} expandedQueries  — 5 variants from queryExpander
 * @param {string[]} meshTerms        — MeSH synonyms from umlsNormalizer
 * @returns {string}
 */
const buildSearchQuery = (expandedQueries, meshTerms = []) => {
  // PubMed accepts MeSH terms with [MeSH Terms] field tag for precision
  const meshPart    = meshTerms
    .slice(0, 8) // Cap to avoid overly long queries
    .map((t) => `"${t}"[MeSH Terms]`)
    .join(' OR ');

  // Free-text variants applied across Title/Abstract
  const freePart    = expandedQueries
    .map((q) => `(${q})[Title/Abstract]`)
    .join(' OR ');

  const combined    = [meshPart, freePart].filter(Boolean).join(' OR ');

  // Wrap in filter for publication types we care about
  return `(${combined}) AND (${DEFAULT_FILTERS})[Publication Type]`;
};

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Fetches PubMed (and PMC full-text where available) results.
 *
 * @param {object}   processedQuery
 * @param {string[]} processedQuery.expanded   — 5 query variants
 * @param {string[]} [processedQuery.meshTerms] — MeSH synonyms
 * @param {number}   depth                     — Target result count from adaptiveDepth
 * @param {string}   [requestId]
 * @returns {Promise<import('./normalizer').Document[]>}
 */
const fetch = async (processedQuery, depth, requestId) => {
  const { expanded = [], meshTerms = [] } = processedQuery;

  logger.info({ depth, queryVariants: expanded.length, requestId }, 'PubMed fetch started');

  // 1. Build search query
  const searchQuery = buildSearchQuery(expanded, meshTerms);

  // 2. Retrieve PMIDs
  let pmids;
  try {
    pmids = await esearch(searchQuery, depth, requestId);
  } catch (err) {
    logger.error({ message: err.message, requestId }, 'PubMed esearch failed');
    return [];
  }

  if (pmids.length === 0) {
    logger.warn({ requestId }, 'PubMed esearch returned 0 results');
    return [];
  }

  logger.info({ pmidCount: pmids.length, requestId }, 'PubMed esearch complete');

  // 3. Fetch summaries for all PMIDs
  let efetchResult;
  try {
    efetchResult = await efetchSummaries(pmids, requestId);
  } catch (err) {
    logger.error({ message: err.message, requestId }, 'PubMed esummary fetch failed');
    return [];
  }

  // 4. Normalise to unified schema
  const documents = normalize(efetchResult, 'pubmed');

  // 5. Identify documents that have PMC full text available
  const pmcIds = documents
    .filter((d) => d.pmcid)
    .map((d) => d.pmcid);

  logger.info({ total: documents.length, hasPMCId: pmcIds.length, requestId }, 'PubMed normalisation complete');

  // 6. Fetch PMC full texts for the top documents (best hybrid score candidates)
  // We limit to 30 to balance enrichment vs. rate limit budget.
  // The sectionChunker will parse these XMLs in the preprocessor stage.
  if (pmcIds.length > 0) {
    const fullTextMap = await fetchPMCFullTexts(pmcIds, 30, requestId);

    // Attach raw XML to each document that has full text
    for (const doc of documents) {
      if (doc.pmcid && fullTextMap.has(doc.pmcid)) {
        doc._rawXml = fullTextMap.get(doc.pmcid);
      }
    }

    logger.info({ fullTextFetched: fullTextMap.size, requestId }, 'PMC full-text enrichment complete');
  }

  return documents;
};

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

/**
 * Splits an array into chunks of at most `size` elements.
 * @template T
 * @param {T[]}   arr
 * @param {number} size
 * @returns {T[][]}
 */
const chunkArray = (arr, size) => {
  const chunks = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
};

module.exports = { fetch, buildSearchQuery, esearch };
