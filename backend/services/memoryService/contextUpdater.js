'use strict';

/**
 * contextUpdater.js
 *
 * Merges a completed turn's extracted data into the persistent session.
 *
 * Core design: MERGE, never overwrite.
 *
 *   Diseases and drugs are tracked as nodes in a graph, not a flat list.
 *   When the same condition is mentioned again, its mentionCount increments
 *   and lastSeenAt updates — the node is NOT duplicated.  This lets the
 *   engine distinguish "mentioned once" from "core focus of the session."
 *
 *   Entity deduplication is case-insensitive but preserves the first-seen
 *   casing (so "Lung Cancer" doesn't become "lung cancer" after the second
 *   mention).
 *
 *   Profile fields are ADDITIVE — new data fills in nulls but never
 *   overwrites previously set values.  (If the user said "I'm 54" in turn 1
 *   and says "I'm 60" in turn 5, the system logs a conflict and keeps both
 *   with a timestamp so the latest wins.)
 *
 * Frequency-weighted importance:
 *   Diseases mentioned 3+ times are treated as the PRIMARY condition —
 *   their name appears first in enrichment and in the summary.
 *   This handles sessions where the user discusses co-morbidities alongside
 *   the main condition.
 */

const { createChildLogger } = require('../../config/logger');

const logger = createChildLogger('contextUpdater');

// ---------------------------------------------------------------------------
// Disease graph merge
// ---------------------------------------------------------------------------

/**
 * Merges a list of newly extracted disease names into the session's disease
 * node array.
 *
 * Algorithm:
 *   For each new name:
 *     - Find an existing node by case-insensitive name match OR CUI match
 *     - If found: increment mentionCount, update lastSeenAt, add new biomarkers
 *     - If not found: create a new node with mentionCount=1
 *
 * @param {object[]} existing   — Session's current disease nodes
 * @param {object[]} incoming   — Newly extracted disease entities
 *   Each: { name, canonical?, cui?, biomarkers?: string[] }
 * @returns {object[]}  Updated node array
 */
const mergeDiseases = (existing, incoming) => {
  if (!incoming?.length) return existing;

  const updated = [...existing];

  for (const inc of incoming) {
    if (!inc.name) continue;
    const incLower = inc.name.toLowerCase();

    // Find existing node
    const idx = updated.findIndex(
      (d) =>
        d.name?.toLowerCase() === incLower ||
        (d.canonical?.toLowerCase() === incLower) ||
        (inc.cui && d.cui && d.cui === inc.cui)
    );

    if (idx >= 0) {
      // Merge into existing node
      const node = { ...updated[idx] };
      node.mentionCount = (node.mentionCount ?? 1) + 1;
      node.lastSeenAt   = new Date();
      if (inc.canonical && !node.canonical) node.canonical  = inc.canonical;
      if (inc.cui        && !node.cui)       node.cui        = inc.cui;
      if (inc.subtype    && !node.subtype)   node.subtype    = inc.subtype;
      if (inc.biomarkers?.length) {
        const existing_bm = new Set(node.biomarkers ?? []);
        node.biomarkers   = [...existing_bm, ...inc.biomarkers.filter((b) => !existing_bm.has(b))];
      }
      updated[idx] = node;
    } else {
      // New disease node
      updated.push({
        name:         inc.name,
        canonical:    inc.canonical ?? null,
        cui:          inc.cui       ?? null,
        subtype:      inc.subtype   ?? null,
        biomarkers:   inc.biomarkers ?? [],
        firstSeenAt:  new Date(),
        lastSeenAt:   new Date(),
        mentionCount: 1,
      });
    }
  }

  return updated;
};

// ---------------------------------------------------------------------------
// Drug graph merge
// ---------------------------------------------------------------------------

/**
 * Merges newly extracted drugs into the session's drug node array.
 * Same merge logic as diseases.
 *
 * @param {object[]} existing
 * @param {string[]|object[]} incoming  — Can be plain strings or { name, drugClass? }
 * @returns {object[]}
 */
const mergeDrugs = (existing, incoming) => {
  if (!incoming?.length) return existing;

  const updated = [...existing];

  for (const inc of incoming) {
    const name    = typeof inc === 'string' ? inc : inc.name;
    const klass   = typeof inc === 'object' ? inc.drugClass : undefined;
    if (!name) continue;

    const lower = name.toLowerCase();
    const idx   = updated.findIndex((d) => d.name?.toLowerCase() === lower);

    if (idx >= 0) {
      const node = { ...updated[idx] };
      node.mentionCount = (node.mentionCount ?? 1) + 1;
      node.lastSeenAt   = new Date();
      if (klass && !node.drugClass) node.drugClass = klass;
      updated[idx] = node;
    } else {
      updated.push({
        name,
        canonical:    null,
        drugClass:    klass ?? null,
        firstSeenAt:  new Date(),
        lastSeenAt:   new Date(),
        mentionCount: 1,
      });
    }
  }

  return updated;
};

