'use strict';

/**
 * queryExpander.js
 *
 * Generates 3–5 semantically distinct query variants from the processed query.
 *
 * Diversity is critical — five phrasings of the same query retrieve different
 * papers due to terminology variance in medical literature.  Authors may write:
 *   "non-small cell lung cancer"  OR  "NSCLC"  OR  "lung adenocarcinoma"
 *   "erlotinib"                   OR  "Tarceva"  OR  "EGFR tyrosine kinase inhibitor"
 *
 * A single query misses all the synonymous phrasings.  Five variants with
 * different synonym sets and framings maximise recall across the corpus.
 *
 * Expansion strategies (applied in order, up to MAX_VARIANTS total):
 *
 *   1. CANONICAL REWRITE  — Normalised form using UMLS preferred names.
 *                           Most precise; highest PubMed MeSH recall.
 *
 *   2. SYNONYM EXPANSION  — Key entities replaced with their most common
 *                           alternate names / abbreviations.
 *
 *   3. PICO FRAMING       — Explicit Population/Intervention/Outcome framing.
 *                           Retrieves papers that report structured trials
 *                           even if they don't use the exact query phrasing.
 *
 *   4. HYDE (Hypothetical Document Embedding) — A short passage that LOOKS LIKE
 *                           the abstract of the ideal paper.  Embedding this
 *                           passage moves the query vector toward the region of
 *                           embedding space occupied by relevant papers.
 *
 *   5. POPULATION-SPECIFIC — Adds demographic/clinical context from session
 *                           profile.  Retrieves papers matching the specific
 *                           patient subgroup when profile data is available.
 */

const { createChildLogger } = require('../../config/logger');
const { INTENT_TYPES }      = require('../../config/constants');

const logger = createChildLogger('queryExpander');

const MAX_VARIANTS = 5;
const MIN_VARIANTS = 3;

// ---------------------------------------------------------------------------
// Synonym maps
// ---------------------------------------------------------------------------

/**
 * Disease synonyms: canonical → [list of common alternate phrasings].
 * Outer key is lowercase; values include abbreviations, brand names, older terms.
 */
const DISEASE_SYNONYMS = {
  'non-small cell lung cancer':   ['nsclc', 'lung adenocarcinoma', 'lung carcinoma', 'non small cell lung carcinoma'],
  'nsclc':                        ['non-small cell lung cancer', 'lung adenocarcinoma'],
  'small cell lung cancer':       ['sclc', 'small-cell lung carcinoma', 'oat cell carcinoma'],
  'breast cancer':                ['breast carcinoma', 'mammary cancer', 'breast neoplasm'],
  'colorectal cancer':            ['crc', 'colon cancer', 'rectal cancer', 'colorectal carcinoma'],
  'myocardial infarction':        ['heart attack', 'mi', 'ami', 'acute coronary syndrome', 'acs'],
  'heart failure':                ['cardiac failure', 'congestive heart failure', 'chf', 'hfref', 'hfpef'],
  'type 2 diabetes':              ['t2dm', 'type 2 diabetes mellitus', 'noninsulin-dependent diabetes', 'adult-onset diabetes'],
  'type 1 diabetes':              ['t1dm', 'type 1 diabetes mellitus', 'insulin-dependent diabetes', 'juvenile diabetes'],
  'alzheimer':                    ['alzheimer disease', 'ad', 'senile dementia', 'alzheimers'],
  "alzheimer's disease":          ['alzheimer disease', 'ad', 'senile dementia'],
  'multiple sclerosis':           ['ms', 'disseminated sclerosis', 'demyelinating disease'],
  "parkinson's disease":          ['parkinson disease', 'pd', 'paralysis agitans'],
  'rheumatoid arthritis':         ['ra', 'inflammatory arthritis', 'ra arthritis'],
  'atrial fibrillation':          ['afib', 'af', 'auricular fibrillation'],
  'copd':                         ['chronic obstructive pulmonary disease', 'emphysema', 'chronic bronchitis'],
  'acute myeloid leukemia':       ['aml', 'acute myelogenous leukemia', 'granulocytic leukemia'],
  'glioblastoma':                 ['gbm', 'glioblastoma multiforme', 'grade iv glioma'],
  'hepatocellular carcinoma':     ['hcc', 'liver cancer', 'hepatic carcinoma', 'primary liver cancer'],
  'covid-19':                     ['sars-cov-2 infection', 'coronavirus disease', 'covid'],
};

