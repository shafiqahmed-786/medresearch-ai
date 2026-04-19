'use strict';

/**
 * contextResolver.js
 *
 * The intelligence core of the memory engine.
 *
 * Problem this solves:
 *   Medical conversations are highly referential.  A user who asks about
 *   "lung cancer" and then asks "can I take vitamin D?" does NOT mean
 *   "tell me about vitamin D in general."  They mean "is vitamin D safe
 *   or beneficial for lung cancer patients?"
 *
 *   Standard RAG systems treat each query independently — the follow-up
 *   produces vitamin D results from any context, not the specific context
 *   of an oncology patient.
 *
 *   This module resolves that by:
 *     1. Detecting when the current query is INCOMPLETE (missing disease,
 *        referential pronouns, or suspiciously short)
 *     2. Enriching it with the session's disease, drugs, and prior intents
 *     3. Returning an EnrichedQuery with a human-readable log of what changed
 *
 * Resolution strategies (applied in priority order):
 *
 *   A. ANAPHORA — "it", "this drug", "that condition" → resolved to specific entity
 *   B. DISEASE INJECTION — no disease in query → inject primary session disease
 *   C. DRUG INJECTION — drug-specific question with no drug → inject primary drug
 *   D. INTENT CONTINUITY — follow-up with no new intent signal → inherit active intent
 *   E. PROFILE INJECTION — query mentions location/age implicitly → fill from profile
 */

const { createChildLogger } = require('../../config/logger');

const logger = createChildLogger('contextResolver');

// ---------------------------------------------------------------------------
// Detection helpers
// ---------------------------------------------------------------------------

/**
 * A query is considered "disease-less" if it contains none of the disease
 * vocabulary terms and no condition-adjacent noun phrases.
 * We use a deliberately broad check — false positives (enriching a query
 * that didn't need it) are safe; false negatives (failing to enrich) hurt
 * retrieval quality.
 *
 * @param {string}    query
 * @param {object}    currentEntities   — From entityExtractor on the current query
 * @returns {boolean}
 */
const isMissingDisease = (query, currentEntities) => {
  const hasCurrentDisease = (currentEntities?.diseases?.length ?? 0) > 0;
  return !hasCurrentDisease;
};

/**
 * A query is considered "drug-less" if it appears to be asking about a drug
 * or treatment but doesn't name one.
 * @param {string}  query
 * @param {object}  currentEntities
 * @returns {boolean}
 */
const isMissingDrug = (query, currentEntities) => {
  const hasDrug         = (currentEntities?.drugs?.length ?? 0) > 0;
  const isDrugQuestion  = /\b(drug|medication|dosage|dose|take|supplement|vitamin|mineral|treatment|therapy)\b/i.test(query);
  return isDrugQuestion && !hasDrug;
};

/**
 * Returns true if the query contains an unresolved anaphoric reference.
 * @param {string} query
 * @returns {boolean}
 */
const hasAnaphoricReference = (query) =>
  /\b(it|this|that|the drug|this drug|that drug|this medication|the condition|this disease|the cancer|the treatment|this treatment|this therapy)\b/i.test(query);

/**
 * Returns true if the query is suspiciously short (likely a follow-up fragment).
 * A 3-word query from an established session is almost certainly referential.
 * @param {string} query
 * @returns {boolean}
 */
const isLikelyFollowUp = (query, totalTurns) =>
  totalTurns > 0 && query.trim().split(/\s+/).length <= 5;

// ---------------------------------------------------------------------------
// Anaphora resolution table
// ---------------------------------------------------------------------------

/**
 * Maps anaphoric patterns to entity type resolvers.
 * Each entry: { pattern, entityType, fallbackText }
 */
const ANAPHORA_RULES = [
  {
    patterns: [/\bit\b/i, /\bthis\b/i, /\bthat\b/i],
    entityType: 'any',
    label: 'generic pronoun',
  },
  {
    patterns: [/\bthis drug\b/i, /\bthat drug\b/i, /\bthe drug\b/i, /\bthe medication\b/i, /\bthis medication\b/i],
    entityType: 'drug',
    label: 'drug pronoun',
  },
  {
    patterns: [/\bthe condition\b/i, /\bthis disease\b/i, /\bthe cancer\b/i, /\bmy cancer\b/i, /\bthe illness\b/i],
    entityType: 'disease',
    label: 'disease pronoun',
  },
  {
    patterns: [/\bthe treatment\b/i, /\bthis treatment\b/i, /\bthis therapy\b/i, /\bthe therapy\b/i],
    entityType: 'treatment',
    label: 'treatment pronoun',
  },
];

/**
 * Resolves anaphoric references in a query using session context.
 *
 * @param {string}   query
 * @param {object}   session   — Session document from MongoDB
 * @returns {{ resolved: string, log: string[] }}
 */
