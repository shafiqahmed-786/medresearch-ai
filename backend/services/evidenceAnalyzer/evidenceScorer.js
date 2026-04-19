'use strict';

const { createChildLogger } = require('../../config/logger');
const { EVIDENCE_TIERS }    = require('../../config/constants');

const logger = createChildLogger('evidenceScorer');

// ---------------------------------------------------------------------------
// Study-type evidence hierarchy
// ---------------------------------------------------------------------------

/**
 * Evidence-based medicine (EBM) positions study types in a hierarchy
 * from highest to lowest ability to establish causation and minimise bias.
 *
 * Each type has:
 *   tier:        Evidence tier 1–5 (higher = stronger)
 *   tierScore:   Normalised 0–1 score used in hybridScorer
 *   maxSample:   Reference sample size for "large study" bonus (varies by type)
 *   description: Used in rationale strings shown to users
 *
 * Tier 5 (score 1.0): Systematic Reviews and Meta-Analyses
 *   Synthesise multiple RCTs — highest evidence for clinical recommendations.
 *
 * Tier 4 (score 0.80): Randomised Controlled Trials
 *   Gold standard for establishing causation; random allocation eliminates
 *   most confounding.
 *
 * Tier 3 (score 0.55): Prospective Cohort Studies, Multicenter Studies
 *   Observational but prospective; lower confounding than retrospective.
 *
 * Tier 2 (score 0.35): Case-Control Studies, Cross-Sectional Studies,
 *                      Retrospective Cohorts, Clinical Trial Registrations
 *   Retrospective or non-randomised; susceptible to recall/selection bias.
 *
 * Tier 1 (score 0.15): Case Reports, Expert Opinions, Editorial Reviews
 *   Lowest evidence — useful for hypothesis generation, not clinical decisions.
 */
const STUDY_HIERARCHY = {
  'Meta-Analysis':              { tier: 5, tierScore: 1.00, maxSample: 50000,  description: 'meta-analysis of multiple trials' },
  'Systematic Review':          { tier: 5, tierScore: 1.00, maxSample: 50000,  description: 'systematic review' },
  'Randomized Controlled Trial':{ tier: 4, tierScore: 0.80, maxSample: 5000,   description: 'randomised controlled trial' },
  'Multicenter Study':          { tier: 4, tierScore: 0.75, maxSample: 5000,   description: 'multicentre study' },
  'Controlled Clinical Trial':  { tier: 4, tierScore: 0.72, maxSample: 2000,   description: 'controlled clinical trial' },
  'Clinical Trial Phase 4':     { tier: 3, tierScore: 0.65, maxSample: 10000,  description: 'Phase 4 post-marketing trial' },
  'Clinical Trial Phase 3':     { tier: 3, tierScore: 0.62, maxSample: 5000,   description: 'Phase 3 trial' },
  'Clinical Trial Phase 2':     { tier: 2, tierScore: 0.45, maxSample: 500,    description: 'Phase 2 trial' },
  'Clinical Trial Phase 1':     { tier: 2, tierScore: 0.38, maxSample: 100,    description: 'Phase 1 safety trial' },
  'Clinical Trial':             { tier: 3, tierScore: 0.55, maxSample: 1000,   description: 'clinical trial' },
  'Comparative Study':          { tier: 3, tierScore: 0.50, maxSample: 2000,   description: 'comparative study' },
  'Cohort Study':               { tier: 3, tierScore: 0.55, maxSample: 5000,   description: 'prospective cohort study' },
  'Case-Control':               { tier: 2, tierScore: 0.35, maxSample: 1000,   description: 'case-control study' },
  'Cross-Sectional':            { tier: 2, tierScore: 0.30, maxSample: 1000,   description: 'cross-sectional study' },
  'Review':                     { tier: 2, tierScore: 0.35, maxSample: 0,      description: 'narrative review' },
  'Journal Article':            { tier: 2, tierScore: 0.30, maxSample: 500,    description: 'peer-reviewed article' },
  'Case Report':                { tier: 1, tierScore: 0.15, maxSample: 10,     description: 'case report' },
  'Expert Opinion':             { tier: 1, tierScore: 0.10, maxSample: 0,      description: 'expert opinion' },
  'Unknown':                    { tier: 1, tierScore: 0.20, maxSample: 0,      description: 'study of unknown design' },
};

// Fallback for unrecognised study types
const DEFAULT_STUDY_TYPE_ENTRY = STUDY_HIERARCHY['Unknown'];

// ---------------------------------------------------------------------------
// Sub-signal computers
// ---------------------------------------------------------------------------

/**
 * Sample size signal: logarithmic scale relative to the reference maximum
 * for the study type.
 *
 * A small trial (n=30) in an RCT context scores worse than n=2000 in the
 * same RCT context.  But we don't penalise case reports for having n=5
 * by comparing against the RCT reference.
 *
 * For documents without a reported sample size (common — PubMed abstracts
 * rarely include it) we default to 0.4 (moderate uncertainty).
 *
 * @param {number|null} sampleSize
 * @param {number} maxSample  — Type-specific reference maximum
 * @returns {number}  ∈ [0, 1]
 */