/**
 * Drug synonyms: generic name → [brand name, drug class, mechanism description].
 */
const DRUG_SYNONYMS = {
  'erlotinib':       ['tarceva', 'egfr inhibitor', 'egfr tyrosine kinase inhibitor', 'egfr-tki'],
  'osimertinib':     ['tagrisso', 'third-generation egfr inhibitor', 'egfr t790m inhibitor'],
  'pembrolizumab':   ['keytruda', 'pd-1 inhibitor', 'anti-pd-1 antibody', 'immune checkpoint inhibitor'],
  'nivolumab':       ['opdivo', 'pd-1 inhibitor', 'anti-pd-1'],
  'atezolizumab':    ['tecentriq', 'pd-l1 inhibitor', 'anti-pd-l1'],
  'trastuzumab':     ['herceptin', 'her2 antibody', 'her2-targeted therapy'],
  'bevacizumab':     ['avastin', 'anti-vegf antibody', 'vegf inhibitor'],
  'imatinib':        ['gleevec', 'glivec', 'bcr-abl inhibitor', 'tyrosine kinase inhibitor'],
  'metformin':       ['glucophage', 'biguanide', 'glp-1'],
  'semaglutide':     ['ozempic', 'wegovy', 'glp-1 receptor agonist'],
  'atorvastatin':    ['lipitor', 'statin', 'hmg-coa reductase inhibitor'],
  'apixaban':        ['eliquis', 'factor xa inhibitor', 'direct oral anticoagulant', 'doac'],
};

/**
 * Intent-to-clinical-framing map.
 * Provides the MeSH-style clinical vocabulary that PubMed indexes for each intent.
 */
const INTENT_CLINICAL_TERMS = {
  [INTENT_TYPES.TREATMENT_OPTIONS]: ['therapeutics', 'drug therapy', 'treatment outcome', 'clinical efficacy'],
  [INTENT_TYPES.PROGNOSIS]:         ['prognosis', 'overall survival', 'disease-free survival', 'mortality'],
  [INTENT_TYPES.MECHANISM]:         ['mechanism of action', 'pharmacodynamics', 'molecular target', 'signaling pathway'],
  [INTENT_TYPES.SIDE_EFFECTS]:      ['adverse effects', 'drug toxicity', 'safety profile', 'tolerability'],
  [INTENT_TYPES.COMPARISON]:        ['comparative study', 'randomized controlled trial', 'head-to-head', 'superiority'],
  [INTENT_TYPES.TRIAL_SEARCH]:      ['clinical trial', 'randomized trial', 'phase 3', 'multicenter study'],
  [INTENT_TYPES.DIAGNOSIS]:         ['diagnosis', 'sensitivity and specificity', 'diagnostic accuracy', 'biomarker'],
};

// ---------------------------------------------------------------------------
// Individual expansion strategies
// ---------------------------------------------------------------------------

/**
 * Strategy 1: Canonical rewrite.
 * Uses UMLS preferred names (from normalizedTerms) to produce the most
 * MeSH-compatible query phrasing.  Appends an intent-specific clinical term.
 *
 * @param {ProcessedQuery} pq
 * @returns {string|null}
 */