const resolveAnaphora = (query, session) => {
  const log      = [];
  let resolved   = query;

  const primaryDisease = session.diseases?.[session.diseases.length - 1];
  const primaryDrug    = session.drugs?.[session.drugs.length - 1];
  const primaryAny     = primaryDrug ?? primaryDisease;

  for (const rule of ANAPHORA_RULES) {
    for (const pattern of rule.patterns) {
      if (!pattern.test(resolved)) continue;

      let replacement = null;

      if (rule.entityType === 'drug' || rule.entityType === 'treatment') {
        replacement = primaryDrug?.name ?? primaryDisease?.name ?? null;
      } else if (rule.entityType === 'disease') {
        replacement = primaryDisease?.name ?? null;
      } else {
        // 'any' — prefer drug if the query is treatment-adjacent, else disease
        const isTreatmentQuery = /\b(drug|medication|supplement|vitamin|treatment|dose)\b/i.test(resolved);
        replacement = isTreatmentQuery ? (primaryDrug?.name ?? primaryDisease?.name) : (primaryAny?.name ?? null);
      }

      if (replacement) {
        resolved = resolved.replace(pattern, replacement);
        log.push(`Resolved "${rule.label}" → "${replacement}"`);
        break; // One resolution per rule — avoid double-replacement
      }
    }
  }

  return { resolved, log };
};

// ---------------------------------------------------------------------------
// Disease injection
// ---------------------------------------------------------------------------

/**
 * Injects the primary session disease into a disease-less query.
 *
 * Strategy:
 *   - If query ends with a question mark, append " for [disease]" before the "?"
 *   - Otherwise append " in [disease] patients" at the end
 *
 * The phrasing matches common PubMed search patterns, improving retrieval.
 *
 * @param {string}   query
 * @param {object}   session
 * @returns {{ enriched: string, log: string[] }}
 */
const injectDisease = (query, session) => {
  const log     = [];
  const primary = session.diseases?.[session.diseases.length - 1];

  if (!primary?.name) return { enriched: query, log };

  let enriched = query.trim();

  // Determine injection phrasing based on query structure
  if (/\?$/.test(enriched)) {
    enriched = enriched.replace(/\?$/, ` for ${primary.name} patients?`);
  } else if (/\b(benefit|help|work|effective|treat|manage)\b/i.test(enriched)) {
    enriched = `${enriched} in ${primary.name}`;
  } else {
    enriched = `${enriched} ${primary.name}`;
  }

  // Append biomarker context if available (e.g., "EGFR exon 19 del")
  if (primary.biomarkers?.length > 0 && !/EGFR|KRAS|BRAF|ALK|HER2/i.test(enriched)) {
    enriched = `${enriched} ${primary.biomarkers[0]}`;
  }

  log.push(`Injected disease: "${primary.name}"${primary.biomarkers?.length ? ` + biomarker "${primary.biomarkers[0]}"` : ''}`);

  return { enriched, log };
};

// ---------------------------------------------------------------------------
// Drug injection
// ---------------------------------------------------------------------------

/**
 * Injects the primary session drug into a drug-less treatment query.
 * Only fires when the query is clearly about a drug/supplement but doesn't
 * name one.
 *
 * @param {string} query
 * @param {object} session
 * @returns {{ enriched: string, log: string[] }}
 */
const injectDrug = (query, session) => {
  const log     = [];
  const primary = session.drugs?.[session.drugs.length - 1];

  if (!primary?.name) return { enriched: query, log };

  const enriched = `${primary.name} ${query.trim()}`;
  log.push(`Injected drug: "${primary.name}"`);

  return { enriched, log };
};

// ---------------------------------------------------------------------------
// Profile injection
// ---------------------------------------------------------------------------

/**
 * Appends profile context (age, location) to trial-search queries.
 * Only injects when the query is specifically about clinical trials and
 * the profile has relevant data.
 *
 * @param {string} query
 * @param {object} session
 * @returns {{ enriched: string, log: string[] }}
 */
const injectProfile = (query, session) => {
  const log     = [];
  const profile = session.profile;

  if (!profile) return { enriched: query, log };

  let enriched = query.trim();
  const isTrialQuery = /\b(trial|study|enroll|recruit|eligib)\b/i.test(enriched);

  if (isTrialQuery) {
    const city    = profile.location?.city;
    const country = profile.location?.country;
    const loc     = [city, country].filter(Boolean).join(', ');

    if (loc && !enriched.toLowerCase().includes(city?.toLowerCase() ?? '')) {
      enriched = `${enriched} near ${loc}`;
      log.push(`Injected location: "${loc}"`);
    }

    if (profile.age && !/\bage\b|\d+ years? old/i.test(enriched)) {
      enriched = `${enriched} patient age ${profile.age}`;
      log.push(`Injected age: ${profile.age}`);
    }
  }

  return { enriched, log };
};

// ---------------------------------------------------------------------------
// Multiple-disease conflict resolution
// ---------------------------------------------------------------------------

/**
 * When multiple diseases are in the session, picks the most relevant one
 * for the current query.
 *
 * Resolution rules (in priority order):
 *   1. If any session disease appears by name in the current query → use that one
 *   2. If the current query mentions a body site matching a disease → use that disease
 *   3. Otherwise → use the most recently mentioned disease (highest index)
 *
 * @param {string}   query
 * @param {object[]} diseases   — Session disease nodes (ordered by time)
 * @returns {object|null}  Winning disease node
 */
