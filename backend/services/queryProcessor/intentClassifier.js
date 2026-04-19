'use strict';

/**
 * intentClassifier.js
 *
 * Classifies a medical query into one of seven intent types using a
 * two-pass scoring approach:
 *
 *   Pass 1 — Keyword/phrase pattern matching (O(n) per query)
 *            Scores each intent against the query text.
 *
 *   Pass 2 — Entity-type heuristics
 *            Boosts or penalises intents based on what entities were found.
 *            e.g. presence of a gene name boosts MECHANISM intent;
 *                 presence of multiple drugs boosts COMPARISON intent.
 *
 * Outputs a ranked list of intents with scores, and the primary intent type
 * as a string constant consumed by adaptiveDepth, queryExpander, and
 * promptBuilder.
 *
 * Intent taxonomy:
 *   TREATMENT_OPTIONS   — "what can be done?" — widest evidence survey
 *   PROGNOSIS           — "what will happen?" — survival, recurrence data
 *   MECHANISM           — "how does it work?" — pathophysiology, MOA
 *   SIDE_EFFECTS        — "what are the risks?" — adverse events, toxicity
 *   COMPARISON          — "A vs B?" — head-to-head evidence
 *   TRIAL_SEARCH        — "are there trials?" — ClinicalTrials-heavy retrieval
 *   DIAGNOSIS           — "how is it diagnosed?" — biomarkers, criteria
 */

const { createChildLogger } = require('../../config/logger');
const { INTENT_TYPES }      = require('../../config/constants');

const logger = createChildLogger('intentClassifier');

// ---------------------------------------------------------------------------
// Scoring patterns
// ---------------------------------------------------------------------------

/**
 * Each intent has:
 *   keywords  — exact lowercase words/phrases (OR logic; any match scores)
 *   phrases   — multi-word fragments (OR logic; positional — checked via includes)
 *   negations — if any of these are present, subtract from this intent's score
 *               (prevents "no side effects" from triggering SIDE_EFFECTS)
 *
 * Scores are additive; each matched keyword = 1 point, each matched phrase = 2 points.
 */
const INTENT_PATTERNS = {
  [INTENT_TYPES.TREATMENT_OPTIONS]: {
    keywords: [
      'treatment', 'therapy', 'treat', 'manage', 'cure', 'options',
      'regimen', 'protocol', 'first-line', 'second-line', 'adjuvant',
      'neoadjuvant', 'palliative', 'chemotherapy', 'immunotherapy',
      'targeted therapy', 'radiation', 'surgery', 'resection',
    ],
    phrases: [
      'how to treat', 'what are the treatments', 'treatment options',
      'best treatment', 'standard of care', 'what can i take',
      'what drugs are used', 'how is it treated', 'therapeutic options',
    ],
    negations: [],
  },

  [INTENT_TYPES.PROGNOSIS]: {
    keywords: [
      'prognosis', 'survival', 'mortality', 'morbidity', 'recurrence',
      'relapse', 'remission', 'life expectancy', 'outcome', 'outcomes',
      'progression', 'progression-free', 'overall survival', 'os',
      'disease-free', 'dfs', 'pfs', 'five-year', '5-year', 'fatal',
    ],
    phrases: [
      'how long will', 'what is the prognosis', 'survival rate',
      'chance of survival', 'will it come back', 'how serious is',
      'what are the chances', 'stage 4', 'advanced stage', 'end stage',
      'long term outcomes', 'long-term outcomes',
    ],
    negations: [],
  },

  [INTENT_TYPES.MECHANISM]: {
    keywords: [
      'mechanism', 'pathophysiology', 'pathogenesis', 'how does', 'why does',
      'pathway', 'signalling', 'signaling', 'molecular', 'receptor', 'inhibitor',
      'agonist', 'antagonist', 'expression', 'mutation', 'gene', 'protein',
      'enzyme', 'biomarker', 'pharmacodynamics', 'pharmacokinetics', 'moa',
      'mode of action', 'downstream', 'upstream', 'cascade',
    ],
    phrases: [
      'how does it work', 'mechanism of action', 'why is it effective',
      'what does it target', 'molecular basis', 'cellular mechanism',
      'how does the drug', 'mode of action',
    ],
    negations: [],
  },

  [INTENT_TYPES.SIDE_EFFECTS]: {
    keywords: [
      'side effect', 'side effects', 'adverse', 'toxicity', 'tolerability',
      'safety', 'risk', 'complication', 'comorbidity', 'interaction',
      'contraindication', 'overdose', 'hepatotoxicity', 'nephrotoxicity',
      'cardiotoxicity', 'neuropathy', 'myelosuppression', 'immunosuppression',
    ],
    phrases: [
      'side effects of', 'adverse events', 'is it safe', 'safety profile',
      'what are the risks', 'drug interactions', 'is it dangerous',
      'what happens if', 'long term side effects', 'does it cause',
    ],
    negations: ['no side effects', 'minimal side effects', 'without side effects'],
  },

  [INTENT_TYPES.COMPARISON]: {
    keywords: [
      'vs', 'versus', 'compared to', 'compared with', 'comparison',
      'better than', 'worse than', 'difference between', 'superior',
      'inferior', 'non-inferior', 'equivalent', 'alternative',
      'head-to-head', 'switching', 'switch from',
    ],
    phrases: [
      'vs.', 'or', 'which is better', 'what is the difference',
      'compare', 'both drugs', 'two drugs', 'combination vs',
      'monotherapy vs', 'dual therapy', 'triple therapy vs',
    ],
    negations: [],
  },

  [INTENT_TYPES.TRIAL_SEARCH]: {
    keywords: [
      'clinical trial', 'trial', 'study', 'enroll', 'enrolment', 'recruiting',
      'participate', 'eligibility', 'eligible', 'phase 1', 'phase 2', 'phase 3',
      'phase i', 'phase ii', 'phase iii', 'rct', 'randomized', 'randomised',
      'investigational', 'experimental', 'compassionate use', 'nct',
    ],
    phrases: [
      'is there a trial', 'are there trials', 'can i join a study',
      'open trials', 'recruiting trial', 'find a trial', 'available trials',
      'how to join', 'clinical study', 'experimental treatment',
    ],
    negations: [],
  },

  [INTENT_TYPES.DIAGNOSIS]: {
    keywords: [
      'diagnos', 'diagnostic', 'diagnosis', 'test', 'biopsy', 'imaging',
      'screening', 'detection', 'staging', 'criteria', 'symptom', 'sign',
      'differential', 'workup', 'biomarker', 'marker', 'assay', 'blood test',
      'mri', 'ct scan', 'pet scan', 'ultrasound', 'pathology', 'histology',
    ],
    phrases: [
      'how is it diagnosed', 'how do doctors diagnose', 'what tests',
      'signs and symptoms', 'diagnosis criteria', 'diagnostic criteria',
      'screening for', 'can it be detected', 'early detection',
    ],
    negations: [],
  },
};