const canonicalRewrite = (pq) => {
  const diseases    = pq.entities.normalizedTerms?.length > 0
    ? pq.entities.normalizedTerms.slice(0, 2)
    : pq.entities.diseases.slice(0, 2);
  const drugs       = pq.entities.drugs.slice(0, 2);
  const intentTerms = INTENT_CLINICAL_TERMS[pq.intent] ?? [];
  const intentTerm  = intentTerms[0] ?? '';

  const parts = [...diseases, ...drugs];
  if (parts.length === 0) return null;
  if (intentTerm) parts.push(intentTerm);

  return parts.join(' ');
};

/**
 * Strategy 2: Synonym expansion.
 * Replaces entities with their most common alternate names.
 * This retrieves papers using different but equivalent terminology.
 *
 * @param {ProcessedQuery} pq
 * @returns {string|null}
 */
const synonymExpansion = (pq) => {
  const parts = [];

  // Expand each disease with its first synonym, or keep original
  for (const disease of pq.entities.diseases.slice(0, 2)) {
    const synonyms = DISEASE_SYNONYMS[disease.toLowerCase()];
    parts.push(synonyms?.[0] ?? disease);
  }

  // Expand each drug with its first synonym
  for (const drug of pq.entities.drugs.slice(0, 2)) {
    const synonyms = DRUG_SYNONYMS[drug.toLowerCase()];
    parts.push(synonyms?.[0] ?? drug);
  }

  // Add gene symbols (already concise — no synonym needed)
  parts.push(...pq.entities.genes.slice(0, 2));

  if (parts.length === 0) return null;

  // Append secondary intent clinical term for variation
  const intentTerms = INTENT_CLINICAL_TERMS[pq.intent] ?? [];
  if (intentTerms[1]) parts.push(intentTerms[1]);

  return parts.join(' ');
};

/**
 * Strategy 3: PICO framing.
 * Constructs an explicit Population / Intervention / Outcome query.
 * Retrieved papers must structurally match the clinical question, not just
 * mention the terms in passing.
 *
 * @param {ProcessedQuery} pq
 * @returns {string|null}
 */
const picoFraming = (pq) => {
  const { pico, entities, intent } = pq;

  // Prefer PICO fields from picoExtractor; fall back to entity lists
  const population    = pico?.population    ?? entities.diseases[0]  ?? null;
  const intervention  = pico?.intervention  ?? entities.drugs[0]     ?? null;
  const outcome       = pico?.outcome       ?? (INTENT_CLINICAL_TERMS[intent] ?? [])[0] ?? null;
  const comparator    = pico?.comparator;

  if (!population && !intervention) return null;

  const parts = [];
  if (population)   parts.push(population);
  if (intervention) parts.push(intervention);
  if (comparator)   parts.push(`versus ${comparator}`);
  if (outcome)      parts.push(outcome);

  return parts.join(' ');
};

/**
 * Strategy 4: HyDE (Hypothetical Document Embedding).
 *
 * Instead of embedding the question, we embed a SHORT PASSAGE THAT LOOKS
 * LIKE THE BEGINNING OF THE IDEAL ABSTRACT.  The passage occupies a more
 * targeted region of embedding space than the question alone.
 *
 * The passage is templated — no LLM call is required.  For production systems
 * with an LLM available, this can be upgraded to a BioMistral generation.
 *
 * @param {ProcessedQuery} pq
 * @returns {string|null}
 */
