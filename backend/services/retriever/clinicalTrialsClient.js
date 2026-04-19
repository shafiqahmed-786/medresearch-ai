'use strict';

const axios  = require('axios');
const { withRetry, sleep } = require('../../utils/apiRetry');
const { normalize }        = require('./normalizer');
const { createChildLogger } = require('../../config/logger');

const logger = createChildLogger('clinicalTrialsClient');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const BASE_URL     = 'https://clinicaltrials.gov/api/v2';
const PAGE_SIZE    = 100; // ClinicalTrials.gov v2 maximum pageSize
const MAX_PAGES    = 3;   // Hard cap — prevent runaway pagination

/**
 * Trial statuses we consider relevant for an active-patient use case.
 * RECRUITING: actively enrolling — most actionable for patients.
 * ACTIVE_NOT_RECRUITING: enrolled but data not yet published.
 * NOT_YET_RECRUITING: opening soon — useful for proactive awareness.
 */
const DEFAULT_STATUSES = [
  'RECRUITING',
  'ACTIVE_NOT_RECRUITING',
  'NOT_YET_RECRUITING',
].join(',');

/**
 * ClinicalTrials.gov does not document an explicit rate limit for v2, but
 * their robots.txt and community reports suggest 5–10 requests/sec is safe.
 * We use 200 ms between requests as a conservative floor.
 */
const MIN_REQUEST_INTERVAL_MS = 200;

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
// HTTP client
// ---------------------------------------------------------------------------

const ctHttp = axios.create({
  baseURL: BASE_URL,
  timeout: 20_000,
  headers: {
    'User-Agent': 'MedResearchAI/1.0 (mailto:admin@medresearch.ai)',
    'Accept':     'application/json',
  },
});

// ---------------------------------------------------------------------------
// Query construction
// ---------------------------------------------------------------------------

/**
 * Selects the minimum set of fields from the ClinicalTrials.gov v2 API
 * needed for normalisation, eligibility parsing, and ranking.
 * Requesting only needed fields reduces response payload size significantly.
 */
const FIELDS = [
  'protocolSection.identificationModule',
  'protocolSection.statusModule',
  'protocolSection.descriptionModule',
  'protocolSection.conditionsModule',
  'protocolSection.designModule',
  'protocolSection.eligibilityModule',
  'protocolSection.contactsLocationsModule',
  'protocolSection.sponsorCollaboratorsModule',
  'protocolSection.armsInterventionsModule',
  'protocolSection.outcomesModule',
].join(',');

/**
 * Builds the query params for a ClinicalTrials.gov /studies request.
 *
 * @param {string[]} conditions  — Disease names or UMLS preferred terms
 * @param {string[]} interventions — Drug names (optional, improves precision)
 * @param {string}   [location]  — "City, State" or "City, Country" for geo filter
 * @param {number}   [distance]  — Radius in miles (default 100)
 * @param {string}   [nextToken] — Pagination cursor
 * @returns {Record<string, string|number>}
 */
const buildQueryParams = (conditions, interventions = [], location, distance = 100, nextToken) => {
  const params = {
    format:    'json',
    pageSize:  PAGE_SIZE,
    fields:    FIELDS,
    'filter.overallStatus': DEFAULT_STATUSES,
  };

  // Condition query — use quoted disease names joined with OR
  if (conditions.length > 0) {
    params['query.cond'] = conditions
      .slice(0, 4)
      .map((c) => `"${c.replace(/"/g, '')}"`)
      .join(' OR ');
  }

  // Intervention query — improves precision for drug-specific searches
  if (interventions.length > 0) {
    params['query.intr'] = interventions
      .slice(0, 3)
      .map((i) => `"${i.replace(/"/g, '')}"`)
      .join(' OR ');
  }

  // Geographic proximity filter
  if (location) {
    params['filter.geo'] = `distance(${location},${distance}mi)`;
  }

  if (nextToken) {
    params.nextPageToken = nextToken;
  }

  return params;
};

// ---------------------------------------------------------------------------
// Eligibility text parsing
// ---------------------------------------------------------------------------

/**
 * Parses a ClinicalTrials.gov eligibility criteria free-text block into
 * structured inclusion and exclusion arrays.
 *
 * The free text typically uses "Inclusion Criteria:" and "Exclusion Criteria:"
 * headers, with bullet points or numbered items below each.
 *
 * @param {string} rawText
 * @returns {{ inclusion: string[], exclusion: string[] }}
 */
const parseEligibilityCriteria = (rawText) => {
  if (!rawText || typeof rawText !== 'string') {
    return { inclusion: [], exclusion: [] };
  }

  // Normalise line endings and trim
  const text  = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();

  // Split on known section headers (case-insensitive)
  const incMatch = text.match(/Inclusion Criteria[:\s]+([\s\S]+?)(?=Exclusion Criteria|$)/i);
  const excMatch = text.match(/Exclusion Criteria[:\s]+([\s\S]+?)$/i);

  const parseBullets = (block = '') =>
    block
      .split(/\n/)
      .map((line) => line.replace(/^[-*•·\d.]+\s*/, '').trim())
      .filter((line) => line.length > 10); // Discard empty or too-short lines

  return {
    inclusion: parseBullets(incMatch?.[1] ?? ''),
    exclusion: parseBullets(excMatch?.[1] ?? ''),
  };
};

/**
 * Extracts structured eligibility signals from a normalised trial document.
 * Looks for age ranges, gender requirements, biomarker requirements, and
 * prior treatment constraints.
 *
 * @param {string} eligibilityText
 * @returns {object}
 */
