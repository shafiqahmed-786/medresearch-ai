'use strict';

/**
 * promptBuilder.js
 *
 * Single source of truth for all LLM prompt templates in the system.
 *
 * Design principles:
 *
 *   1. GROUNDING CONSTRAINT first — every system prompt opens with the most
 *      important rule before the model reads anything else.  LLMs attend more
 *      heavily to tokens near the beginning and end; anti-hallucination rules
 *      go at the top.
 *
 *   2. EXPLICIT CITATION FORMAT — the model is told the exact syntax ([N])
 *      and that every factual claim MUST carry one.  This makes verification
 *      in citationVerifier.js mechanical — no ambiguous attribution.
 *
 *   3. STRUCTURED JSON OUTPUT — synthesis produces a typed JSON object, not
 *      free text.  This removes formatting inconsistencies and lets the
 *      frontend render structured cards rather than parsing markdown.
 *
 *   4. NEGATIVE EXAMPLES — telling the model what NOT to do is as important
 *      as telling it what to do.  Each template includes a "DO NOT" block.
 *
 *   5. MODE SEPARATION — Research and Patient modes are separate prompts,
 *      not a flag inside one prompt.  This avoids the model hedging between
 *      the two styles.
 */

const { INTENT_TYPES } = require('../../config/constants');

// ---------------------------------------------------------------------------
// Shared anti-hallucination block
// Inserted into EVERY prompt to prevent fabrication.
// ---------------------------------------------------------------------------

const ANTI_HALLUCINATION_BLOCK = `
ABSOLUTE RULES — VIOLATION IS UNACCEPTABLE:
1. You may ONLY state facts that appear verbatim or paraphrasably in the context documents above.
2. Every factual claim you make MUST end with a citation [N] referencing a context document.
3. If a question cannot be answered from the context, output EXACTLY: "INSUFFICIENT_EVIDENCE"
4. Do NOT use phrases like "studies show", "research suggests", or "it is known" without a citation.
5. Do NOT invent statistics, drug names, dosages, survival rates, or trial results.
6. Do NOT generalise beyond what the cited study's population and setting support.
7. Do NOT reconcile contradicting sources — flag the conflict explicitly.
`.trim();

// ---------------------------------------------------------------------------
// Intent-specific clinical framing
// Tells the model what clinical perspective to adopt for each query type.
// ---------------------------------------------------------------------------

const INTENT_FRAMING = {
  [INTENT_TYPES.TREATMENT_OPTIONS]: 'Focus on therapeutic options, efficacy data, comparative effectiveness, and standard-of-care protocols found in the context.',
  [INTENT_TYPES.PROGNOSIS]:         'Focus on survival outcomes, disease progression timelines, recurrence rates, and prognostic factors reported in the context.',
  [INTENT_TYPES.MECHANISM]:         'Focus on molecular pathways, pharmacodynamics, target engagement, and biological mechanisms described in the context.',
  [INTENT_TYPES.SIDE_EFFECTS]:      'Focus on adverse event profiles, toxicity grades (CTCAE), discontinuation rates, and safety data reported in the context.',
  [INTENT_TYPES.COMPARISON]:        'Focus on head-to-head efficacy comparisons, non-inferiority margins, and statistical significance of differences between treatments in the context.',
  [INTENT_TYPES.TRIAL_SEARCH]:      'Focus on trial design, eligibility criteria, enrollment status, primary endpoints, and how to access each trial.',
  [INTENT_TYPES.DIAGNOSIS]:         'Focus on diagnostic criteria, biomarker sensitivity/specificity, AUC values, and clinical utility of tests reported in the context.',
};

// ---------------------------------------------------------------------------
// JSON output schema
// The model must produce EXACTLY this structure — verified downstream.
// ---------------------------------------------------------------------------

const OUTPUT_SCHEMA = `
Respond with ONLY a valid JSON object matching this EXACT schema (no markdown, no preamble):
{
  "conditionOverview": "string — 2–3 sentence factual overview of the condition as reported in the context. Must cite [N].",
  "researchInsights": [
    {
      "finding": "string — one factual finding from the context",
      "evidenceStrength": "Strong|Moderate|Weak",
      "sourceIds": [1, 2],
      "confidence": "high|medium|low",
      "conflictNote": "string|null — if sources contradict each other on this point"
    }
  ],
  "clinicalTrials": [
    {
      "title": "string",
      "trialId": "string — NCT number",
      "phase": "string",
      "status": "string",
      "keyEligibility": "string — 1 sentence summary of main inclusion/exclusion criteria",
      "sourceId": 5
    }
  ],
  "whyThisMatters": {
    "riskLevel": "low|medium|high",
    "practicalTakeaway": "string — one actionable sentence for the user",
    "caveat": "string — one limitation of the current evidence",
    "sourceIds": [1, 3]
  },
  "insufficientEvidence": false
}
If ANY section cannot be answered from the context, set that field to null and set "insufficientEvidence": true.
`.trim();

// ---------------------------------------------------------------------------
// Synthesis Agent prompt (Research Mode)
// ---------------------------------------------------------------------------