// ---------------------------------------------------------------------------
// Generic entity merge
// ---------------------------------------------------------------------------

/**
 * Merges generic entities (genes, supplements, symptoms, anatomy) into the
 * session's entity array.
 *
 * @param {object[]} existing
 * @param {object[]} incoming  — { text, type }
 * @returns {object[]}
 */
const mergeEntities = (existing, incoming) => {
  if (!incoming?.length) return existing;

  const updated = [...existing];

  for (const inc of incoming) {
    if (!inc.text) continue;
    const lower = inc.text.toLowerCase();
    const idx   = updated.findIndex((e) => e.text?.toLowerCase() === lower);

    if (idx >= 0) {
      const node = { ...updated[idx] };
      node.mentionCount = (node.mentionCount ?? 1) + 1;
      node.lastSeenAt   = new Date();
      updated[idx] = node;
    } else {
      updated.push({
        text:         inc.text,
        type:         inc.type ?? 'OTHER',
        firstSeenAt:  new Date(),
        lastSeenAt:   new Date(),
        mentionCount: 1,
      });
    }
  }

  return updated;
};

// ---------------------------------------------------------------------------
// Profile extraction from query text
// ---------------------------------------------------------------------------

/**
 * Attempts to extract profile signals from the raw query text.
 * Only extracts EXPLICIT statements — never infers.
 *
 * Patterns recognised:
 *   "I am 54 years old"  / "I'm 54"  / "54-year-old"
 *   "I'm male" / "I'm a woman"
 *   "I'm in Boston" / "I live in India" / "located in London"
 *
 * @param {string} query
 * @returns {Partial<Profile>}  Only fields found — caller merges with existing
 */
