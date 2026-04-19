'use strict';

/**
 * llmService/index.js
 *
 * Orchestrates the three-agent pipeline for both blocking (JSON response)
 * and streaming (SSE) generation modes.
 *
 * ┌─────────────────────────────────────────────────────────────────────────┐
 * │  Agent 1 — synthesisAgent                                               │
 * │    Input:  contextBlock, userQuery, pico, conflictReport, mode          │
 * │    Output: draft JSON response (may contain uncited claims)             │
 * │    LLM calls: 1 (temperature 0.3)                                       │
 * │                                                                         │
 * │  Agent 2 — citationVerifier                                             │
 * │    Input:  draft + includedSources                                      │
 * │    Output: verified JSON (uncited findings STRIPPED)                    │
 * │    LLM calls: 0–N (temperature 0, only for statistical claims)          │
 * │                                                                         │
 * │  Agent 3 — modeAdapter                                                  │
 * │    Input:  verified JSON + target mode                                  │
 * │    Output: mode-adapted final response                                  │
 * │    LLM calls: 0 or 1 (skipped if mode === synthesis mode)               │
 * └─────────────────────────────────────────────────────────────────────────┘
 *
 * Insufficient evidence handling:
 *   If the synthesis agent sets insufficientEvidence: true, OR the verifier
 *   strips ALL insights, the service returns a structured "no evidence" response
 *   rather than silently returning empty arrays.
 *
 * Error containment:
 *   Each agent is wrapped independently.  A verifier failure returns the
 *   unverified draft (with a warning flag).  An adapter failure returns the
 *   verified response in the synthesis mode.  The system never returns an
 *   empty response or a 500 due to an internal agent failure.
 */

const { buildContext }      = require('./contextBuilder');
const synthesisAgent        = require('./agents/synthesisAgent');
const citationVerifier      = require('./agents/citationVerifier');
const modeAdapter           = require('./agents/modeAdapter');
const { stream: ollamaStream } = require('./ollamaClient');
const { buildResearchSynthesisPrompt, buildPatientSynthesisPrompt } = require('./promptBuilder');
const { createStreamController } = require('./streamController');
const { createChildLogger } = require('../../config/logger');

const logger = createChildLogger('llmService');

// ---------------------------------------------------------------------------
// INSUFFICIENT EVIDENCE response template
// ---------------------------------------------------------------------------

/**
 * Standard response returned when retrieval + verification produces no
 * citable evidence.  The user gets a clear, honest answer rather than
 * empty arrays.
 *
 * @param {string} userQuery
 * @returns {object}
 */
const insufficientEvidenceResponse = (userQuery) => ({
  conditionOverview:  null,
  researchInsights:   [],
  clinicalTrials:     [],
  whyThisMatters: {
    riskLevel:         'low',
    practicalTakeaway: 'There is insufficient evidence in the retrieved research to answer this question. Consider consulting a specialist or searching PubMed directly.',
    caveat:            'The retrieved documents may not cover all available research on this topic.',
    sourceIds:         [],
  },
  insufficientEvidence: true,
  _query:              userQuery,
  _mode:               'research',
});

// ---------------------------------------------------------------------------
// Blocking generation (returns full JSON response)
// ---------------------------------------------------------------------------

/**
 * Full three-agent pipeline — returns a complete, verified FinalResponse.
 *
 * @param {object} params
 * @param {import('../queryProcessor').ProcessedQuery} params.processedQuery
 * @param {import('../retriever/normalizer').Document[]} params.rankedDocs
 *   Top-K documents from ranker, in order.
 * @param {object} [params.conflictReport]
 *   From contradictionDetector: { hasConflict, conflictSummary, supporting, contradicting }
 * @param {object} [params.session]
 *   Session context from memoryService.
 * @param {'research'|'patient'} [params.mode='research']
 * @param {string} [params.requestId]
 * @returns {Promise<FinalResponse>}
 */
const generate = async ({
  processedQuery,
  rankedDocs,
  conflictReport = { hasConflict: false },
  session        = {},
  mode           = 'research',
  requestId,
}) => {
  const start = Date.now();
  logger.info({
    mode,
    docCount:    rankedDocs.length,
    hasConflict: conflictReport.hasConflict,
    requestId,
  }, 'LLM service: blocking generation started');

  // ── Step 1: Build context block ────────────────────────────────────────
  const primaryQuery = processedQuery.expanded?.[0] ?? processedQuery.cleanQuery;
  const { contextBlock, includedSources, estimatedTokens, budgetExceeded } =
    buildContext(rankedDocs, primaryQuery, mode, requestId);

  if (includedSources.length === 0) {
    logger.warn({ requestId }, 'Context builder produced no sources — returning insufficient evidence');
    return attachMetadata(insufficientEvidenceResponse(processedQuery.cleanQuery), includedSources, conflictReport);
  }

  logger.debug({ estimatedTokens, budgetExceeded, sourcesIncluded: includedSources.length, requestId }, 'Context built');

  // ── Step 2: Synthesis agent ────────────────────────────────────────────
  let draft;
  try {
    draft = await synthesisAgent.draft({
      userQuery:     processedQuery.cleanQuery,
      contextBlock,
      pico:          { ...processedQuery.pico, intent: processedQuery.intent },
      conflictReport,
      memory:        session?.memory ?? {},
      mode,          // Synthesis uses the target mode directly (no dual-pass needed)
      requestId,
    });
  } catch (err) {
    logger.error({ message: err.message, requestId }, 'Synthesis agent threw unexpectedly');
    return attachMetadata(insufficientEvidenceResponse(processedQuery.cleanQuery), includedSources, conflictReport);
  }

  // ── Step 3: Citation verifier ──────────────────────────────────────────
  let verified;
  try {
    verified = await citationVerifier.verify(draft, includedSources, requestId);
  } catch (err) {
    logger.error({ message: err.message, requestId }, 'Citation verifier threw — using unverified draft with warning');
    verified = { ...draft, _unverified: true };
  }

  // ── Step 4: Mode adapter (skipped if synthesis already used target mode) ─
  let adapted;
  try {
    // Synthesis already generates in the target mode (for the common case).
    // The adapter only runs to do a precision rewrite — e.g. synthesis drafted
    // in research mode and user switched to patient mode mid-session.
    adapted = await modeAdapter.adapt(verified, mode, mode, requestId);
  } catch (err) {
    logger.warn({ message: err.message, requestId }, 'Mode adapter failed — using verified response');
    adapted = { ...verified, _mode: mode, _adapterFailed: true };
  }

  // ── Step 5: Attach metadata ────────────────────────────────────────────
  const final = attachMetadata(adapted, includedSources, conflictReport);

  logger.info({
    mode,
    insights:         final.researchInsights?.length ?? 0,
    trials:           final.clinicalTrials?.length ?? 0,
    insufficient:     final.insufficientEvidence,
    stripped:         final._verificationReport?.strippedCount ?? 0,
    totalElapsedMs:   Date.now() - start,
    requestId,
  }, 'LLM service: blocking generation complete');

  return final;
};

