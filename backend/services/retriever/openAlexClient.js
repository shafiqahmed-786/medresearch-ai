'use strict';

const axios  = require('axios');
const { withRetry, sleep } = require('../../utils/apiRetry');
const { normalize }        = require('./normalizer');
const { createChildLogger } = require('../../config/logger');

const logger = createChildLogger('openAlexClient');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const BASE_URL = 'https://api.openalex.org';

/**
 * OpenAlex is free and unauthenticated, but requests a polite pool via an
 * email in the User-Agent or `mailto` param.  Polite pool gets higher rate
 * limits (~100k requests/day) vs. the anonymous pool (~1k/day).
 * Set OPENALEX_EMAIL in .env.
 */
const CONTACT_EMAIL = process.env.OPENALEX_EMAIL ?? 'admin@medresearch.ai';

/**
 * OpenAlex recommends ≤1 request/sec in the anonymous pool, ≤10/sec in the
 * polite pool.  We apply a conservative 150 ms gap between every request.
 */
const MIN_REQUEST_INTERVAL_MS = 150;
const PER_PAGE_MAX             = 200; // OpenAlex maximum per_page value
const CURSOR_SENTINEL          = '*'; // First cursor for cursor-based pagination

let lastRequestTime = 0;

const enforceRateLimit = async () => {
  const now     = Date.now();
  const elapsed = now - lastRequestTime;
  if (elapsed < MIN_REQUEST_INTERVAL_MS) {
    await sleep(MIN_REQUEST_INTERVAL_MS - elapsed);
  }
  lastRequestTime = Date.now();
};

// ---------------------------------------------------------------------------
// Shared Axios instance
// ---------------------------------------------------------------------------

const oaHttp = axios.create({
  baseURL: BASE_URL,
  timeout: 20_000,
  headers: {
    'User-Agent': `MedResearchAI/1.0 (mailto:${CONTACT_EMAIL})`,
  },
});

/**
 * Builds the common params added to every OpenAlex request.
 */
const oaBaseParams = () => ({
  mailto: CONTACT_EMAIL,
});

// ---------------------------------------------------------------------------
// Query builder
// ---------------------------------------------------------------------------

/**
 * OpenAlex uses the Lucene-style `search` parameter for full-text search
 * and `filter` for structured field filtering.
 *
 * We combine multiple query variants using OR in the search param, and
 * optionally filter by OpenAlex concept IDs derived from UMLS CUIs.
 *
 * @param {string[]} expandedQueries  — Query variants from queryExpander
 * @param {string[]} conceptIds       — OpenAlex concept IDs (optional)
 * @returns {{ search: string, filter: string }}
 */
const buildSearchParams = (expandedQueries, conceptIds = []) => {
  // Join query variants — OpenAlex supports quoted phrases and boolean OR
  const search = expandedQueries
    .slice(0, 5)
    .map((q) => `"${q.replace(/"/g, '')}"`)
    .join(' OR ');

  // Build filter string — only add concept filter if we have valid IDs
  const filters = ['type:article'];
  if (conceptIds.length > 0) {
    // OpenAlex concept filter: concepts.id:C123|C456
    filters.push(`concepts.id:${conceptIds.slice(0, 5).join('|')}`);
  }

  return { search, filter: filters.join(',') };
};

/**
 * Translates UMLS CUIs to OpenAlex concept IDs by searching the
 * /concepts endpoint.  Fails gracefully — concept filtering is an
 * enhancement, not a requirement.
 *
 * @param {string[]} umlsCuis
 * @returns {Promise<string[]>}  OpenAlex concept IDs
 */
const resolveConceptIds = async (umlsCuis) => {
  if (!umlsCuis || umlsCuis.length === 0) return [];

  const ids = [];
  for (const cui of umlsCuis.slice(0, 5)) {
    await enforceRateLimit();
    try {
      const response = await withRetry(
        () => oaHttp.get('/concepts', {
          params: {
            ...oaBaseParams(),
            filter: `umls:${cui}`,
            select: 'id,display_name',
            per_page: 1,
          },
        }),
        { label: 'oa-concept-resolve', maxAttempts: 2 }
      );
      const results = response.data?.results ?? [];
      if (results[0]?.id) ids.push(results[0].id);
    } catch {
      // Concept lookup failure is non-fatal
    }
  }

  return ids;
};

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

/**
 * Fetches one page of works from the OpenAlex API.
 * Uses cursor-based pagination (more reliable than page-number pagination
 * for large result sets on OpenAlex).
 *
 * @param {object} searchParams   — From buildSearchParams()
 * @param {string} cursor         — Pagination cursor ('*' for first page)
 * @param {number} perPage
 * @param {string} [requestId]
 * @returns {Promise<{ results: object[], nextCursor: string|null, totalCount: number }>}
 */