const extractEligibilitySignals = (eligibilityText) => {
  const text  = eligibilityText?.toLowerCase() ?? '';
  const result = {
    minAge:           null,
    maxAge:           null,
    gender:           'all',
    requiresBiomarker: [],
    excludesPriorTx:   [],
    ecogMax:          null,
  };

  // Age range — "18 years to 75 years" or "≥ 18 years"
  const minMatch = text.match(/(?:age[s]?\s*(?:≥|>=|>|at\s+least)\s*)(\d{1,3})\s*years?/i);
  const maxMatch = text.match(/(?:age[s]?\s*(?:≤|<=|<|no\s+more\s+than|up\s+to)\s*)(\d{1,3})\s*years?/i);
  if (minMatch) result.minAge = parseInt(minMatch[1], 10);
  if (maxMatch) result.maxAge = parseInt(maxMatch[1], 10);

  // Gender
  if (/male only|males only|men only/.test(text))   result.gender = 'male';
  if (/female only|females only|women only/.test(text)) result.gender = 'female';

  // ECOG performance status
  const ecogMatch = text.match(/ecog\s+(?:performance\s+status\s+)?(?:of\s+)?(?:0\s*[-–]\s*)?(\d)/i);
  if (ecogMatch) result.ecogMax = parseInt(ecogMatch[1], 10);

  // Biomarker requirements — common oncology biomarkers
  const biomarkers = ['egfr', 'her2', 'kras', 'braf', 'alk', 'ros1', 'pd-l1', 'msi-h', 'brca'];
  for (const bm of biomarkers) {
    if (text.includes(bm)) result.requiresBiomarker.push(bm.toUpperCase());
  }

  return result;
};

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

/**
 * Fetches one page of studies from ClinicalTrials.gov v2.
 *
 * @param {object} params
 * @param {string} [requestId]
 * @returns {Promise<{ studies: object[], nextPageToken: string|null, totalCount: number }>}
 */
const fetchPage = async (params, requestId) => {
  await enforceRateLimit();

  const response = await withRetry(
    () => ctHttp.get('/studies', { params }),
    { label: 'ct-studies', requestId, maxAttempts: 4, baseDelayMs: 800 }
  );

  const data          = response.data;
  const studies       = data?.studies ?? [];
  const nextPageToken = data?.nextPageToken ?? null;
  const totalCount    = data?.totalCount ?? 0;

  return { studies, nextPageToken, totalCount };
};

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Fetches clinical trials matching the processed query and patient profile.
 *
 * @param {object}   processedQuery
 * @param {object}   processedQuery.entities
 * @param {string[]} processedQuery.entities.diseases     — Normalised disease names
 * @param {string[]} processedQuery.entities.drugs        — Drug names for intervention filter
 * @param {object}   [patientProfile]
 * @param {object}   [patientProfile.location]            — { city, state, country }
 * @param {number}   [patientProfile.maxTrialDistance]    — Radius in miles
 * @param {number}   depth                               — Target trial count
 * @param {string}   [requestId]
 * @returns {Promise<import('./normalizer').Document[]>}
 */
const fetch = async (processedQuery, patientProfile = {}, depth, requestId) => {
  const { entities = {} } = processedQuery;
  const diseases     = entities.diseases     ?? [];
  const drugs        = entities.drugs        ?? [];

  logger.info({ depth, diseases: diseases.slice(0, 3), requestId }, 'ClinicalTrials fetch started');

  if (diseases.length === 0) {
    logger.warn({ requestId }, 'No disease entities — skipping ClinicalTrials fetch');
    return [];
  }

  // Build location string if profile provides it
  let locationStr;
  if (patientProfile?.location) {
    const { city, state, country } = patientProfile.location;
    locationStr = [city, state, country].filter(Boolean).join(', ');
  }
  const distanceMiles = patientProfile?.maxTrialDistance ?? 100;

  // Paginate
  const allStudies = [];
  let nextPageToken = undefined;
  let pageCount     = 0;

  try {
    while (allStudies.length < depth && pageCount < MAX_PAGES) {
      const params = buildQueryParams(
        diseases,
        drugs,
        locationStr,
        distanceMiles,
        nextPageToken
      );

      const { studies, nextPageToken: token, totalCount } = await fetchPage(params, requestId);

      if (studies.length === 0) break;

      allStudies.push(...studies);
      pageCount++;
      nextPageToken = token;

      logger.debug({
        page: pageCount,
        pageFetched: studies.length,
        totalFetched: allStudies.length,
        totalAvailable: totalCount,
        requestId,
      }, 'ClinicalTrials page complete');

      if (!nextPageToken || allStudies.length >= totalCount) break;
    }
  } catch (err) {
    logger.error({ message: err.message, requestId }, 'ClinicalTrials pagination failed');
    // Return partial results
  }

  logger.info({ totalFetched: allStudies.length, requestId }, 'ClinicalTrials fetch complete');

  // Normalise to unified schema
  const documents = normalize(allStudies.slice(0, depth), 'clinicalTrials');

  // Enrich with parsed eligibility signals (attached as non-schema metadata)
  for (const doc of documents) {
    if (doc.eligibilityText) {
      doc._parsedEligibility = {
        ...parseEligibilityCriteria(doc.eligibilityText),
        signals: extractEligibilitySignals(doc.eligibilityText),
      };
    }
  }

  return documents;
};

module.exports = {
  fetch,
  parseEligibilityCriteria,
  extractEligibilitySignals,
};