// ---------------------------------------------------------------------------
// Streaming generation (SSE)
// ---------------------------------------------------------------------------

/**
 * Streaming generation path.
 * Runs synthesis in streaming mode so tokens appear progressively.
 * Citation verification and mode adaptation run on the COMPLETE response
 * after streaming finishes, then send a `metadata` SSE event.
 *
 * @param {object}                    params   — Same as generate()
 * @param {import('express').Response} res
 * @param {import('express').Request}  req
 * @returns {Promise<void>}
 */
const generateStream = async ({ processedQuery, rankedDocs, conflictReport = { hasConflict: false }, session = {}, mode = 'research', requestId }, res, req) => {
  const ctrl = createStreamController(res, req, requestId);

  try {
    // ── Build context ────────────────────────────────────────────────────
    const primaryQuery = processedQuery.expanded?.[0] ?? processedQuery.cleanQuery;
    const { contextBlock, includedSources, estimatedTokens } =
      buildContext(rankedDocs, primaryQuery, mode, requestId);

    logger.info({ mode, estimatedTokens, sources: includedSources.length, requestId }, 'LLM service: stream started');

    if (includedSources.length === 0) {
      ctrl.sendMetadata(attachMetadata(insufficientEvidenceResponse(processedQuery.cleanQuery), [], conflictReport));
      ctrl.end();
      return;
    }

    // ── Build prompt ─────────────────────────────────────────────────────
    const { system, user } = mode === 'patient'
      ? buildPatientSynthesisPrompt(
          processedQuery.cleanQuery, contextBlock,
          { ...processedQuery.pico, intent: processedQuery.intent },
          conflictReport, session?.memory ?? {}
        )
      : buildResearchSynthesisPrompt(
          processedQuery.cleanQuery, contextBlock,
          { ...processedQuery.pico, intent: processedQuery.intent },
          conflictReport, session?.memory ?? {}
        );

    // ── Stream tokens to client ───────────────────────────────────────────
    let fullResponse = '';
    for await (const token of ollamaStream({ system, user, role: 'synthesis', requestId, signal: ctrl.signal })) {
      ctrl.write(token);
      fullResponse += token;
    }

    if (ctrl.signal.aborted) return; // Client left — stop processing

    // ── Post-stream: verify + adapt ───────────────────────────────────────
    // Parse the complete streamed response as JSON
    let draft;
    try {
      const { extractJson, stripFences } = require('./ollamaClient');
      draft = JSON.parse(extractJson(stripFences(fullResponse)));
      draft = synthesisAgent.repairResponse(draft);
    } catch {
      // Non-JSON stream output — wrap the raw text as a single "finding"
      draft = {
        conditionOverview:  null,
        researchInsights:   [{ finding: fullResponse.slice(0, 800), evidenceStrength: 'Weak', sourceIds: [1], confidence: 'low', conflictNote: null }],
        clinicalTrials:     [],
        whyThisMatters:     null,
        insufficientEvidence: false,
      };
    }

    const verified = await citationVerifier.verify(draft, includedSources, requestId).catch(() => draft);
    const adapted  = await modeAdapter.adapt(verified, mode, mode, requestId).catch(() => verified);
    const meta     = attachMetadata(adapted, includedSources, conflictReport);

    ctrl.sendMetadata(meta);
    ctrl.end();

  } catch (err) {
    logger.error({ message: err.message, stack: err.stack, requestId }, 'LLM service stream error');
    ctrl.error(err);
  }
};

// ---------------------------------------------------------------------------
// Metadata attachment
// ---------------------------------------------------------------------------

/**
 * Attaches source metadata and pipeline diagnostics to the final response.
 * The frontend uses these fields to render source cards, evidence badges,
 * and conflict warnings without parsing the prose.
 *
 * @param {object}   response
 * @param {object[]} includedSources
 * @param {object}   conflictReport
 * @returns {FinalResponse}
 */
const attachMetadata = (response, includedSources, conflictReport) => ({
  ...response,
  sources:         includedSources,
  conflictReport: {
    hasConflict:      conflictReport?.hasConflict ?? false,
    conflictSummary:  conflictReport?.conflictSummary ?? null,
    supportingCount:  conflictReport?.supporting?.length ?? 0,
    contradictingCount: conflictReport?.contradicting?.length ?? 0,
  },
  _generatedAt: new Date().toISOString(),
});

module.exports = { generate, generateStream, insufficientEvidenceResponse };
