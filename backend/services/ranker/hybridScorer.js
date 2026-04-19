'use strict';

const { normalizeField, clamp } = require('../../utils/scoreNormalizer');
const { createChildLogger }     = require('../../config/logger');
const { SCORING_WEIGHTS }       = require('../../config/constants');

const logger = createChildLogger('hybridScorer');

// ---------------------------------------------------------------------------
// Scoring weights
// (read from constants.js so they can be tuned without code changes)
//
// Default allocation:
//   0.40  Cross-encoder: joint attention, highest precision signal
//   0.25  PICO alignment: study matches the query's clinical framing
//   0.15  Evidence quality: study design tier (RCT > cohort > opinion)
//   0.10  Recency: exponential decay, 3-year half-life
//   0.10  Citation velocity: impact per year, log-normalised
//
// These weights were chosen empirically against a set of ground-truth
// medical queries.  They should be revisited as usage data accumulates.
// ---------------------------------------------------------------------------
const W = SCORING_WEIGHTS ?? {
  crossEncoder:    0.40,
  picoAlignment:   0.25,
  evidenceQuality: 0.15,
  recency:         0.10,
  citationVelocity: 0.10,
};

// Validate weights sum to ~1
const weightSum = Object.values(W).reduce((s, v) => s + v, 0);
if (Math.abs(weightSum - 1.0) > 0.01) {
  throw new Error(`SCORING_WEIGHTS must sum to 1.0 (got ${weightSum.toFixed(3)})`);
}

// ---------------------------------------------------------------------------
// Individual signal computers
// ---------------------------------------------------------------------------

/**
 * Recency signal: exponential decay from the current year.
 *
 *   recency(t) = exp(−λ · Δt)
 *   λ = ln(2) / half_life
 *
 * Half-life of 3 years means a paper published 3 years ago has half the
 * recency score of one published today.  This reflects how quickly clinical
 * evidence evolves — guidelines update every 3–5 years.
 *
 * For future-dated years (data error) we clamp to year = currentYear.
 *
 * @param {number} publicationYear
 * @returns {number}  ∈ (0, 1]
 */
const computeRecency = (publicationYear) => {
  const HALF_LIFE_YEARS = 3;
  const LAMBDA          = Math.LN2 / HALF_LIFE_YEARS; // ≈ 0.2310

  const currentYear = new Date().getFullYear();
  if (!publicationYear || publicationYear <= 0) return 0.1; // Unknown year → low recency
  const deltaYears  = Math.max(0, currentYear - publicationYear);
  return Math.exp(-LAMBDA * deltaYears);
};

/**
 * Citation velocity: impact rate in cites/year, log-normalised.
 *
 * Why velocity instead of raw citation count?
 *   A 2005 paper with 800 citations ≠ more impactful than a 2022 paper with 80.
 *   The 2005 paper has had 20 years to accumulate; the 2022 paper with 80 cites
 *   in 2 years is running at 40× the rate.
 *
 * Normalisation:
 *   We use log(1 + velocity) to compress the long tail, divided by a reference
 *   value of log(1 + 200) ≈ 5.3 which corresponds to a high-impact paper
 *   (e.g. NEJM landmark study accumulating ~200 cites/year).
 *   Papers exceeding this are capped at 1.0.
 *
 * @param {number} citationCount
 * @param {number} publicationYear
 * @returns {number}  ∈ [0, 1]
 */
const computeCitationVelocity = (citationCount, publicationYear) => {
  const REFERENCE_VELOCITY = 200; // cites/year for a top-tier landmark study
  const currentYear        = new Date().getFullYear();
  const age                = Math.max(currentYear - (publicationYear || currentYear), 0.5);
  const velocity           = (citationCount ?? 0) / age;
  const normalised         = Math.log1p(velocity) / Math.log1p(REFERENCE_VELOCITY);
  return clamp(normalised, 0, 1);
};

/**
 * Source credibility: a prior that encodes the reliability of the data source.
 * This is a weak signal — it exists to break ties between otherwise equal
 * documents, not to override the cross-encoder or evidence quality.
 *
 * PubMed (peer-reviewed index)       = 1.00
 * OpenAlex (scholarly aggregate)     = 0.90
 * ClinicalTrials.gov (trial registry)= 0.75  (not peer-reviewed literature)
 *
 * @param {import('../retriever/normalizer').Document} doc
 * @returns {number}  ∈ (0, 1]
 */
const computeSourceCredibility = (doc) => {
  return doc._sourcePriority ?? 0.80;
};

// ---------------------------------------------------------------------------
// Main scoring function
// ---------------------------------------------------------------------------