// ---------------------------------------------------------------------------
// Scoring logic
// ---------------------------------------------------------------------------

/**
 * Scores a single intent against query text.
 *
 * @param {object} pattern     — From INTENT_PATTERNS
 * @param {string} lowerQuery  — Query lowercased
 * @returns {number}  Raw score (not normalised)
 */
const scoreIntent = (pattern, lowerQuery) => {
  let score = 0;

  // Keyword matches (1 point each)
  for (const kw of pattern.keywords) {
    // Use word-boundary logic: pad query and check substring
    // Avoids "trial" matching inside "retrieval"
    const boundary = ` ${lowerQuery} `;
    if (boundary.includes(` ${kw} `) || boundary.includes(` ${kw},`) ||
        boundary.includes(` ${kw}.`) || boundary.includes(` ${kw}?`) ||
        boundary.includes(` ${kw}!`) || lowerQuery.startsWith(`${kw} `)) {
      score += 1;
    }
  }

  // Phrase matches (2 points each — stronger signal)
  for (const phrase of pattern.phrases) {
    if (lowerQuery.includes(phrase)) {
      score += 2;
    }
  }

  // Negation penalty (−3 points — actively contradicts the intent)
  for (const neg of pattern.negations) {
    if (lowerQuery.includes(neg)) {
      score -= 3;
    }
  }

  return Math.max(0, score);
};

// ---------------------------------------------------------------------------
// Entity-type heuristics
// ---------------------------------------------------------------------------

/**
 * Applies entity-type bonuses/penalties to the raw keyword scores.
 *
 * Heuristics (applied to raw scores before ranking):
 *   - Multiple drugs present → +2 COMPARISON
 *   - Gene symbol present → +2 MECHANISM
 *   - No disease entity found → −1 TREATMENT_OPTIONS, −1 PROGNOSIS
 *   - "stage" + number in query → +2 PROGNOSIS
 *   - "nct" number in query → +4 TRIAL_SEARCH (direct trial ID lookup)
 *
 * @param {Record<string, number>} rawScores — { intentType: score }
 * @param {EntitySet}              entities
 * @param {string}                 lowerQuery
 * @returns {Record<string, number>}
 */