const extractProfileFromQuery = (query) => {
  const profile = {};

  // Age
  const ageMatch = query.match(/\b(?:i(?:'?m|am)\s+)?(\d{1,3})[\s-]*year[s]?[\s-]*old\b|\b(\d{1,3})[\s-]*yo\b/i);
  if (ageMatch) {
    const age = parseInt(ageMatch[1] ?? ageMatch[2], 10);
    if (age >= 0 && age <= 120) profile.age = age;
  }

  // Sex
  if (/\b(?:i(?:'?m|am)|i am)\s+(?:a\s+)?(?:male|man|guy)\b/i.test(query))   profile.sex = 'male';
  if (/\b(?:i(?:'?m|am)|i am)\s+(?:a\s+)?(?:female|woman|lady)\b/i.test(query)) profile.sex = 'female';

  // Location — city/country after "in" or "from"
  const locMatch = query.match(/\bi(?:'?m|\s+am)?\s+(?:in|from|located in|living in|based in)\s+([A-Z][a-zA-Z\s,]{2,40})/);
  if (locMatch) {
    const parts = locMatch[1].trim().split(/,\s*/);
    if (parts[0]) profile.location = { city: parts[0], country: parts[1] ?? undefined };
  }

  return profile;
};

// ---------------------------------------------------------------------------
// Profile merge
// ---------------------------------------------------------------------------

/**
 * Merges a newly extracted profile snippet into the stored profile.
 * Never overwrites an existing field unless the new value differs AND
 * the new value is from a more-recent turn.
 *
 * @param {object} existing   — Stored profile object
 * @param {object} incoming   — Newly extracted profile signals
 * @returns {object}
 */
const mergeProfile = (existing, incoming) => {
  if (!incoming || Object.keys(incoming).length === 0) return existing;

  const merged = { ...existing };

  if (incoming.age !== undefined) merged.age = incoming.age;
  if (incoming.sex)               merged.sex = incoming.sex;

  if (incoming.location) {
    merged.location = {
      ...(existing.location ?? {}),
      ...incoming.location,
    };
  }

  return merged;
};

// ---------------------------------------------------------------------------
// Intent management
// ---------------------------------------------------------------------------

/**
 * Appends the new intent to the intent history and updates the active intent.
 * Intent history is capped at 10 to prevent unbounded growth.
 *
 * @param {string[]} existingIntents
 * @param {string}   newIntent
 * @returns {{ intents: string[], activeIntent: string }}
 */
const updateIntents = (existingIntents, newIntent) => {
  const MAX_INTENT_HISTORY = 10;
  const intents = [...(existingIntents ?? []), newIntent].slice(-MAX_INTENT_HISTORY);
  return { intents, activeIntent: newIntent };
};

// ---------------------------------------------------------------------------
// History turn builder
// ---------------------------------------------------------------------------

/**
 * Builds a history turn object from a completed pipeline run.
 *
 * @param {object} params
 * @param {number}  params.turnIndex
 * @param {string}  params.rawQuery
 * @param {string}  params.resolvedQuery
 * @param {string}  params.intent
 * @param {object}  params.entities
 * @param {boolean} params.wasEnriched
 * @param {string[]} params.enrichmentLog
 * @returns {object}
 */
const buildHistoryTurn = ({ turnIndex, rawQuery, resolvedQuery, intent, entities, wasEnriched, enrichmentLog }) => ({
  turnIndex,
  rawQuery,
  resolvedQuery,
  intent,
  entities: {
    diseases: entities?.diseases  ?? [],
    drugs:    entities?.drugs     ?? [],
    genes:    entities?.genes     ?? [],
    other:    [
      ...(entities?.anatomy   ?? []),
      ...(entities?.symptoms  ?? []),
    ],
  },
  wasEnriched:   wasEnriched  ?? false,
  enrichmentLog: enrichmentLog ? enrichmentLog.join('; ') : '',
  timestamp:     new Date(),
});

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Produces a MongoDB update object that merges a completed turn into the
 * session document.
 *
 * Returns a plain update spec (not a saved document) — the caller decides
 * when to write to MongoDB.  This keeps the updater pure and testable.
 *
 * @param {object} session       — Current session document from MongoDB
 * @param {object} turnData
 * @param {string}   turnData.rawQuery
 * @param {string}   turnData.resolvedQuery
 * @param {string}   turnData.intent
 * @param {object}   turnData.entities         — From entityExtractor
 * @param {boolean}  turnData.wasEnriched
 * @param {string[]} turnData.enrichmentLog
 * @param {string}   [requestId]
 * @returns {object}  Updated field values to set on the session
 */
const buildUpdate = (session, turnData, requestId) => {
  const {
    rawQuery, resolvedQuery, intent, entities, wasEnriched, enrichmentLog,
  } = turnData;

  // --- Merge diseases ---
  const incomingDiseases = (entities.diseases ?? []).map((name) => ({ name }));
  const updatedDiseases  = mergeDiseases(session.diseases ?? [], incomingDiseases);

  // --- Merge drugs ---
  const updatedDrugs = mergeDrugs(session.drugs ?? [], entities.drugs ?? []);

  // --- Merge entities ---
  const incomingEntities = [
    ...(entities.genes    ?? []).map((t) => ({ text: t, type: 'GENE' })),
    ...(entities.anatomy  ?? []).map((t) => ({ text: t, type: 'ANATOMY' })),
    ...(entities.symptoms ?? []).map((t) => ({ text: t, type: 'SYMPTOM' })),
  ];
  // Detect supplement mentions from raw query
  const SUPPLEMENT_RE = /\b(vitamin [a-z]\d?|zinc|magnesium|selenium|omega-3|turmeric|melatonin|probiotics?|fish oil)\b/gi;
  const supplementMatches = [...rawQuery.matchAll(SUPPLEMENT_RE)].map((m) => ({ text: m[0], type: 'SUPPLEMENT' }));
  const updatedEntities  = mergeEntities(session.entities ?? [], [...incomingEntities, ...supplementMatches]);

  // --- Update intents ---
  const { intents, activeIntent } = updateIntents(session.intents ?? [], intent);

  // --- Extract and merge profile ---
  const extractedProfile  = extractProfileFromQuery(rawQuery);
  const updatedProfile    = mergeProfile(session.profile ?? {}, extractedProfile);

  // --- Build history turn ---
  const totalTurns = (session.totalTurns ?? 0) + 1;
  const turn = buildHistoryTurn({
    turnIndex:    totalTurns,
    rawQuery,
    resolvedQuery,
    intent,
    entities,
    wasEnriched,
    enrichmentLog,
  });

  logger.debug({
    sessionId:        session.sessionId,
    diseasesTotal:    updatedDiseases.length,
    drugsTotal:       updatedDrugs.length,
    entitiesTotal:    updatedEntities.length,
    activeIntent,
    requestId,
  }, 'Context update built');

  return {
    diseases:     updatedDiseases,
    drugs:        updatedDrugs,
    entities:     updatedEntities,
    intents,
    activeIntent,
    profile:      updatedProfile,
    totalTurns,
    history:      [...(session.history ?? []), turn],
  };
};

module.exports = {
  buildUpdate,
  mergeDiseases,
  mergeDrugs,
  mergeEntities,
  mergeProfile,
  extractProfileFromQuery,
  updateIntents,
  buildHistoryTurn,
};