const hydeExpansion = (pq) => {
  const disease = pq.entities.diseases[0]
    ?? pq.entities.normalizedTerms?.[0]
    ?? null;
  const drug     = pq.entities.drugs[0] ?? null;
  const gene     = pq.entities.genes[0] ?? null;

  if (!disease && !drug) return null;

  // Template branches by intent
  switch (pq.intent) {
    case INTENT_TYPES.TREATMENT_OPTIONS:
      return `We investigated the efficacy and safety of ${drug ?? 'treatment'} ` +
             `in patients with ${disease ?? 'the condition'}. ` +
             `A randomised controlled trial was conducted to evaluate clinical outcomes.`;

    case INTENT_TYPES.PROGNOSIS:
      return `We report long-term survival outcomes in patients diagnosed with ` +
             `${disease ?? 'the condition'}. Overall survival and progression-free survival ` +
             `were analysed in a multicentre cohort study.`;

    case INTENT_TYPES.MECHANISM:
      return `The molecular mechanism of ${drug ?? 'the agent'} in ${disease ?? 'cancer'} ` +
             `involves ${gene ? `the ${gene} signalling pathway` : 'downstream signalling cascades'}. ` +
             `Pharmacodynamic studies demonstrated dose-dependent inhibition.`;

    case INTENT_TYPES.SIDE_EFFECTS:
      return `Adverse events associated with ${drug ?? 'treatment'} were systematically ` +
             `evaluated in patients with ${disease ?? 'the condition'}. ` +
             `Toxicity grading was performed using CTCAE criteria.`;

    case INTENT_TYPES.COMPARISON:
      return `This head-to-head randomised trial compared ${pq.entities.drugs[0] ?? 'drug A'} ` +
             `versus ${pq.pico?.comparator ?? pq.entities.drugs[1] ?? 'standard therapy'} ` +
             `in patients with ${disease ?? 'the condition'}.`;

    case INTENT_TYPES.TRIAL_SEARCH:
      return `A phase ${pq.entities.drugs.length > 0 ? '2/3' : '2'} clinical trial ` +
             `is recruiting patients with ${disease ?? 'the condition'} ` +
             `to evaluate ${drug ?? 'an investigational agent'}.`;

    case INTENT_TYPES.DIAGNOSIS:
      return `Diagnostic criteria and biomarker evaluation for ${disease ?? 'the condition'} ` +
             `were assessed. Sensitivity, specificity, and AUC were reported ` +
             `for candidate diagnostic tests.`;

    default:
      return `${disease ?? ''} ${drug ?? ''} clinical study outcomes efficacy`.trim();
  }
};

/**
 * Strategy 5: Population-specific expansion.
 * Adds patient subgroup context from the session profile or from gene/biomarker
 * entities.  Retrieves papers about the specific patient population rather than
 * the disease in general.
 *
 * @param {ProcessedQuery} pq
 * @returns {string|null}
 */
const populationSpecific = (pq) => {
  const disease    = pq.entities.diseases[0]  ?? null;
  const drug       = pq.entities.drugs[0]     ?? null;
  const gene       = pq.entities.genes[0]     ?? null;
  const { profile } = pq;

  if (!disease) return null;

  const parts = [disease];

  // Add gene/biomarker context (most specific — filters to a molecular subgroup)
  if (gene) parts.push(`${gene} mutation`);
  if (gene) parts.push(`${gene}-positive`);

  // Add drug
  if (drug) parts.push(drug);

  // Add demographic context from profile if available
  if (profile?.age) {
    const ageGroup = profile.age < 40  ? 'young adult patients'
                   : profile.age < 65  ? 'adult patients'
                   :                     'elderly patients';
    parts.push(ageGroup);
  }

  // Add intent-specific suffix
  const intentTerms = INTENT_CLINICAL_TERMS[pq.intent] ?? [];
  if (intentTerms[2]) parts.push(intentTerms[2]);

  if (parts.length <= 1) return null;
  return parts.join(' ');
};

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * @typedef {object} ProcessedQuery
 * @property {string}   rawQuery
 * @property {EntitySet} entities
 * @property {string}   intent
 * @property {object}   pico
 * @property {string[]} [entities.normalizedTerms] — From umlsNormalizer
 * @property {object}   [profile] — From session context
 */

/**
 * Generates 3–5 expanded query variants.
 *
 * Deduplication: identical or near-identical variants are discarded so the
 * retriever gets genuinely different search strings.
 *
 * Edge cases:
 *   - No entities found → falls back to cleaned raw query × MIN_VARIANTS
 *   - Only 1 disease, no drugs → canonical + synonym + HyDE (3 variants)
 *   - All strategies produce null → returns raw query repeated 3×
 *
 * @param {ProcessedQuery} processedQuery
 * @param {string}         [requestId]
 * @returns {string[]}  3–5 non-empty, unique query strings
 */
