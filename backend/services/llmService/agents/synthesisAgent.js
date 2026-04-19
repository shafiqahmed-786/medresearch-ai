'use strict';

/**
 * agents/synthesisAgent.js
 *
 * Primary drafting agent.  Takes the structured context built by contextBuilder
 * and produces a complete JSON draft response.
 *
 * Evidence-priority ordering:
 *   Documents are presented to the model in their ranked order (hybridScore ×
 *   evidence quality descending).  Within the JSON response schema, the model
 *   is instructed to order researchInsights by evidenceStrength (Strong first).
 *   This double-ordering — in context AND in output — ensures the strongest
 *   evidence dominates the synthesis even if the model doesn't explicitly track
 *   document order.
 *
 * Conflict injection:
 *   When contradictionDetector has flagged a conflict, the synthesis prompt
 *   includes an explicit CONFLICT ALERT before the context block.  This forces
 *   the model to address the conflict rather than silently merging contradicting
 *   studies into one confident-sounding paragraph.
 *
 * Insufficient evidence handling:
 *   If the model cannot find evidence for ANY section of the schema, it sets
 *   insufficientEvidence: true and returns null for that section.
 *   The service layer checks this flag before returning to the client.
 */

const { buildResearchSynthesisPrompt, buildPatientSynthesisPrompt } = require('../promptBuilder');
const { generateJson } = require('../ollamaClient');
const { createChildLogger } = require('../../../config/logger');

const logger = createChildLogger('synthesisAgent');

// ---------------------------------------------------------------------------
// Response validation
// ---------------------------------------------------------------------------

/**
 * Validates that the parsed response matches the expected schema.
 * Throws descriptively on any missing required field.
 *
 * We validate shape only — content verification is the verifier agent's job.
 *
 * @param {object} parsed
 * @returns {{ valid: boolean, errors: string[] }}
 */
const validateSchema = (parsed) => {
  const errors = [];

  if (typeof parsed !== 'object' || parsed === null) {
    return { valid: false, errors: ['Response is not a JSON object'] };
  }

  if (typeof parsed.conditionOverview !== 'string' && parsed.conditionOverview !== null) {
    errors.push('conditionOverview must be string or null');
  }

  if (!Array.isArray(parsed.researchInsights)) {
    errors.push('researchInsights must be an array');
  } else {
    parsed.researchInsights.forEach((item, i) => {
      if (typeof item.finding !== 'string') {
        errors.push(`researchInsights[${i}].finding must be string`);
      }
      if (!['Strong', 'Moderate', 'Weak'].includes(item.evidenceStrength)) {
        errors.push(`researchInsights[${i}].evidenceStrength must be Strong|Moderate|Weak`);
      }
      if (!Array.isArray(item.sourceIds) || item.sourceIds.length === 0) {
        errors.push(`researchInsights[${i}].sourceIds must be a non-empty array`);
      }
    });
  }

  if (!Array.isArray(parsed.clinicalTrials)) {
    errors.push('clinicalTrials must be an array');
  }

  if (typeof parsed.whyThisMatters !== 'object' || parsed.whyThisMatters === null) {
    errors.push('whyThisMatters must be an object or null');
  }

  if (typeof parsed.insufficientEvidence !== 'boolean') {
    errors.push('insufficientEvidence must be boolean');
  }

  return { valid: errors.length === 0, errors };
};

/**
 * Attempts to repair common model errors in the parsed object:
 *   - Missing sourceIds → []  (verifier will flag these)
 *   - Invalid evidenceStrength → 'Moderate' (safe fallback)
 *   - Missing insufficientEvidence → false
 *
 * @param {object} parsed
 * @returns {object}
 */
const repairResponse = (parsed) => {
  const repaired = { ...parsed };

  repaired.insufficientEvidence = repaired.insufficientEvidence ?? false;

  if (Array.isArray(repaired.researchInsights)) {
    repaired.researchInsights = repaired.researchInsights.map((insight) => ({
      finding:         insight.finding         ?? '',
      evidenceStrength: ['Strong', 'Moderate', 'Weak'].includes(insight.evidenceStrength)
        ? insight.evidenceStrength
        : 'Moderate',
      sourceIds:       Array.isArray(insight.sourceIds) ? insight.sourceIds : [],
      confidence:      ['high', 'medium', 'low'].includes(insight.confidence)
        ? insight.confidence
        : 'medium',
      conflictNote:    insight.conflictNote ?? null,
    }));
  }

  if (Array.isArray(repaired.clinicalTrials)) {
    repaired.clinicalTrials = repaired.clinicalTrials.map((trial) => ({
      title:          trial.title          ?? '',
      trialId:        trial.trialId        ?? '',
      phase:          trial.phase          ?? '',
      status:         trial.status         ?? '',
      keyEligibility: trial.keyEligibility ?? '',
      sourceId:       trial.sourceId       ?? null,
    }));
  }

  return repaired;
};

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/**
 * Generates the initial draft response from context + query.
 *
 * @param {object} params
 * @param {string} params.userQuery         — Cleaned query from queryProcessor
 * @param {string} params.contextBlock      — Formatted context from contextBuilder
 * @param {object} params.pico              — PICO frame
 * @param {object} params.conflictReport    — From contradictionDetector
 * @param {object} params.memory            — Session context
 * @param {'research'|'patient'} params.mode
 * @param {string} [params.requestId]
 * @returns {Promise<object>}  Draft response matching the OUTPUT_SCHEMA
 */
const draft = async ({
  userQuery,
  contextBlock,
  pico,
  conflictReport,
  memory,
  mode = 'research',
  requestId,
}) => {
  logger.info({ mode, hasConflict: conflictReport?.hasConflict, requestId }, 'Synthesis agent started');

  const start = Date.now();

  // Choose mode-appropriate prompt template
  const { system, user } = mode === 'patient'
    ? buildPatientSynthesisPrompt(userQuery, contextBlock, pico, conflictReport, memory)
    : buildResearchSynthesisPrompt(userQuery, contextBlock, pico, conflictReport, memory);

  let parsed;
  try {
    parsed = await generateJson({ system, user, role: 'synthesis', requestId });
  } catch (err) {
    // JSON parse failure — model produced non-JSON output
    // This happens occasionally when the model loses track of the schema
    logger.error({ message: err.message, requestId }, 'Synthesis agent: JSON parse failed');

    // Return a minimal valid structure that the verifier will flag as insufficient
    return {
      conditionOverview:  null,
      researchInsights:   [],
      clinicalTrials:     [],
      whyThisMatters:     null,
      insufficientEvidence: true,
      _parseError:        err.message,
    };
  }

  // Validate and repair
  const { valid, errors } = validateSchema(parsed);
  if (!valid) {
    logger.warn({ errors, requestId }, 'Synthesis response schema violations — attempting repair');
  }
  const repaired = repairResponse(parsed);

  // Sort insights by evidence strength (Strong → Moderate → Weak)
  const strengthOrder = { Strong: 0, Moderate: 1, Weak: 2 };
  if (Array.isArray(repaired.researchInsights)) {
    repaired.researchInsights.sort(
      (a, b) => (strengthOrder[a.evidenceStrength] ?? 2) - (strengthOrder[b.evidenceStrength] ?? 2)
    );
  }

  const elapsed = Date.now() - start;
  logger.info({
    insights:          repaired.researchInsights?.length ?? 0,
    trials:            repaired.clinicalTrials?.length ?? 0,
    insufficient:      repaired.insufficientEvidence,
    elapsedMs:         elapsed,
    requestId,
  }, 'Synthesis agent complete');

  return repaired;
};

module.exports = { draft, validateSchema, repairResponse };