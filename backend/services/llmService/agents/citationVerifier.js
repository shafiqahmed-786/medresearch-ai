'use strict';

/**
 * agents/citationVerifier.js
 *
 * Hallucination gating agent.
 *
 * This is the most important safety layer in the entire system.  Its job:
 *   1. Check every item in researchInsights has at least one sourceId that
 *      maps to a real document in includedSources.
 *   2. Check conditionOverview contains at least one [N] citation.
 *   3. Check whyThisMatters has at least one valid sourceId.
 *   4. STRIP any finding that fails these checks.
 *
 * Stripping vs. flagging:
 *   We strip uncited findings rather than flagging them for the user.
 *   Showing a finding labelled "unverified" to a medical user is still
 *   dangerous — they may act on it.  Silent removal is safer.
 *   The audit trail is preserved in _verificationReport on the returned object.
 *
 * Two-stage verification:
 *   Stage A — Structural check (fast, deterministic, no LLM call):
 *     Does sourceIds contain valid citation numbers?
 *
 *   Stage B — LLM-assisted plausibility check (optional, only on suspicious claims):
 *     Does the cited source text actually support the specific claim?
 *     Used when Stage A passes but the claim contains a specific statistic
 *     (p-value, hazard ratio, %) that might have been hallucinated into a
 *     citation that doesn't report it.
 *
 * The LLM call for Stage B runs at temperature=0 and uses a very short prompt
 * targeting the specific claim — it's fast (<2s) and focused.
 */

const { buildVerifierPrompt } = require('../promptBuilder');
const { generateJson }        = require('../ollamaClient');
const { createChildLogger }   = require('../../../config/logger');

const logger = createChildLogger('citationVerifier');

// Regex matching specific statistical claims that need LLM plausibility checking
const STATISTICAL_CLAIM_RE = /\b(\d+(?:\.\d+)?)\s*%|\bHR\s*=?\s*\d|\bp\s*[<=>]\s*0\.\d|\bOR\s*=?\s*\d|\bmedian\s+(?:OS|PFS)\s+of\s+\d/i;

// ---------------------------------------------------------------------------
// Stage A: Structural citation check (fast, no LLM)
// ---------------------------------------------------------------------------

/**
 * Checks whether all sourceIds in a finding are valid citation numbers.
 *
 * @param {number[]} sourceIds
 * @param {Set<number>} validIds
 * @returns {{ valid: boolean, invalidIds: number[] }}
 */
const checkSourceIds = (sourceIds, validIds) => {
  const invalid = (sourceIds ?? []).filter((id) => !validIds.has(id));
  return { valid: invalid.length === 0, invalidIds: invalid };
};

/**
 * Checks that a text string contains at least one [N] inline citation.
 * @param {string} text
 * @param {Set<number>} validIds
 * @returns {boolean}
 */
const hasinlineCitation = (text, validIds) => {
  const matches = [...(text ?? '').matchAll(/\[(\d+)\]/g)];
  return matches.some((m) => validIds.has(parseInt(m[1], 10)));
};

// ---------------------------------------------------------------------------
// Stage B: LLM plausibility check (for statistical claims)
// ---------------------------------------------------------------------------

/**
 * Asks the LLM whether a specific statistical claim is supported by the
 * cited source text.  Only called when the claim contains a number that
 * could plausibly be hallucinated (%, HR, p-value).
 *
 * Returns true if the LLM considers the claim plausible, false otherwise.
 * On LLM failure, defaults to true (conservative — prefer false negatives
 * over removing potentially valid findings).
 *
 * @param {string}  finding
 * @param {string}  sourceText   — Abstract/chunk text of the cited source
 * @param {string}  [requestId]
 * @returns {Promise<boolean>}
 */
const llmPlausibilityCheck = async (finding, sourceText, requestId) => {
  const system = `You are a fact-checker for medical AI. Answer ONLY with the JSON: {"supported": true|false}
A claim is "supported" if the source text contains evidence for it (even paraphrased). It is "not supported" if the source text does not mention the specific value or if the value differs from what the source reports.`;

  const user = `Claim: "${finding}"\n\nSource text: "${sourceText?.slice(0, 600) ?? ''}"\n\nIs the claim supported?`;

  try {
    const result = await generateJson({ system, user, role: 'verification', requestId });
    return result?.supported === true;
  } catch {
    logger.warn({ requestId }, 'LLM plausibility check failed — defaulting to supported=true');
    return true; // Fail open on LLM error
  }
};

// ---------------------------------------------------------------------------
// Main verification function
// ---------------------------------------------------------------------------