const computeSampleSizeScore = (sampleSize, maxSample) => {
  if (!sampleSize || sampleSize <= 0) return 0.40; // Unknown — neutral default
  if (maxSample <= 0)                 return 0.50; // Type doesn't use sample size (e.g. reviews)
  return Math.min(Math.log1p(sampleSize) / Math.log1p(maxSample), 1.0);
};

/**
 * Recency modifier for evidence quality.
 * Older studies are not wrong but their findings may have been superseded
 * by newer evidence or updated guidelines.
 *
 * This is a softer version of the recency signal in hybridScorer — it applies
 * a 15 % discount per 5 years rather than exponential decay.
 *
 * @param {number} publicationYear
 * @returns {number}  ∈ [0.5, 1.0]
 */
const computeRecencyModifier = (publicationYear) => {
  const currentYear = new Date().getFullYear();
  if (!publicationYear || publicationYear <= 0) return 0.70; // Unknown year
  const yearsOld = Math.max(0, currentYear - publicationYear);
  return Math.max(0.50, 1.0 - Math.floor(yearsOld / 5) * 0.15);
};

/**
 * Peer-review signal: penalises grey literature and unreviewed sources.
 * @param {string} journal
 * @param {string} source   — 'pubmed' | 'openAlex' | 'clinicalTrials'
 * @returns {number}  0.5 | 1.0
 */
const computePeerReviewScore = (journal, source) => {
  // Trial registrations are not peer-reviewed literature
  if (source === 'clinicalTrials') return 0.50;
  // Documents with no journal name are likely preprints or grey literature
  if (!journal || journal.trim().length === 0) return 0.60;
  return 1.00;
};

/**
 * Journal prestige proxy: a coarse signal based on known high-impact journal
 * name fragments.  This is intentionally lightweight — it is a weak prior,
 * not a primary signal.  A well-run community RCT in a regional journal still
 * beats an expert opinion in Nature Medicine.
 *
 * @param {string} journal
 * @returns {number}  ∈ [1.0, 1.15] (multiplier, not additive signal)
 */
const computeJournalPrestige = (journal) => {
  if (!journal) return 1.00;
  const jl = journal.toLowerCase();
  // Tier-1 journals in medicine
  const tier1 = ['new england journal', 'lancet', 'jama', 'nature medicine', 'nejm',
                  'bmj', 'annals of internal', 'cell', 'science'];
  // Tier-2 high-impact specialty journals
  const tier2 = ['journal of clinical oncology', 'circulation', 'chest', 'gut',
                  'hepatology', 'blood', 'cancer', 'neurology', 'diabetes care'];
  if (tier1.some((t) => jl.includes(t))) return 1.15;
  if (tier2.some((t) => jl.includes(t))) return 1.08;
  return 1.00;
};

// ---------------------------------------------------------------------------
// Evidence level classification
// ---------------------------------------------------------------------------

/**
 * Maps a composite evidence score to a human-readable level.
 *
 * Thresholds are read from constants.js (EVIDENCE_TIERS) to allow easy tuning.
 * Defaults:
 *   Strong:   ≥ 0.70  — RCTs, meta-analyses, large multicentre studies
 *   Moderate: ≥ 0.40  — Cohort studies, Phase 3 trials, comparative studies
 *   Weak:     < 0.40  — Case reports, expert opinions, Phase 1 trials
 *
 * @param {number} compositeScore
 * @returns {'Strong'|'Moderate'|'Weak'}
 */
const classifyLevel = (compositeScore) => {
  const thresholds = EVIDENCE_TIERS ?? { STRONG: 0.70, MODERATE: 0.40 };
  if (compositeScore >= thresholds.STRONG)   return 'Strong';
  if (compositeScore >= thresholds.MODERATE) return 'Moderate';
  return 'Weak';
};

// ---------------------------------------------------------------------------
// Rationale builder
// ---------------------------------------------------------------------------

/**
 * Builds a human-readable rationale string explaining the evidence score.
 * Shown on every source card in the UI — allows users to understand WHY
 * a paper scored the way it did without needing to understand the formula.
 *
 * @param {import('../retriever/normalizer').Document} doc
 * @param {object} typeEntry   — From STUDY_HIERARCHY
 * @param {number} sampleScore
 * @param {number} composite
 * @param {'Strong'|'Moderate'|'Weak'} level
 * @returns {string}
 */
