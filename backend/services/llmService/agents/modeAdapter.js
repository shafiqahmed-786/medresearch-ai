'use strict';

/**
 * agents/modeAdapter.js
 *
 * Rewrites prose fields for the target audience mode.
 *
 * What it changes:
 *   - conditionOverview text
 *   - researchInsights[].finding text
 *   - whyThisMatters.practicalTakeaway text
 *   - whyThisMatters.caveat text
 *   - clinicalTrials[].keyEligibility text
 *
 * What it preserves exactly:
 *   - All [N] citation markers (not removed or renumbered)
 *   - evidenceStrength values
 *   - sourceIds / sourceId arrays
 *   - riskLevel
 *   - trialId, phase, status, title
 *   - insufficientEvidence flag
 *   - _verificationReport
 *
 * If the mode is the same as what synthesis already produced, this agent
 * returns the input unchanged — no unnecessary LLM call.
 *
 * Fallback strategy:
 *   If the LLM call fails or produces unusable output, the original
 *   verified response is returned unchanged.  The user gets the correct
 *   information in the wrong reading level — far better than an error.
 */

const { buildAdapterPrompt } = require('../promptBuilder');
const { generateJson }       = require('../ollamaClient');
const { createChildLogger }  = require('../../../config/logger');

const logger = createChildLogger('modeAdapter');

// ---------------------------------------------------------------------------
// Field extraction / merging helpers
// ---------------------------------------------------------------------------

/**
 * Merges adapted prose fields back into the original verified response.
 * Only overwrites fields that exist in both the original and the adapted output.
 * All non-prose fields are taken from the original (never the adapted output).
 *
 * @param {object} original   — Verified response
 * @param {object} adapted    — Adapted output from LLM
 * @returns {object}
 */
const mergeAdapted = (original, adapted) => {
  // --- conditionOverview ---
  const overview = (typeof adapted?.conditionOverview === 'string' && adapted.conditionOverview.length > 20)
    ? adapted.conditionOverview
    : original.conditionOverview;

  // --- researchInsights ---
  const insights = (original.researchInsights ?? []).map((orig, i) => {
    const adaptedInsight = adapted?.researchInsights?.[i];
    return {
      ...orig, // Preserve all structural fields from original
      finding: (typeof adaptedInsight?.finding === 'string' && adaptedInsight.finding.length > 10)
        ? adaptedInsight.finding
        : orig.finding,
    };
  });

  // --- clinicalTrials ---
  const trials = (original.clinicalTrials ?? []).map((orig, i) => {
    const adaptedTrial = adapted?.clinicalTrials?.[i];
    return {
      ...orig,
      keyEligibility: (typeof adaptedTrial?.keyEligibility === 'string' && adaptedTrial.keyEligibility.length > 5)
        ? adaptedTrial.keyEligibility
        : orig.keyEligibility,
    };
  });

  // --- whyThisMatters ---
  const wtm = original.whyThisMatters ? {
    ...original.whyThisMatters, // Preserve riskLevel, sourceIds
    practicalTakeaway: (typeof adapted?.whyThisMatters?.practicalTakeaway === 'string')
      ? adapted.whyThisMatters.practicalTakeaway
      : original.whyThisMatters.practicalTakeaway,
    caveat: (typeof adapted?.whyThisMatters?.caveat === 'string')
      ? adapted.whyThisMatters.caveat
      : original.whyThisMatters.caveat,
  } : null;

  return {
    ...original, // Preserve all non-prose fields
    conditionOverview: overview,
    researchInsights:  insights,
    clinicalTrials:    trials,
    whyThisMatters:    wtm,
  };
};

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/**
 * Adapts the verified response for the target mode.
 *
 * @param {object}                 verifiedResponse
 * @param {'research'|'patient'}   mode
 * @param {string}                 synthesisMode  — Mode used during synthesis
 * @param {string}                 [requestId]
 * @returns {Promise<object>}
 */
const adapt = async (verifiedResponse, mode, synthesisMode = 'research', requestId) => {
  // No adaptation needed if modes match
  if (mode === synthesisMode) {
    logger.debug({ mode, requestId }, 'Mode adapter: no-op (synthesis mode matches target)');
    return { ...verifiedResponse, _mode: mode };
  }

  // No adaptation for insufficient evidence — nothing to rewrite
  if (verifiedResponse.insufficientEvidence) {
    return { ...verifiedResponse, _mode: mode };
  }

  logger.info({ from: synthesisMode, to: mode, requestId }, 'Mode adapter started');
  const start = Date.now();

  const verifiedJson = JSON.stringify(verifiedResponse, null, 0);
  const { system, user } = buildAdapterPrompt(verifiedJson, mode);

  let adapted;
  try {
    adapted = await generateJson({ system, user, role: 'adaptation', requestId });
  } catch (err) {
    logger.warn({
      message:  err.message,
      requestId,
    }, 'Mode adapter LLM failed — returning synthesis output unchanged');
    return { ...verifiedResponse, _mode: synthesisMode, _adapterFailed: true };
  }

  const result = mergeAdapted(verifiedResponse, adapted);

  logger.info({
    mode,
    elapsedMs: Date.now() - start,
    requestId,
  }, 'Mode adapter complete');

  return { ...result, _mode: mode };
};

module.exports = { adapt, mergeAdapted };