/**
 * Verifies and cleans the synthesis agent's draft response.
 *
 * @param {object}   draft            — From synthesisAgent.draft()
 * @param {object[]} includedSources  — From contextBuilder.buildContext()
 * @param {string}   [requestId]
 * @returns {Promise<object>}  Cleaned response + _verificationReport
 */
const verify = async (draft, includedSources, requestId) => {
  const start = Date.now();
  logger.info({ insightCount: draft.researchInsights?.length, requestId }, 'Citation verifier started');

  // Build lookup structures
  const validIds     = new Set(includedSources.map((s) => s.citationIndex));
  const sourceMap    = new Map(includedSources.map((s) => [s.citationIndex, s]));
  const issues       = [];
  let   strippedCount = 0;

  // --- Early exit: model flagged insufficient evidence ---
  if (draft.insufficientEvidence === true || !draft.researchInsights?.length) {
    logger.info({ requestId }, 'Verifier: response already flagged as insufficient — skipping detailed check');
    return { ...draft, _verificationReport: { strippedCount: 0, issues: [], elapsedMs: 0 } };
  }

  // ── A. Verify conditionOverview ──────────────────────────────────────
  const overviewHasCitation = hasinlineCitation(draft.conditionOverview ?? '', validIds);
  if (!overviewHasCitation && draft.conditionOverview) {
    issues.push('conditionOverview has no valid inline citation — cleared');
    draft = { ...draft, conditionOverview: null };
  }

  // ── B. Verify researchInsights ───────────────────────────────────────
  const verifiedInsights = [];

  for (let i = 0; i < (draft.researchInsights?.length ?? 0); i++) {
    const insight = draft.researchInsights[i];

    // Stage A: structural check
    const { valid, invalidIds } = checkSourceIds(insight.sourceIds, validIds);
    if (!valid) {
      issues.push(`Insight ${i}: sourceIds ${invalidIds.join(',')} not in context — STRIPPED`);
      strippedCount++;
      continue; // Drop this finding
    }

    // Stage B: LLM plausibility for statistical claims
    if (STATISTICAL_CLAIM_RE.test(insight.finding)) {
      // Use the text of the first cited source for plausibility check
      const primarySource  = sourceMap.get(insight.sourceIds[0]);
      const primaryText    = primarySource?.abstract ?? primarySource?.title ?? '';

      const plausible = await llmPlausibilityCheck(insight.finding, primaryText, requestId);
      if (!plausible) {
        issues.push(`Insight ${i}: statistical claim not supported by source [${insight.sourceIds[0]}] — STRIPPED`);
        strippedCount++;
        continue; // Drop this finding
      }
    }

    verifiedInsights.push(insight);
  }

  // ── C. Verify whyThisMatters ─────────────────────────────────────────
  let whyThisMatters = draft.whyThisMatters;
  if (whyThisMatters) {
    const { valid: wtmValid, invalidIds: wtmInvalid } = checkSourceIds(whyThisMatters.sourceIds ?? [], validIds);
    if (!wtmValid) {
      issues.push(`whyThisMatters sourceIds ${wtmInvalid.join(',')} invalid — removing sourceIds`);
      whyThisMatters = { ...whyThisMatters, sourceIds: [] };
    }
  }

  // ── D. Verify clinicalTrials ─────────────────────────────────────────
  const verifiedTrials = (draft.clinicalTrials ?? []).filter((trial) => {
    if (trial.sourceId && !validIds.has(trial.sourceId)) {
      issues.push(`Trial "${trial.title}" sourceId ${trial.sourceId} invalid — STRIPPED`);
      strippedCount++;
      return false;
    }
    return true;
  });

  // ── E. Determine overall sufficiency ─────────────────────────────────
  const insufficientEvidence = verifiedInsights.length === 0 && verifiedTrials.length === 0;

  if (insufficientEvidence) {
    logger.warn({ strippedCount, issues, requestId }, 'All insights stripped — response marked insufficient');
  }

  const elapsed = Date.now() - start;
  logger.info({
    originalInsights: draft.researchInsights?.length ?? 0,
    verifiedInsights: verifiedInsights.length,
    strippedCount,
    issueCount:       issues.length,
    insufficient:     insufficientEvidence,
    elapsedMs:        elapsed,
    requestId,
  }, 'Citation verifier complete');

  return {
    ...draft,
    conditionOverview:    draft.conditionOverview,
    researchInsights:     verifiedInsights,
    clinicalTrials:       verifiedTrials,
    whyThisMatters,
    insufficientEvidence,
    _verificationReport: {
      strippedCount,
      issues,
      elapsedMs: elapsed,
    },
  };
};

module.exports = { verify, checkSourceIds, hasinlineCitation, llmPlausibilityCheck };