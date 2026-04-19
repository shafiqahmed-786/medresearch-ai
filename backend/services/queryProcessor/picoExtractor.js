'use strict';

/**
 * picoExtractor.js
 *
 * Extracts a PICO frame (Population, Intervention, Comparator, Outcome)
 * from the raw query.
 *
 * PICO is the standard clinical framing for evidence-based medicine questions.
 * Extracting it explicitly allows the ranker to score documents by how well
 * they match each PICO dimension independently, rather than treating the
 * entire query as one blob of text.
 *
 * Two-tier approach:
 *
 *   Primary: Prompt BioMistral via Ollama at temperature=0 for structured
 *            JSON extraction.  Reliable, fast, uses the same LLM instance
 *            already running for generation.
 *
 *   Fallback: Rule-based heuristic extraction using entity sets and sentence
 *             structure analysis.  No LLM required.  Lower recall for complex
 *             questions but handles 80% of common patterns correctly.
 */

const axios                = require('axios');
const { withRetry }        = require('../../utils/apiRetry');
const { createChildLogger } = require('../../config/logger');
const { OLLAMA_URL }       = require('../../config/index');

const logger = createChildLogger('picoExtractor');

const LLM_URL    = OLLAMA_URL ?? 'http://localhost:11434';
const LLM_MODEL  = process.env.LLM_MODEL ?? 'biomistral';
const LLM_TIMEOUT = 8_000; // 8 s — PICO extraction must be fast

// ---------------------------------------------------------------------------
// LLM-based extraction (primary)
// ---------------------------------------------------------------------------

const PICO_SYSTEM_PROMPT = `You are a clinical evidence expert. Extract PICO elements from a medical question.
Return ONLY valid JSON with exactly these keys: population, intervention, comparator, outcome.
- population: patient group (disease, age, biomarker status). null if not specified.
- intervention: treatment, drug, or procedure being evaluated. null if not specified.
- comparator: what the intervention is compared against. null if not a comparison question.
- outcome: clinical endpoint being measured (survival, response rate, side effects). null if not specified.
Rules:
- Use concise phrases, not full sentences.
- If a field cannot be determined, return null (not an empty string).
- Do not add any text outside the JSON object.`;

/**
 * @param {string} query
 * @returns {Promise<PICOFrame>}
 */
const extractWithLLM = async (query) => {
  const prompt = `Medical question: "${query}"\n\nExtract PICO:`;

  const response = await withRetry(
    () => axios.post(`${LLM_URL}/api/generate`, {
      model:  LLM_MODEL,
      prompt: `${PICO_SYSTEM_PROMPT}\n\n${prompt}`,
      stream: false,
      options: { temperature: 0, num_predict: 200 },
    }, { timeout: LLM_TIMEOUT }),
    { label: 'pico-llm', maxAttempts: 2, baseDelayMs: 500 }
  );

  const raw = response.data?.response ?? '';

  // Strip markdown fences the model might add despite instructions
  const jsonStr = raw.replace(/```json\s*/gi, '').replace(/```/g, '').trim();

  // Find the JSON object — the model may prepend a word or two
  const jsonStart = jsonStr.indexOf('{');
  const jsonEnd   = jsonStr.lastIndexOf('}');
  if (jsonStart === -1 || jsonEnd === -1) throw new Error('No JSON object in LLM response');

  const parsed = JSON.parse(jsonStr.slice(jsonStart, jsonEnd + 1));

  return {
    population:   typeof parsed.population  === 'string' ? parsed.population.trim()  : null,
    intervention: typeof parsed.intervention === 'string' ? parsed.intervention.trim() : null,
    comparator:   typeof parsed.comparator  === 'string' ? parsed.comparator.trim()  : null,
    outcome:      typeof parsed.outcome     === 'string' ? parsed.outcome.trim()     : null,
  };
};

// ---------------------------------------------------------------------------
// Rule-based extraction (fallback)
// ---------------------------------------------------------------------------

/**
 * Outcome keywords by intent — used to infer the outcome dimension when
 * the query doesn't state it explicitly.
 */
const INTENT_DEFAULT_OUTCOMES = {
  TREATMENT_OPTIONS: 'treatment efficacy',
  PROGNOSIS:         'overall survival',
  MECHANISM:         'molecular mechanism',
  SIDE_EFFECTS:      'adverse events',
  COMPARISON:        'comparative efficacy',
  TRIAL_SEARCH:      'clinical trial outcomes',
  DIAGNOSIS:         'diagnostic accuracy',
};

/**
 * Comparator signal phrases — if found, extracts the comparator from context.
 */