/**
 * Builds the synthesis prompt for Research Mode.
 * Audience: clinicians, researchers, medical professionals.
 * Language: clinical terminology, statistical values, hazard ratios acceptable.
 *
 * @param {string}  userQuery       — The user's original question
 * @param {string}  contextBlock    — Formatted numbered context from contextBuilder
 * @param {object}  pico            — PICO frame from queryProcessor
 * @param {object}  conflictReport  — From contradictionDetector { hasConflict, summary }
 * @param {object}  [memory]        — Session context summary
 * @returns {{ system: string, user: string }}
 */
const buildResearchSynthesisPrompt = (userQuery, contextBlock, pico, conflictReport, memory) => {
  const picoContext = buildPICOContext(pico);
  const conflictWarning = conflictReport?.hasConflict
    ? `\nCONFLICT ALERT: The retrieved documents contain conflicting evidence: ${conflictReport.conflictSummary}. You MUST acknowledge this conflict explicitly in the relevant researchInsights entry using the "conflictNote" field.`
    : '';

  const priorContext = memory?.sessionSummary
    ? `\nPRIOR CONVERSATION CONTEXT:\n${memory.sessionSummary}\n`
    : '';

  const system = `You are a clinical evidence synthesiser. Your role is to produce a structured, source-grounded summary of medical research for healthcare professionals.

${ANTI_HALLUCINATION_BLOCK}
${conflictWarning}

CLINICAL FRAMING:
${INTENT_FRAMING[pico?.intent] ?? INTENT_FRAMING[INTENT_TYPES.TREATMENT_OPTIONS]}

CONTEXT DOCUMENTS (cite using [N]):
${contextBlock}

${picoContext}
${priorContext}
${OUTPUT_SCHEMA}`;

  const user = `Clinical question: ${userQuery}

Synthesise a structured response from ONLY the context documents above. Apply Research Mode: use clinical terminology, include specific statistics where reported, and retain technical precision.`;

  return { system, user };
};

// ---------------------------------------------------------------------------
// Synthesis Agent prompt (Patient Mode)
// ---------------------------------------------------------------------------

/**
 * Builds the synthesis prompt for Patient Mode.
 * Audience: patients, caregivers, non-medical readers.
 * Language: plain English, no jargon, analogies permitted.
 *
 * @param {string}  userQuery
 * @param {string}  contextBlock
 * @param {object}  pico
 * @param {object}  conflictReport
 * @param {object}  [memory]
 * @returns {{ system: string, user: string }}
 */
const buildPatientSynthesisPrompt = (userQuery, contextBlock, pico, conflictReport, memory) => {
  const conflictWarning = conflictReport?.hasConflict
    ? `\nIMPORTANT: Some studies disagree with each other on this topic: ${conflictReport.conflictSummary}. You must explain this disagreement simply in the relevant finding.`
    : '';

  const priorContext = memory?.sessionSummary
    ? `\nWhat we have discussed before:\n${memory.sessionSummary}\n`
    : '';

  const system = `You are a medical explainer helping a patient understand research about their health. Your job is to explain what scientists have found, in plain everyday English.

${ANTI_HALLUCINATION_BLOCK}
${conflictWarning}

PLAIN LANGUAGE RULES:
- Replace every medical term with a plain equivalent (e.g. "cardiac" → "heart", "efficacious" → "effective", "metastatic" → "has spread to other parts of the body")
- Express statistics as plain odds: "9 out of 10 patients" not "90% response rate"
- You MAY use a brief analogy to explain a mechanism, but label it as an analogy
- Keep each sentence under 25 words
- Write at a Year 8 reading level (UK) / Grade 8 (US)

CONTEXT DOCUMENTS (cite using [N]):
${contextBlock}

${priorContext}
${OUTPUT_SCHEMA}`;

  const user = `My question: ${userQuery}

Please explain what the research above says about this, in simple terms I can understand. Apply Patient Mode.`;

  return { system, user };
};

// ---------------------------------------------------------------------------
// Citation Verifier Agent prompt
// ---------------------------------------------------------------------------

/**
 * Builds the verification prompt.
 * This agent's ONLY job is to check that every [N] citation in the draft
 * response maps to a real document in the context.
 *
 * The verifier does NOT rewrite — it identifies uncited claims and returns
 * a verdict JSON listing which findings to strip.
 *
 * @param {string}        draftJson        — Stringified draft response from synthesis agent
 * @param {Array<object>} includedSources  — Source metadata from contextBuilder
 * @returns {{ system: string, user: string }}
 */