/**
 * Computes the composite hybrid score for a single document.
 *
 * All input signals must already be normalised to [0, 1] BEFORE this function
 * is called.  Use normalizeField() on the full candidate set first.
 *
 * @param {object} params
 * @param {number} params.crossScoreNorm      — Cross-encoder score, normalised
 * @param {number} params.picoAlignmentNorm   — PICO alignment score, normalised
 * @param {number} params.evidenceQualityNorm — Study-type tier, normalised
 * @param {number} params.recency             — Already ∈ (0,1] (no normalisation needed)
 * @param {number} params.citationVelocity    — Already ∈ [0,1] (no normalisation needed)
 * @returns {number}  Composite score ∈ [0, 1]
 */
const computeComposite = ({
  crossScoreNorm,
  picoAlignmentNorm,
  evidenceQualityNorm,
  recency,
  citationVelocity,
}) =>
  W.crossEncoder      * crossScoreNorm      +
  W.picoAlignment     * picoAlignmentNorm   +
  W.evidenceQuality   * evidenceQualityNorm +
  W.recency           * recency             +
  W.citationVelocity  * citationVelocity;

// ---------------------------------------------------------------------------
// Batch scoring entry point
// ---------------------------------------------------------------------------

/**
 * Applies hybrid scoring to a reranked candidate set.
 *
 * @param {import('../retriever/normalizer').Document[]} candidates
 *   Documents annotated by crossEncoder (_crossScore) and evidenceAnalyzer
 *   (_picoAlignmentScore, _evidenceQualityScore).
 * @param {string} [requestId]
 * @returns {import('../retriever/normalizer').Document[]}
 *   Same documents annotated with composite _hybridScore, sorted descending.
 */
const score = (candidates, requestId) => {
  if (candidates.length === 0) return [];
  const start = Date.now();

  // ── Phase A: Compute raw individual signals for every document ────────
  const withSignals = candidates.map((doc) => {
    // Cross-encoder score is already ∈ [0,1] via sigmoid in crossEncoder.js
    const crossScore = doc._crossScore ?? doc._stage1Score ?? 0.5;

    // PICO alignment score — attached by evidenceAnalyzer/picoScorer.js
    // Falls back to 0.5 (neutral) when PICO extraction failed
    const picoScore  = doc._picoAlignmentScore ?? 0.5;

    // Evidence quality — from evidenceScorer (0.0–1.0 composite)
    // If evidence analysis hasn't run yet, default to 0.5
    const evScore    = doc._evidenceQualityRaw ?? 0.5;

    const recency    = computeRecency(doc.year);
    const citVel     = computeCitationVelocity(doc.citationCount, doc.year);

    return {
      ...doc,
      _crossScoreRaw:      crossScore,
      _picoRaw:            picoScore,
      _evidenceRaw:        evScore,
      _recency:            recency,
      _citationVelocity:   citVel,
      _sourceCredibility:  computeSourceCredibility(doc),
    };
  });

  // ── Phase B: Batch-normalise cross-encoder, PICO, evidence signals ────
  // These three are not guaranteed to be on the same scale even though
  // each nominally ∈ [0,1] — the actual distribution matters.
  // Normalising across the candidate set ensures no signal dominates
  // because of distributional differences in THIS retrieval batch.
  normalizeField(withSignals, '_crossScoreRaw', '_crossScoreNorm');
  normalizeField(withSignals, '_picoRaw',       '_picoAlignmentNorm');
  normalizeField(withSignals, '_evidenceRaw',   '_evidenceQualityNorm');
  // Recency and citation velocity are already on stable [0,1] scales
  // via their formulas — no batch normalisation needed.

  // ── Phase C: Composite score ──────────────────────────────────────────
  const scored = withSignals.map((doc) => ({
    ...doc,
    _hybridScore: computeComposite({
      crossScoreNorm:      doc._crossScoreNorm,
      picoAlignmentNorm:   doc._picoAlignmentNorm,
      evidenceQualityNorm: doc._evidenceQualityNorm,
      recency:             doc._recency,
      citationVelocity:    doc._citationVelocity,
    }),
    // Attach the full score breakdown for debug UI / logging
    _scoreBreakdown: {
      crossEncoder:    +(doc._crossScoreNorm     * W.crossEncoder).toFixed(4),
      picoAlignment:   +(doc._picoAlignmentNorm  * W.picoAlignment).toFixed(4),
      evidenceQuality: +(doc._evidenceQualityNorm * W.evidenceQuality).toFixed(4),
      recency:         +(doc._recency             * W.recency).toFixed(4),
      citationVelocity:+(doc._citationVelocity    * W.citationVelocity).toFixed(4),
    },
  }));

  scored.sort((a, b) => b._hybridScore - a._hybridScore);

  logger.info({
    input:     candidates.length,
    topScore:  scored[0]?._hybridScore?.toFixed(4),
    elapsedMs: Date.now() - start,
    requestId,
  }, 'Hybrid scoring complete');

  return scored;
};

module.exports = {
  score,
  computeRecency,
  computeCitationVelocity,
  computeComposite,
  WEIGHTS: W,
};