const applyEntityHeuristics = (rawScores, entities, lowerQuery) => {
  const scores = { ...rawScores };

  // Multiple drugs → likely a comparison query
  if ((entities.drugs?.length ?? 0) >= 2) {
    scores[INTENT_TYPES.COMPARISON] = (scores[INTENT_TYPES.COMPARISON] ?? 0) + 2;
  }

  // Gene symbol present → mechanism or targeted therapy
  if ((entities.genes?.length ?? 0) >= 1) {
    scores[INTENT_TYPES.MECHANISM] = (scores[INTENT_TYPES.MECHANISM] ?? 0) + 2;
  }

  // No disease → deprioritise treatment / prognosis
  if ((entities.diseases?.length ?? 0) === 0) {
    scores[INTENT_TYPES.TREATMENT_OPTIONS] = (scores[INTENT_TYPES.TREATMENT_OPTIONS] ?? 0) - 1;
    scores[INTENT_TYPES.PROGNOSIS]         = (scores[INTENT_TYPES.PROGNOSIS]         ?? 0) - 1;
  }

  // Stage + number → prognosis
  if (/stage\s+[1-4ivx]+/i.test(lowerQuery)) {
    scores[INTENT_TYPES.PROGNOSIS] = (scores[INTENT_TYPES.PROGNOSIS] ?? 0) + 2;
  }

  // Direct NCT number → trial search
  if (/nct\d{8}/i.test(lowerQuery)) {
    scores[INTENT_TYPES.TRIAL_SEARCH] = (scores[INTENT_TYPES.TRIAL_SEARCH] ?? 0) + 4;
  }

  // Question about safety with drug → side effects
  if ((entities.drugs?.length ?? 0) >= 1 &&
      (lowerQuery.includes('safe') || lowerQuery.includes('risk') || lowerQuery.includes('dangerous'))) {
    scores[INTENT_TYPES.SIDE_EFFECTS] = (scores[INTENT_TYPES.SIDE_EFFECTS] ?? 0) + 2;
  }

  return scores;
};

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Classifies the query intent and returns a ranked result.
 *
 * @param {string}    query     — Raw query text
 * @param {EntitySet} entities  — From entityExtractor
 * @param {string}    [requestId]
 * @returns {{
 *   primary:  string,                   — Best intent type (INTENT_TYPES constant)
 *   secondary: string|null,             — Second-best intent if score ≥ 50% of primary
 *   ranked:   Array<{ intent, score }>  — All intents sorted by score
 *   confidence: number                  — 0–1 confidence in primary classification
 * }}
 */
const classify = (query, entities, requestId) => {
  if (!query || typeof query !== 'string' || query.trim().length === 0) {
    logger.warn({ requestId }, 'intentClassifier received empty query — defaulting to TREATMENT_OPTIONS');
    return {
      primary:    INTENT_TYPES.TREATMENT_OPTIONS,
      secondary:  null,
      ranked:     [],
      confidence: 0,
    };
  }

  const lowerQuery = query.toLowerCase().trim();

  // --- Pass 1: keyword scoring ---
  const rawScores = {};
  for (const [intentType, pattern] of Object.entries(INTENT_PATTERNS)) {
    rawScores[intentType] = scoreIntent(pattern, lowerQuery);
  }

  // --- Pass 2: entity heuristics ---
  const adjustedScores = applyEntityHeuristics(rawScores, entities, lowerQuery);

  // --- Rank intents ---
  const ranked = Object.entries(adjustedScores)
    .map(([intent, score]) => ({ intent, score }))
    .sort((a, b) => b.score - a.score);

  const topScore    = ranked[0]?.score ?? 0;
  const secondScore = ranked[1]?.score ?? 0;

  // --- Primary intent ---
  // If ALL scores are 0 (no keywords matched), default to TREATMENT_OPTIONS —
  // the broadest intent that returns the most useful general retrieval results.
  const primary = topScore > 0 ? ranked[0].intent : INTENT_TYPES.TREATMENT_OPTIONS;

  // --- Secondary intent ---
  // Only expose a secondary intent if the second score is meaningful relative
  // to the top (≥ 50% of primary).  A distant second is noise, not signal.
  const secondary = (topScore > 0 && secondScore >= topScore * 0.5 && secondScore > 0)
    ? ranked[1].intent
    : null;

  // --- Confidence ---
  // Confidence = how much the top intent dominates the second.
  // If top = 6, second = 1, confidence is high.
  // If top = 3, second = 3, confidence is low (ambiguous).
  const totalScore = ranked.reduce((s, r) => s + r.score, 0);
  const confidence = totalScore > 0 ? Math.min(topScore / totalScore, 1) : 0;

  logger.debug({
    primary,
    secondary,
    confidence: confidence.toFixed(2),
    topScore,
    requestId,
  }, 'Intent classification complete');

  return { primary, secondary, ranked, confidence };
};

module.exports = { classify, INTENT_PATTERNS, scoreIntent };
