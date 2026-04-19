'use strict';

/**
 * sessionSummarizer.js
 *
 * Generates a rolling natural-language summary of the session for injection
 * into the LLM synthesis prompt as prior context.
 *
 * Why a summary and not raw history?
 *   The LLM synthesis prompt has a fixed context budget (~2,600 tokens).
 *   Injecting 10 previous query strings would consume most of that budget
 *   while providing less signal than a curated 2–3 sentence summary.
 *
 * Two-tier approach:
 *   Primary:  Call BioMistral to write the summary (high quality, contextual)
 *   Fallback: Template-based summary from structured session data
 *             (fast, no LLM dependency, covers 90% of common patterns)
 *
 * Trigger:
 *   Summarisation runs every 3 turns (not every turn, to reduce cost).
 *   On turns 1 and 2, the template fallback is used directly.
 */

const { buildSummarizerPrompt } = require('../llmService/promptBuilder');
const { generate }              = require('../llmService/ollamaClient');
const { createChildLogger }     = require('../../config/logger');

const logger = createChildLogger('sessionSummarizer');

const SUMMARIZE_EVERY_N_TURNS = 3;

// ---------------------------------------------------------------------------
// Template-based fallback summary
// ---------------------------------------------------------------------------

/**
 * Generates a structured template summary from session data.
 * Format: "Researching [disease] ([biomarker]). Previously asked about [intents].
 *          Drugs discussed: [drugs]. Goals: [most frequent intent type]."
 *
 * @param {object} session
 * @returns {string}
 */
const templateSummary = (session) => {
  const parts = [];

  // Disease(s)
  if (session.diseases?.length > 0) {
    const primary = session.diseases[session.diseases.length - 1];
    const name    = primary.canonical ?? primary.name;
    const bm      = primary.biomarkers?.slice(0, 2).join(', ');
    parts.push(`Patient/researcher is asking about ${name}${bm ? ` (${bm})` : ''}.`);

    if (session.diseases.length > 1) {
      const others = session.diseases
        .slice(0, -1)
        .map((d) => d.canonical ?? d.name)
        .join(', ');
      parts.push(`Co-conditions discussed: ${others}.`);
    }
  }

  // Drugs
  if (session.drugs?.length > 0) {
    const drugs = session.drugs.map((d) => d.name).slice(0, 4).join(', ');
    parts.push(`Treatments discussed: ${drugs}.`);
  }

  // Entities (supplements etc.)
  const supplements = (session.entities ?? []).filter((e) => e.type === 'SUPPLEMENT').map((e) => e.text);
  if (supplements.length > 0) {
    parts.push(`Supplements of interest: ${supplements.slice(0, 3).join(', ')}.`);
  }

  // Intent history
  if (session.intents?.length > 0) {
    const uniqueIntents = [...new Set(session.intents)];
    const formatted = uniqueIntents
      .map((i) => i.replace(/_/g, ' ').toLowerCase())
      .slice(0, 3)
      .join(', ');
    parts.push(`Research focus areas: ${formatted}.`);
  }

  // Profile
  if (session.profile?.age || session.profile?.location?.city) {
    const profileParts = [];
    if (session.profile.age) profileParts.push(`age ${session.profile.age}`);
    if (session.profile.location?.city) profileParts.push(`located in ${session.profile.location.city}`);
    parts.push(`User profile: ${profileParts.join(', ')}.`);
  }

  return parts.join(' ') || 'First session — no prior context.';
};

// ---------------------------------------------------------------------------
// LLM-based summary
// ---------------------------------------------------------------------------

/**
 * Calls the LLM to write a natural, cohesive session summary.
 *
 * @param {object} session
 * @param {string} [requestId]
 * @returns {Promise<string>}
 */
const llmSummary = async (session, requestId) => {
  const recentHistory = (session.history ?? []).slice(-9);
  const queries       = recentHistory.map((h) => ({
    query:  h.rawQuery,
    intent: h.intent,
  }));

  const { system, user } = buildSummarizerPrompt(queries, session.summary ?? '');

  const raw = await generate({ system, user, role: 'summarize', requestId });
  const summary = raw.trim().slice(0, 500); // Hard cap at 500 chars

  return summary;
};

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Generates a rolling session summary.
 * Decides whether to use LLM or template based on turn count and availability.
 *
 * @param {object} session       — Full session document
 * @param {string} [requestId]
 * @returns {Promise<string>}
 */
const summarize = async (session, requestId) => {
  const totalTurns = session.totalTurns ?? 0;

  // Only re-summarise every N turns (or always on first few turns via template)
  const shouldRunLLM = totalTurns > 0 && totalTurns % SUMMARIZE_EVERY_N_TURNS === 0;

  if (!shouldRunLLM) {
    // Return template summary for off-cycle turns
    return templateSummary(session);
  }

  logger.debug({ totalTurns, sessionId: session.sessionId, requestId }, 'Running LLM summariser');

  try {
    const summary = await llmSummary(session, requestId);
    logger.debug({ summaryLength: summary.length, requestId }, 'LLM summary complete');
    return summary;
  } catch (err) {
    logger.warn({ message: err.message, requestId }, 'LLM summariser failed — using template fallback');
    return templateSummary(session);
  }
};

module.exports = { summarize, templateSummary, SUMMARIZE_EVERY_N_TURNS };