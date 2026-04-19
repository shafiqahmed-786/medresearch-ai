'use strict';

const axios                = require('axios');
const { withRetry }        = require('../../utils/apiRetry');
const { createChildLogger } = require('../../config/logger');

const logger    = createChildLogger('ollamaClient');
const BASE_URL  = process.env.OLLAMA_URL ?? 'http://localhost:11434';
const MODEL     = process.env.LLM_MODEL  ?? 'biomistral';

// Default generation parameters for each agent role.
// temperature=0 for agents that must be deterministic (verifier, extractor).
// temperature=0.3 for synthesis — small creativity budget without hallucination risk.
const DEFAULTS = {
  synthesis:    { temperature: 0.30, num_predict: 2048, top_p: 0.90, repeat_penalty: 1.10 },
  verification: { temperature: 0.00, num_predict: 512,  top_p: 1.00, repeat_penalty: 1.00 },
  adaptation:   { temperature: 0.20, num_predict: 2048, top_p: 0.90, repeat_penalty: 1.05 },
  summarize:    { temperature: 0.20, num_predict: 300,  top_p: 0.90, repeat_penalty: 1.00 },
};

/**
 * Strips markdown code fences from LLM output.
 * Models frequently wrap JSON in ```json ... ``` despite instructions.
 * @param {string} raw
 * @returns {string}
 */
const stripFences = (raw) =>
  raw.replace(/^```(?:json)?\s*/im, '').replace(/\s*```\s*$/im, '').trim();

/**
 * Extracts the first JSON object from a string.
 * Handles models that prepend a sentence before the JSON.
 * @param {string} text
 * @returns {string}  The JSON substring
 * @throws {SyntaxError} if no valid JSON object is found
 */
const extractJson = (text) => {
  const start = text.indexOf('{');
  const end   = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new SyntaxError(`No JSON object found in model output. Raw: ${text.slice(0, 200)}`);
  }
  return text.slice(start, end + 1);
};

// ---------------------------------------------------------------------------
// Blocking generation
// ---------------------------------------------------------------------------

/**
 * Sends a prompt to Ollama and returns the full response text.
 * Uses /api/generate (not /api/chat) for single-turn, prompt-based generation.
 *
 * @param {object} params
 * @param {string} params.system      — System prompt text
 * @param {string} params.user        — User message text
 * @param {string} [params.role]      — Agent role key (controls defaults)
 * @param {object} [params.overrides] — Parameter overrides
 * @param {string} [params.requestId]
 * @returns {Promise<string>}
 */
const generate = async ({ system, user, role = 'synthesis', overrides = {}, requestId }) => {
  const options = { ...DEFAULTS[role], ...overrides };

  // Combine system + user into a single prompt string using BioMistral's
  // instruction format: [INST] user [/INST]
  // System context is prepended before the instruction block.
  const fullPrompt = `${system}\n\n[INST] ${user} [/INST]`;

  logger.debug({
    role,
    promptChars: fullPrompt.length,
    model:       MODEL,
    temperature: options.temperature,
    requestId,
  }, 'Ollama generate request');

  const start = Date.now();

  const response = await withRetry(
    () => axios.post(`${BASE_URL}/api/generate`, {
      model:   MODEL,
      prompt:  fullPrompt,
      stream:  false,
      options,
    }, { timeout: 60_000 }),
    { label: `ollama-${role}`, requestId, maxAttempts: 2, baseDelayMs: 2_000 }
  );

  const elapsed = Date.now() - start;
  const raw     = response.data?.response ?? '';

  logger.debug({
    role,
    responseChars: raw.length,
    elapsedMs:     elapsed,
    requestId,
  }, 'Ollama generate complete');

  if (!raw || raw.trim().length === 0) {
    throw new Error(`Ollama returned empty response for role: ${role}`);
  }

  return raw;
};

/**
 * Generates and parses a JSON response.
 * Handles common model failures:
 *   - Code fence wrapping (stripped)
 *   - Preamble before JSON (extracted)
 *   - Truncated JSON (detected, throws cleanly)
 *
 * @param {object} params    — Same as generate()
 * @returns {Promise<object>}
 * @throws {SyntaxError} if the response cannot be parsed as JSON
 */
const generateJson = async (params) => {
  const raw = await generate(params);
  const cleaned = stripFences(raw);
  const jsonStr = extractJson(cleaned);
  return JSON.parse(jsonStr);
};

// ---------------------------------------------------------------------------
// Streaming generation
// ---------------------------------------------------------------------------

/**
 * Returns an async generator that yields string tokens as they arrive.
 * Caller is responsible for writing tokens to the SSE response.
 *
 * @param {object} params
 * @param {string} params.system
 * @param {string} params.user
 * @param {string} [params.role='synthesis']
 * @param {object} [params.overrides]
 * @param {string} [params.requestId]
 * @param {AbortSignal} [params.signal]    — Allows caller to abort on client disconnect
 * @yields {string}  One token per yield
 */
async function* stream({ system, user, role = 'synthesis', overrides = {}, requestId, signal }) {
  const options    = { ...DEFAULTS[role], ...overrides };
  const fullPrompt = `${system}\n\n[INST] ${user} [/INST]`;

  logger.debug({ role, model: MODEL, requestId }, 'Ollama stream started');

  const response = await axios.post(`${BASE_URL}/api/generate`, {
    model:   MODEL,
    prompt:  fullPrompt,
    stream:  true,
    options,
  }, {
    responseType: 'stream',
    timeout:      120_000,
    signal,
  });

  let totalTokens = 0;
  let buffer      = '';

  for await (const chunk of response.data) {
    if (signal?.aborted) {
      logger.info({ requestId, totalTokens }, 'Stream aborted by client disconnect');
      return;
    }

    // Ollama streams newline-delimited JSON objects
    buffer += chunk.toString('utf8');
    const lines = buffer.split('\n');
    buffer = lines.pop(); // Keep incomplete last line in buffer

    for (const line of lines) {
      if (!line.trim()) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue; // Malformed line — skip
      }

      if (parsed.response) {
        yield parsed.response;
        totalTokens++;
      }

      if (parsed.done) {
        logger.debug({ totalTokens, requestId }, 'Ollama stream complete');
        return;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Health check
// ---------------------------------------------------------------------------

/**
 * Checks that Ollama is running and the configured model is loaded.
 * Used by sidecarService.healthCheck() and /health/detailed.
 *
 * @returns {Promise<{ ok: boolean, model: string, latencyMs: number }>}
 */
const healthCheck = async () => {
  const start = Date.now();
  try {
    const response = await axios.get(`${BASE_URL}/api/tags`, { timeout: 5_000 });
    const models   = (response.data?.models ?? []).map((m) => m.name);
    const loaded   = models.some((m) => m.startsWith(MODEL));
    return { ok: loaded, model: MODEL, latencyMs: Date.now() - start, availableModels: models };
  } catch (err) {
    return { ok: false, model: MODEL, latencyMs: Date.now() - start, error: err.message };
  }
};

module.exports = { generate, generateJson, stream, healthCheck, stripFences, extractJson };