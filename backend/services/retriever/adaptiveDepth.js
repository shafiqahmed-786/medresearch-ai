'use strict';

const { FETCH_DEPTH, INTENT_TYPES } = require('../../config/constants');

/**
 * Intents that require deeper retrieval because they involve comparisons,
 * multi-arm designs, or comprehensive evidence surveys.
 */
const DEEP_INTENT_TYPES = new Set([
  INTENT_TYPES.COMPARISON,
  INTENT_TYPES.TREATMENT_OPTIONS,
  INTENT_TYPES.PROGNOSIS,
]);

/**
 * Intents for which ClinicalTrials results are the primary output.
 * Shift fetch budget toward trials and reduce literature fetches.
 */
const TRIAL_HEAVY_INTENTS = new Set([
  INTENT_TYPES.TRIAL_SEARCH,
]);

/**
 * Calculates per-source result depth limits based on query complexity.
 *
 * Complexity signals:
 *   - Number of distinct disease entities           → more entities → more papers
 *   - Presence of a PICO comparator                → comparative query → more papers
 *   - Intent type (COMPARISON, TREATMENT_OPTIONS)  → wider survey needed
 *   - Trial-focused intent                         → more trial results, fewer papers
 *
 * Returned depths are hard-clamped to the min/max bounds in constants.js so
 * callers never need to guard against out-of-range values.
 *
 * @param {import('./index').ProcessedQuery} processedQuery
 * @returns {{ pubmed: number, openAlex: number, trials: number }}
 *
 * @example
 * // Simple single-condition query
 * calculateDepth({ entities: { diseases: ['NSCLC'] }, intent: 'MECHANISM', pico: { comparator: null } })
 * // → { pubmed: 60, openAlex: 40, trials: 20 }
 *
 * // Complex comparative query with multiple entities
 * calculateDepth({ entities: { diseases: ['NSCLC', 'SCLC'] }, intent: 'COMPARISON', pico: { comparator: 'chemotherapy' } })
 * // → { pubmed: 200, openAlex: 100, trials: 50 }
 */
const calculateDepth = (processedQuery) => {
  const { entities = {}, intent, pico = {} } = processedQuery;

  const diseaseCount     = (entities.diseases  ?? []).length;
  const drugCount        = (entities.drugs     ?? []).length;
  const hasComparator    = Boolean(pico.comparator);
  const isDeepIntent     = DEEP_INTENT_TYPES.has(intent);
  const isTrialHeavy     = TRIAL_HEAVY_INTENTS.has(intent);

  // --- Complexity score (0–10) -----------------------------------------
  // Each signal contributes an additive score.  Tuning these coefficients
  // changes retrieval behaviour without touching downstream pipeline logic.
  let complexityScore = 0;
  complexityScore += Math.min(diseaseCount, 4) * 1.5;   // up to +6
  complexityScore += Math.min(drugCount,    3) * 0.5;   // up to +1.5
  complexityScore += hasComparator ? 1.5 : 0;           // +1.5 for comparisons
  complexityScore += isDeepIntent  ? 1.0 : 0;           // +1.0 for complex intents
  complexityScore  = Math.min(complexityScore, 10);

  // --- Map score to a 0–1 interpolation factor ---
  const t = complexityScore / 10;

  // --- Interpolate between min and max depth for each source -------------
  const lerp = (min, max, factor) => Math.round(min + (max - min) * factor);

  let pubmed   = lerp(FETCH_DEPTH.PUBMED.MIN,         FETCH_DEPTH.PUBMED.MAX,         t);
  let openAlex = lerp(FETCH_DEPTH.OPEN_ALEX.MIN,      FETCH_DEPTH.OPEN_ALEX.MAX,      t);
  let trials   = lerp(FETCH_DEPTH.CLINICAL_TRIALS.MIN, FETCH_DEPTH.CLINICAL_TRIALS.MAX, t);

  // --- Intent-specific overrides -----------------------------------------
  if (isTrialHeavy) {
    // For TRIAL_SEARCH, double trial depth and halve literature depth
    trials   = Math.min(trials * 2, FETCH_DEPTH.CLINICAL_TRIALS.MAX);
    pubmed   = Math.max(Math.round(pubmed   * 0.5), FETCH_DEPTH.PUBMED.MIN);
    openAlex = Math.max(Math.round(openAlex * 0.5), FETCH_DEPTH.OPEN_ALEX.MIN);
  }

  return { pubmed, openAlex, trials };
};

module.exports = { calculateDepth };