const fetchPage = async (searchParams, cursor, perPage, requestId) => {
  await enforceRateLimit();

  const response = await withRetry(
    () => oaHttp.get('/works', {
      params: {
        ...oaBaseParams(),
        ...searchParams,
        per_page: perPage,
        cursor,
        select: [
          'id', 'title', 'abstract_inverted_index', 'publication_year',
          'doi', 'ids', 'cited_by_count', 'type', 'primary_location',
          'authorships', 'concepts', 'open_access',
        ].join(','),
      },
    }),
    { label: 'oa-works-page', requestId, maxAttempts: 4 }
  );

  const data       = response.data;
  const results    = data?.results ?? [];
  const nextCursor = data?.meta?.next_cursor ?? null;
  const totalCount = data?.meta?.count ?? 0;

  return { results, nextCursor, totalCount };
};

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Fetches OpenAlex works matching the processed query.
 *
 * @param {object}   processedQuery
 * @param {string[]} processedQuery.expanded    — Query variants
 * @param {string[]} [processedQuery.conceptIds] — UMLS CUIs for concept filtering
 * @param {number}   depth                      — Target result count
 * @param {string}   [requestId]
 * @returns {Promise<import('./normalizer').Document[]>}
 */
const fetch = async (processedQuery, depth, requestId) => {
  const { expanded = [], entities = {} } = processedQuery;
  const umlsCuis = entities.conceptIds ?? [];

  logger.info({ depth, requestId }, 'OpenAlex fetch started');

  // 1. Optionally resolve concept IDs from UMLS CUIs
  const conceptIds = await resolveConceptIds(umlsCuis);

  // 2. Build search params
  const searchParams = buildSearchParams(expanded, conceptIds);

  // 3. Paginate through results
  const allResults  = [];
  let cursor        = CURSOR_SENTINEL;
  let totalFetched  = 0;

  try {
    while (totalFetched < depth) {
      const perPage    = Math.min(PER_PAGE_MAX, depth - totalFetched);
      const { results, nextCursor, totalCount } = await fetchPage(
        searchParams, cursor, perPage, requestId
      );

      if (results.length === 0) break;

      allResults.push(...results);
      totalFetched += results.length;

      logger.debug({
        pageFetched: results.length,
        totalFetched,
        totalAvailable: totalCount,
        requestId,
      }, 'OpenAlex page complete');

      // Stop if there are no more pages or we have enough
      if (!nextCursor || totalFetched >= totalCount) break;
      cursor = nextCursor;
    }
  } catch (err) {
    logger.error({ message: err.message, requestId }, 'OpenAlex pagination failed');
    // Return whatever we have so far — partial results beat nothing
  }

  logger.info({ totalFetched: allResults.length, requestId }, 'OpenAlex fetch complete');

  // 4. Filter out records with no title (OpenAlex returns some empty stubs)
  const filtered = allResults.filter((r) => r.title && r.title.trim().length > 5);

  // 5. Normalise to unified schema
  return normalize(filtered, 'openAlex');
};

// ---------------------------------------------------------------------------
// Citation enrichment
// ---------------------------------------------------------------------------

/**
 * Enriches a set of normalised documents with citation counts from OpenAlex.
 * Used when PubMed documents lack citation data (PubMed doesn't provide it).
 * Batches DOI lookups to minimise request count.
 *
 * @param {import('./normalizer').Document[]} documents
 * @param {string} [requestId]
 * @returns {Promise<import('./normalizer').Document[]>}
 */
const enrichCitations = async (documents, requestId) => {
  const docsWithDoi = documents.filter((d) => d.doi && d.citationCount === 0);
  if (docsWithDoi.length === 0) return documents;

  // OpenAlex accepts OR-separated DOI filters
  const DOI_BATCH = 50;
  const batches   = [];
  for (let i = 0; i < docsWithDoi.length; i += DOI_BATCH) {
    batches.push(docsWithDoi.slice(i, i + DOI_BATCH));
  }

  const citationMap = new Map(); // doi → citationCount

  for (const batch of batches) {
    await enforceRateLimit();
    const doiFilter = batch.map((d) => `doi:${d.doi}`).join('|');

    try {
      const response = await withRetry(
        () => oaHttp.get('/works', {
          params: {
            ...oaBaseParams(),
            filter:   doiFilter,
            select:   'doi,cited_by_count',
            per_page: DOI_BATCH,
          },
        }),
        { label: 'oa-citation-enrich', requestId, maxAttempts: 3 }
      );

      const results = response.data?.results ?? [];
      for (const r of results) {
        if (r.doi && r.cited_by_count !== undefined) {
          const cleanDoi = r.doi.replace('https://doi.org/', '');
          citationMap.set(cleanDoi, r.cited_by_count);
        }
      }
    } catch (err) {
      logger.warn({ message: err.message, requestId }, 'Citation enrichment batch failed — skipping batch');
    }
  }

  // Apply enrichment to documents
  for (const doc of documents) {
    if (doc.doi && citationMap.has(doc.doi)) {
      doc.citationCount = citationMap.get(doc.doi);
    }
  }

  logger.info({ enriched: citationMap.size, requestId }, 'Citation enrichment complete');
  return documents;
};

module.exports = { fetch, enrichCitations, resolveConceptIds };