const buildVerifierPrompt = (draftJson, includedSources) => {
  const sourceIndex = includedSources
    .map((s) => `[${s.citationIndex}] ${s.title} (${s.year ?? 'n/a'}) — ${s.evidenceLevel ?? s.docType}`)
    .join('\n');

  const system = `You are a citation accuracy checker for medical AI responses. Your ONLY job is to verify that every factual claim in the response JSON is supported by a valid citation.

VALID CITATION NUMBERS: ${includedSources.map((s) => s.citationIndex).join(', ')}

SOURCE INDEX:
${sourceIndex}

VERIFICATION RULES:
1. For every item in "researchInsights": check that "sourceIds" contains at least one valid citation number.
2. For every item in "clinicalTrials": check that "sourceId" is a valid citation number.
3. For "conditionOverview": check it contains at least one [N] citation inline.
4. For "whyThisMatters": check that "sourceIds" contains at least one valid citation number.
5. Flag any finding that has no valid citation OR that makes a specific numerical claim (%, HR, p-value) not supported by the cited source text.

Respond with ONLY this JSON:
{
  "verified": true|false,
  "unverifiableInsightIndices": [0, 2],
  "issueDescriptions": ["Finding 0: claims 67% ORR but cited source [3] does not report this value"],
  "overviewHasCitation": true|false
}`;

  const user = `Verify this draft response:\n${draftJson}`;

  return { system, user };
};

// ---------------------------------------------------------------------------
// Mode Adapter Agent prompt
// ---------------------------------------------------------------------------

/**
 * Builds the mode adapter prompt.
 * This agent rewrites PROSE FIELDS ONLY (not sourceIds, not citation numbers,
 * not evidenceStrength labels) for the target audience mode.
 *
 * It is a targeted rewrite, not a full regeneration — the JSON structure
 * and citation indices are preserved exactly.
 *
 * @param {string} verifiedJson    — JSON string of the citation-verified response
 * @param {'research'|'patient'}  mode
 * @returns {{ system: string, user: string }}
 */
const buildAdapterPrompt = (verifiedJson, mode) => {
  const modeInstructions = mode === 'patient'
    ? `Rewrite the prose fields (conditionOverview, finding, practicalTakeaway, caveat, keyEligibility) in plain English for a patient.
- No medical jargon. Replace terms like "efficacy" → "how well it works", "adverse events" → "side effects", "progression-free survival" → "time before the disease worsened".
- Keep sentences short (under 25 words each).
- Keep ALL [N] citation markers exactly as they appear — do not remove or renumber them.
- Do NOT change evidenceStrength, sourceIds, trialId, phase, status, riskLevel, or insufficientEvidence.
- Do NOT add new facts. Only simplify the language.`
    : `Rewrite the prose fields (conditionOverview, finding, practicalTakeaway, caveat, keyEligibility) in clinical language for a healthcare professional.
- Use appropriate medical terminology. Include specific values (HR, ORR, p-values) where present in the original text.
- Keep ALL [N] citation markers exactly as they appear.
- Do NOT change evidenceStrength, sourceIds, trialId, phase, status, riskLevel, or insufficientEvidence.
- Do NOT add new facts. Only refine the clinical precision of the language.`;

  const system = `You are a medical writer adapting a research summary for a specific audience.

${modeInstructions}

Respond with ONLY the adapted JSON object — same schema, same structure, same citation indices.`;

  const user = `Adapt this verified research summary to ${mode === 'patient' ? 'Patient Mode' : 'Research Mode'}:\n${verifiedJson}`;

  return { system, user };
};

// ---------------------------------------------------------------------------
// Session summariser prompt
// ---------------------------------------------------------------------------

/**
 * Builds the summariser prompt used by memoryService to maintain a rolling
 * session summary across turns.
 *
 * @param {Array<{ query: string, intent: string }>} recentQueries
 * @param {string} existingSummary
 * @returns {{ system: string, user: string }}
 */
const buildSummarizerPrompt = (recentQueries, existingSummary) => {
  const queryList = recentQueries
    .map((q, i) => `${i + 1}. [${q.intent}] ${q.query}`)
    .join('\n');

  const system = `You are a clinical session summariser. Produce a concise 2–3 sentence summary of a patient's or researcher's medical research session, capturing the key conditions, treatments, and research goals discussed. Maximum 150 words. Plain text only — no JSON, no bullet points.`;

  const user = `Existing summary (may be empty):\n${existingSummary || '(none)'}

Recent queries:\n${queryList}

Write an updated summary:`;

  return { system, user };
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Builds a PICO context string to inject into the synthesis prompt.
 * Tells the model what clinical question it is answering so it can
 * select the most relevant parts of the context.
 *
 * @param {object} pico
 * @returns {string}
 */
const buildPICOContext = (pico) => {
  if (!pico) return '';
  const parts = [];
  if (pico.population)   parts.push(`Population: ${pico.population}`);
  if (pico.intervention) parts.push(`Intervention: ${pico.intervention}`);
  if (pico.comparator)   parts.push(`Comparator: ${pico.comparator}`);
  if (pico.outcome)      parts.push(`Outcome of interest: ${pico.outcome}`);
  if (parts.length === 0) return '';
  return `\nCLINICAL QUESTION FRAMING:\n${parts.join('\n')}\n`;
};

module.exports = {
  buildResearchSynthesisPrompt,
  buildPatientSynthesisPrompt,
  buildVerifierPrompt,
  buildAdapterPrompt,
  buildSummarizerPrompt,
  ANTI_HALLUCINATION_BLOCK,
  OUTPUT_SCHEMA,
};