const expand = (processedQuery, requestId) => {
  const { rawQuery, entities } = processedQuery;

  // --- Guard: no entities at all ---
  const hasEntities = (
    (entities.diseases?.length ?? 0) > 0 ||
    (entities.drugs?.length    ?? 0) > 0 ||
    (entities.genes?.length    ?? 0) > 0
  );

  if (!hasEntities) {
    logger.warn({ requestId }, 'queryExpander: no entities found — using raw query as all variants');
    // Clean the raw query and return it twice with minor intent suffixes
    const clean     = rawQuery.trim();
    const intentKW  = (INTENT_CLINICAL_TERMS[processedQuery.intent] ?? [])[0] ?? '';
    const variants  = [clean];
    if (intentKW) variants.push(`${clean} ${intentKW}`);
    variants.push(`${clean} clinical study`);
    return variants.slice(0, MAX_VARIANTS);
  }

  // --- Run all strategies ---
  const candidates = [
    canonicalRewrite(processedQuery),
    synonymExpansion(processedQuery),
    picoFraming(processedQuery),
    hydeExpansion(processedQuery),
    populationSpecific(processedQuery),
  ].filter(Boolean); // remove nulls

  // --- Deduplicate ---
  // Two variants are "duplicates" if they share > 80% of their tokens.
  const unique = deduplicateVariants(candidates);

  // --- Ensure minimum ---
  if (unique.length < MIN_VARIANTS) {
    // Pad with raw query variants using different intent framings
    const intentTerms = INTENT_CLINICAL_TERMS[processedQuery.intent] ?? [];
    const disease = entities.diseases[0] ?? rawQuery.trim();
    for (const term of intentTerms) {
      if (unique.length >= MIN_VARIANTS) break;
      const candidate = `${disease} ${term}`;
      if (!unique.includes(candidate)) unique.push(candidate);
    }
    // Last resort: the raw query itself
    if (unique.length < MIN_VARIANTS && !unique.includes(rawQuery.trim())) {
      unique.push(rawQuery.trim());
    }
  }

  const final = unique.slice(0, MAX_VARIANTS);

  logger.debug({
    variants:    final.length,
    strategy:    'canonical+synonym+pico+hyde+population',
    intent:      processedQuery.intent,
    requestId,
  }, 'Query expansion complete');

  return final;
};

// ---------------------------------------------------------------------------
// Deduplication helper
// ---------------------------------------------------------------------------

/**
 * Deduplicates query variants using token-level Jaccard similarity.
 * Variants with ≥ 80% token overlap are considered duplicates — the first
 * occurrence is kept.
 *
 * @param {string[]} variants
 * @param {number}   threshold  — Jaccard threshold (default 0.80)
 * @returns {string[]}
 */
const deduplicateVariants = (variants, threshold = 0.80) => {
  const tokenSets = variants.map((v) =>
    new Set(v.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((t) => t.length >= 2))
  );

  const kept = [];
  const keptSets = [];

  for (let i = 0; i < variants.length; i++) {
    const candidate = tokenSets[i];
    let isDuplicate = false;

    for (const existing of keptSets) {
      const intersection = [...candidate].filter((t) => existing.has(t)).length;
      const union        = new Set([...candidate, ...existing]).size;
      if (union > 0 && intersection / union >= threshold) {
        isDuplicate = true;
        break;
      }
    }

    if (!isDuplicate) {
      kept.push(variants[i]);
      keptSets.push(candidate);
    }
  }

  return kept;
};

module.exports = {
  expand,
  canonicalRewrite,
  synonymExpansion,
  picoFraming,
  hydeExpansion,
  populationSpecific,
  deduplicateVariants,
  DISEASE_SYNONYMS,
  DRUG_SYNONYMS,
};