const buildRationale = (doc, typeEntry, sampleScore, composite, level) => {
  const parts = [];

  parts.push(`${level} evidence (${(composite * 100).toFixed(0)} / 100)`);
  parts.push(`Study design: ${typeEntry.description}`);

  if (doc.year > 0) {
    const currentYear = new Date().getFullYear();
    const age         = currentYear - doc.year;
    parts.push(age === 0 ? 'Published this year' : `Published ${doc.year} (${age} year${age === 1 ? '' : 's'} ago)`);
  }

  if (doc.citationCount > 0) {
    parts.push(`${doc.citationCount.toLocaleString()} citation${doc.citationCount !== 1 ? 's' : ''}`);
  }

  if (doc.journal) parts.push(`Published in ${doc.journal}`);

  if (sampleScore < 0.3 && typeEntry.maxSample > 0) {
    parts.push('Small or unreported sample size');
  }

  if (doc.source === 'clinicalTrials') {
    parts.push(`Trial status: ${doc.trialStatus || 'unknown'}`);
    if (doc.trialPhase) parts.push(doc.trialPhase);
  }

  return parts.join(' · ');
};

// ---------------------------------------------------------------------------
// Main scoring function
// ---------------------------------------------------------------------------

/**
 * Computes the evidence strength score for a single document.
 *
 * Composite formula:
 *   evidenceScore = (tierScore × prestige × 0.50)
 *                 + (sampleSizeScore × 0.25)
 *                 + (recencyModifier × 0.15)
 *                 + (peerReviewScore × 0.10)
 *
 * Weight rationale:
 *   0.50 Study type — most important; an RCT is inherently stronger than
 *        a case report regardless of sample size or journal.
 *   0.25 Sample size — large trials are more generalisable.
 *   0.15 Recency — a 2024 guideline supersedes a 2009 RCT.
 *   0.10 Peer review — preprints get a small discount.
 *
 * @param {import('../retriever/normalizer').Document} doc
 * @returns {{
 *   level: 'Strong'|'Moderate'|'Weak',
 *   score: number,
 *   rawComposite: number,
 *   rationale: string,
 *   tierScore: number,
 *   studyType: string,
 *   subScores: object
 * }}
 */
const score = (doc) => {
  const typeEntry    = STUDY_HIERARCHY[doc.studyType] ?? DEFAULT_STUDY_TYPE_ENTRY;

  const sampleScore  = computeSampleSizeScore(doc._sampleSize ?? doc.sampleSize, typeEntry.maxSample);
  const recencyMod   = computeRecencyModifier(doc.year);
  const peerReview   = computePeerReviewScore(doc.journal, doc.source);
  const prestige     = computeJournalPrestige(doc.journal);

  // Prestige is a multiplier on the tier score (caps net tier contribution at ~1.0)
  const adjustedTier = Math.min(typeEntry.tierScore * prestige, 1.0);

  const rawComposite =
    adjustedTier  * 0.50 +
    sampleScore   * 0.25 +
    recencyMod    * 0.15 +
    peerReview    * 0.10;

  const composite    = Math.min(rawComposite, 1.0);
  const level        = classifyLevel(composite);
  const rationale    = buildRationale(doc, typeEntry, sampleScore, composite, level);

  return {
    level,
    score:        composite,      // [0, 1] — used as _evidenceQualityRaw in hybridScorer
    rawComposite,
    rationale,
    tierScore:    typeEntry.tierScore,
    tier:         typeEntry.tier,
    studyType:    doc.studyType,
    subScores: {
      studyType:  +(adjustedTier  * 0.50).toFixed(4),
      sampleSize: +(sampleScore   * 0.25).toFixed(4),
      recency:    +(recencyMod    * 0.15).toFixed(4),
      peerReview: +(peerReview    * 0.10).toFixed(4),
    },
  };
};

// ---------------------------------------------------------------------------
// Batch scoring
// ---------------------------------------------------------------------------

/**
 * Applies evidence scoring to an array of documents.
 * Attaches evidence results to each document in-place and returns the array.
 *
 * @param {import('../retriever/normalizer').Document[]} documents
 * @param {string} [requestId]
 * @returns {import('../retriever/normalizer').Document[]}
 */
const scoreAll = (documents, requestId) => {
  let strong = 0, moderate = 0, weak = 0;

  const result = documents.map((doc) => {
    const evidence = score(doc);

    if (evidence.level === 'Strong')   strong++;
    if (evidence.level === 'Moderate') moderate++;
    if (evidence.level === 'Weak')     weak++;

    return {
      ...doc,
      _evidenceResult:      evidence,
      _evidenceLevel:       evidence.level,
      _evidenceQualityRaw:  evidence.score, // consumed by hybridScorer
      _evidenceRationale:   evidence.rationale,
    };
  });

  logger.info({
    total: documents.length,
    distribution: { strong, moderate, weak },
    requestId,
  }, 'Evidence scoring complete');

  return result;
};

module.exports = {
  score,
  scoreAll,
  classifyLevel,
  STUDY_HIERARCHY,
  computeSampleSizeScore,
  computeRecencyModifier,
};