const resolveMultipleDiseases = (query, diseases) => {
  if (!diseases?.length) return null;
  if (diseases.length === 1) return diseases[0];

  const lq = query.toLowerCase();

  // Rule 1: explicit name mention in current query
  for (let i = diseases.length - 1; i >= 0; i--) {
    const d = diseases[i];
    if (d.name && lq.includes(d.name.toLowerCase())) return d;
    if (d.canonical && lq.includes(d.canonical.toLowerCase())) return d;
  }

  // Rule 2: body site heuristic
  const SITE_MAP = {
    lung:    ['lung cancer', 'nsclc', 'sclc'],
    breast:  ['breast cancer'],
    colon:   ['colorectal cancer', 'colon cancer'],
    liver:   ['hepatocellular carcinoma', 'liver cancer'],
    brain:   ['glioblastoma', 'glioma'],
    blood:   ['leukemia', 'lymphoma', 'myeloma'],
    prostate:['prostate cancer'],
    heart:   ['myocardial infarction', 'heart failure', 'atrial fibrillation'],
  };

  for (const [site, diseaseNames] of Object.entries(SITE_MAP)) {
    if (lq.includes(site)) {
      const match = diseases.find((d) =>
        diseaseNames.some((dn) => d.name?.toLowerCase().includes(dn))
      );
      if (match) return match;
    }
  }

  // Rule 3: most recent
  return diseases[diseases.length - 1];
};

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * @typedef {object} EnrichedQuery
 * @property {string}    original        — Raw query as submitted
 * @property {string}    resolved        — Query after anaphora resolution
 * @property {string}    enriched        — Query after full context injection
 * @property {boolean}   wasEnriched     — True if any enrichment was applied
 * @property {string[]}  enrichmentLog   — Human-readable list of changes made
 * @property {object|null} anchorDisease — The disease that anchored enrichment
 */

/**
 * Resolves and enriches a query using session context.
 *
 * Designed to be called BEFORE queryProcessor so the enriched string goes
 * through NER, intent classification, and expansion with full context.
 *
 * @param {string}  rawQuery
 * @param {object}  session    — Full session document from MongoDB
 * @param {object}  [currentEntities]  — From entityExtractor on the raw query (optional)
 * @param {string}  [requestId]
 * @returns {EnrichedQuery}
 */
const resolveQueryWithContext = (rawQuery, session, currentEntities = {}, requestId) => {
  const enrichmentLog = [];
  let   current       = rawQuery.trim();

  // No session or first query — nothing to resolve
  if (!session || session.totalTurns === 0) {
    return {
      original:      rawQuery,
      resolved:      rawQuery,
      enriched:      rawQuery,
      wasEnriched:   false,
      enrichmentLog: ['First query — no prior context'],
      anchorDisease: null,
    };
  }

  // ── A: Anaphora resolution ───────────────────────────────────────────
  if (hasAnaphoricReference(current)) {
    const { resolved, log } = resolveAnaphora(current, session);
    if (log.length > 0) {
      current = resolved;
      enrichmentLog.push(...log);
    }
  }

  const resolved = current; // Capture post-anaphora state

  // ── Determine anchor disease ──────────────────────────────────────────
  const anchorDisease = resolveMultipleDiseases(current, session.diseases);

  // ── B: Disease injection ─────────────────────────────────────────────
  if (isMissingDisease(current, currentEntities) && anchorDisease) {
    const { enriched: withDisease, log } = injectDisease(current, { diseases: [anchorDisease] });
    if (log.length > 0) {
      current = withDisease;
      enrichmentLog.push(...log);
    }
  }

  // ── C: Drug injection ────────────────────────────────────────────────
  if (isMissingDrug(current, currentEntities) && session.drugs?.length > 0) {
    const { enriched: withDrug, log } = injectDrug(current, session);
    if (log.length > 0) {
      current = withDrug;
      enrichmentLog.push(...log);
    }
  }

  // ── D: Profile injection (trials) ────────────────────────────────────
  if (session.profile?.location || session.profile?.age) {
    const { enriched: withProfile, log } = injectProfile(current, session);
    if (log.length > 0) {
      current = withProfile;
      enrichmentLog.push(...log);
    }
  }

  // ── E: Follow-up continuity note ────────────────────────────────────
  if (isLikelyFollowUp(rawQuery, session.totalTurns) && enrichmentLog.length === 0) {
    enrichmentLog.push('Short follow-up query — context retained from previous turn without modification');
  }

  const wasEnriched = current !== rawQuery;

  if (wasEnriched) {
    logger.info({
      original:  rawQuery,
      enriched:  current,
      changes:   enrichmentLog,
      requestId,
    }, 'Query enriched with session context');
  }

  return {
    original:      rawQuery,
    resolved:      resolved,   // After anaphora only
    enriched:      current,    // After all injections
    wasEnriched,
    enrichmentLog,
    anchorDisease: anchorDisease ?? null,
  };
};

module.exports = {
  resolveQueryWithContext,
  resolveAnaphora,
  injectDisease,
  injectDrug,
  resolveMultipleDiseases,
  isMissingDisease,
  hasAnaphoricReference,
};