const COMPARATOR_PATTERNS = [
  /\bversus\s+(.+?)(?:\s+in\s|\s+for\s|\s+among\s|$)/i,
  /\bvs\.?\s+(.+?)(?:\s+in\s|\s+for\s|\s+among\s|$)/i,
  /\bcompared (?:to|with)\s+(.+?)(?:\s+in\s|\s+for\s|\s+among\s|$)/i,
  /\bover\s+(.+?)(?:\s+in\s|\s+for\s|\s+among\s|$)/i,
];

/**
 * Rule-based PICO extraction from entity sets and query structure.
 *
 * @param {string}    query
 * @param {EntitySet} entities
 * @param {string}    intent
 * @returns {PICOFrame}
 */
const extractWithRules = (query, entities, intent) => {
  const lq = query.toLowerCase();

  // --- Population ---
  // Primary: first disease entity.  Secondary: first anatomy entity.
  const population = entities.diseases[0]
    ?? (entities.anatomy[0] ? `${entities.anatomy[0]} cancer` : null)
    ?? null;

  // --- Intervention ---
  // Primary: first drug entity.  Secondary: gene-targeted therapy description.
  let intervention = entities.drugs[0] ?? null;
  if (!intervention && entities.genes.length > 0) {
    intervention = `${entities.genes[0]} targeted therapy`;
  }

  // --- Comparator ---
  // Look for "versus / vs / compared to" patterns and extract the right-hand side.
  let comparator = null;
  for (const pattern of COMPARATOR_PATTERNS) {
    const m = lq.match(pattern);
    if (m && m[1]) {
      // Cap at 5 words to avoid grabbing too much of the sentence
      comparator = m[1].trim().split(/\s+/).slice(0, 5).join(' ');
      break;
    }
  }

  // If no explicit comparator but multiple drugs → second drug is comparator
  if (!comparator && entities.drugs.length >= 2) {
    comparator = entities.drugs[1];
    // Remove comparator from intervention if they're the same concept
    if (intervention?.toLowerCase() === comparator?.toLowerCase()) {
      comparator = null;
    }
  }

  // --- Outcome ---
  // Look for outcome keywords in the query; fall back to intent default.
  const OUTCOME_KEYWORDS = {
    'overall survival':         'overall survival',
    'progression-free':         'progression-free survival',
    'response rate':            'objective response rate',
    'side effect':              'adverse events',
    'adverse event':            'adverse events',
    'toxicity':                 'toxicity',
    'quality of life':          'quality of life',
    'remission':                'remission rate',
    'mortality':                'mortality',
    'recurrence':               'recurrence rate',
    'diagnosis':                'diagnostic accuracy',
  };

  let outcome = null;
  for (const [kw, label] of Object.entries(OUTCOME_KEYWORDS)) {
    if (lq.includes(kw)) {
      outcome = label;
      break;
    }
  }
  if (!outcome) {
    outcome = INTENT_DEFAULT_OUTCOMES[intent] ?? null;
  }

  return { population, intervention, comparator, outcome };
};

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * @typedef {object} PICOFrame
 * @property {string|null} population   — Patient group
 * @property {string|null} intervention — Treatment or drug
 * @property {string|null} comparator   — Comparison treatment (null if not comparative)
 * @property {string|null} outcome      — Clinical endpoint
 */

/**
 * Extracts a PICO frame from the query.
 * Tries LLM first; falls back to rule-based on failure or timeout.
 *
 * @param {string}    query
 * @param {EntitySet} entities — From entityExtractor
 * @param {string}    intent   — From intentClassifier
 * @param {string}    [requestId]
 * @returns {Promise<PICOFrame>}
 */
const extractPICO = async (query, entities, intent, requestId) => {
  // Don't call LLM for very short or featureless queries — rules are faster
  const isTrivial = query.trim().split(/\s+/).length <= 4;

  if (!isTrivial) {
    try {
      const pico = await extractWithLLM(query);
      logger.debug({
        population:   pico.population,
        intervention: pico.intervention,
        hasComparator: Boolean(pico.comparator),
        requestId,
      }, 'PICO extracted via LLM');
      return pico;
    } catch (err) {
      logger.warn({ message: err.message, requestId }, 'PICO LLM extraction failed — using rule-based fallback');
    }
  }

  const pico = extractWithRules(query, entities, intent);
  logger.debug({
    population:   pico.population,
    intervention: pico.intervention,
    hasComparator: Boolean(pico.comparator),
    requestId,
  }, 'PICO extracted via rules');
  return pico;
};

module.exports = { extractPICO, extractWithRules, extractWithLLM };
