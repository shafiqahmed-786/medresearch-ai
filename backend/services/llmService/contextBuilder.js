'use strict';

/**
 * contextBuilder.js
 *
 * Transforms ranked, evidence-scored documents into a structured context
 * block suitable for injection into an LLM prompt.
 *
 * Core responsibilities:
 *   1. CHUNK  — Split each document into meaningful sections (abstract,
 *               findings, conclusion) rather than dumping full text.
 *   2. SELECT — Score each chunk against the query and pick the highest-
 *               signal excerpts (not all text from all documents).
 *   3. BUDGET — Enforce a strict token budget so the model never receives
 *               more context than its window can handle reliably.
 *   4. FORMAT — Produce numbered, clearly labeled context blocks that the
 *               LLM can reference via [N] citation markers.
 *
 * Why chunk instead of using full documents?
 *   A 3,000-word paper with a relevant Results section and irrelevant
 *   Introduction + Discussion wastes ~80% of the context window.  Chunking
 *   and scoring extracts the signal and discards the noise, leaving more
 *   budget for the documents that matter.
 *
 * Why numbered blocks?
 *   The LLM is instructed to emit [N] inline citations.  Numbered context
 *   blocks create an unambiguous reference scheme the verification agent
 *   can check programmatically.
 */

const { createChildLogger } = require('../../config/logger');

const logger = createChildLogger('contextBuilder');

// ---------------------------------------------------------------------------
// Token budget configuration
// ---------------------------------------------------------------------------

/**
 * Conservative estimate: 1 token ≈ 4 characters for English medical text.
 * BioMistral-7B context window = 4,096 tokens.
 * We reserve:
 *   ~800 tokens for system prompt + user question
 *   ~600 tokens for model response
 *   ~2,600 tokens for retrieved context   ← this is our budget
 */
const MAX_CONTEXT_TOKENS  = 2_600;
const CHARS_PER_TOKEN     = 4;
const MAX_CONTEXT_CHARS   = MAX_CONTEXT_TOKENS * CHARS_PER_TOKEN; // 10,400 chars

/**
 * Max characters allocated per document chunk.
 * With 8 documents × ~1,200 chars each = ~9,600 chars, within budget.
 */
const MAX_CHARS_PER_CHUNK = 1_200;

/**
 * Minimum abstract length to bother including a document.
 * Papers with < 100 chars of abstract are almost certainly malformed records.
 */
const MIN_ABSTRACT_CHARS  = 100;

// ---------------------------------------------------------------------------
// Section weights for chunk scoring
// ---------------------------------------------------------------------------

/**
 * When a document has section-aware content (from sectionChunker), weight
 * each section by its evidential value.
 *
 * Results: highest — contains the actual numbers (p-values, HR, ORR)
 * Conclusion: high  — the authors' own interpretation of significance
 * Abstract:   medium — pre-digested summary; useful but potentially promotional
 * Methods:    low    — design details rarely cited in a synthesis
 * Intro:      lowest — background, not findings
 */
const SECTION_WEIGHTS = {
  results:    1.00,
  conclusion: 0.90,
  abstract:   0.70,
  discussion: 0.65,
  methods:    0.40,
  intro:      0.30,
};

// ---------------------------------------------------------------------------
// Chunking
// ---------------------------------------------------------------------------

/**
 * Splits a document into scored text chunks.
 *
 * If the document has section-aware content (populated by sectionChunker
 * in the preprocessor), each section becomes a separate chunk.
 * Otherwise, the abstract is split into two halves:
 *   - First half → treated as background/intro
 *   - Second half → treated as findings/conclusion
 *   This crude split captures the common abstract structure:
 *   "Background ... Methods ... Results ... Conclusion ..."
 *
 * @param {import('../retriever/normalizer').Document} doc
 * @returns {Array<{ text: string, sectionType: string, weight: number }>}
 */
const chunkDocument = (doc) => {
  const chunks = [];

  // --- Section-aware path (PMC full text was parsed) ---
  if (doc.sections) {
    for (const [section, text] of Object.entries(doc.sections)) {
      if (!text || text.trim().length < 80) continue;
      chunks.push({
        text:        text.trim().slice(0, MAX_CHARS_PER_CHUNK),
        sectionType: section,
        weight:      SECTION_WEIGHTS[section] ?? 0.50,
      });
    }
    if (chunks.length > 0) return chunks;
  }

  // --- Abstract-only path ---
  const abstract = (doc.abstract ?? '').trim();
  if (abstract.length < MIN_ABSTRACT_CHARS) return [];

  if (abstract.length <= MAX_CHARS_PER_CHUNK) {
    // Short abstract — use as single chunk, classify by keyword presence
    const sectionType = /result|found|showed|demonstrat|efficac|survival|response/i
      .test(abstract) ? 'results' : 'abstract';
    chunks.push({ text: abstract, sectionType, weight: SECTION_WEIGHTS[sectionType] ?? 0.70 });
  } else {
    // Long abstract — split at midpoint or at a section transition keyword
    const splitPoint = findSectionBreak(abstract);
    const firstHalf  = abstract.slice(0, splitPoint).trim();
    const secondHalf = abstract.slice(splitPoint).trim();

    if (firstHalf.length >= 80) {
      chunks.push({ text: firstHalf, sectionType: 'abstract', weight: SECTION_WEIGHTS.abstract });
    }
    if (secondHalf.length >= 80) {
      // Second half typically contains Results + Conclusion
      chunks.push({ text: secondHalf.slice(0, MAX_CHARS_PER_CHUNK), sectionType: 'results', weight: SECTION_WEIGHTS.results });
    }
  }

  return chunks;
};

/**
 * Finds a good character position to split a long abstract.
 * Prefers a split at "Results:", "Findings:", or "Conclusion:";
 * falls back to the midpoint.
 *
 * @param {string} text
 * @returns {number}  Character index for the split
 */
const findSectionBreak = (text) => {
  const patterns = [
    /\b(?:Results|Findings|Conclusions?|Outcome[s]?)[:\s]/i,
    /\b(?:We found|We observed|Our results|Our findings)[:\s]/i,
  ];

  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match && match.index > text.length * 0.25 && match.index < text.length * 0.75) {
      return match.index;
    }
  }

  return Math.floor(text.length / 2);
};

// ---------------------------------------------------------------------------
// Chunk scoring
// ---------------------------------------------------------------------------

/**
 * Scores a chunk against the query to determine which excerpts to include.
 *
 * Score = section_weight × keyword_density
 *
 * keyword_density = fraction of query terms found in the chunk text.
 * Section weight amplifies chunks from high-evidence sections (Results).
 *
 * This is a lightweight BM25-style computation — we already have the full
 * BM25 ranker upstream.  Here we just need a fast relative score to
 * select between sections of the SAME document.
 *
 * @param {string} chunkText
 * @param {string} queryText        — Primary expanded query variant
 * @param {number} sectionWeight
 * @returns {number}  ∈ [0, 1]
 */
const scoreChunk = (chunkText, queryText, sectionWeight) => {
  const queryTokens = queryText
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 4); // Skip short words — no signal

  if (queryTokens.length === 0) return sectionWeight;

  const chunkLower = chunkText.toLowerCase();
  const hits = queryTokens.filter((t) => chunkLower.includes(t)).length;
  const density = hits / queryTokens.length; // 0–1

  return sectionWeight * (0.5 + 0.5 * density); // Weight × density boost
};

// ---------------------------------------------------------------------------
// Context assembly
// ---------------------------------------------------------------------------

/**
 * Formats a single document block for prompt injection.
 *
 * Format:
 *   [N] TITLE (YEAR) — EVIDENCE_LEVEL | STUDY_TYPE
 *       Journal: JOURNAL | Citations: N/year
 *       CHUNK_TEXT
 *
 * The [N] number is the citation index the LLM uses in its response.
 * Evidence level is surfaced prominently so the model's weighting reflects it.
 *
 * @param {import('../retriever/normalizer').Document} doc
 * @param {number}  citationIndex   — 1-based
 * @param {string}  chunkText
 * @param {string}  [mode]          — 'research' | 'patient'
 * @returns {string}
 */
const formatDocumentBlock = (doc, citationIndex, chunkText, mode = 'research') => {
  const year        = doc.year > 0 ? doc.year : 'Year unknown';
  const evidence    = doc._evidenceLevel ?? 'Unknown';
  const studyType   = doc.studyType ?? 'Study';
  const journal     = doc.journal   ? `Journal: ${doc.journal}` : '';

  const citVel      = doc._citationVelocity > 0
    ? `${Math.round(doc.citationCount / Math.max(new Date().getFullYear() - doc.year, 1))} cites/yr`
    : '';

  const metaParts = [journal, citVel].filter(Boolean).join(' | ');

  const lines = [
    `[${citationIndex}] ${doc.title} (${year})`,
    `    Evidence: ${evidence} | Type: ${studyType}${metaParts ? ` | ${metaParts}` : ''}`,
    `    ${chunkText.replace(/\n+/g, ' ').trim()}`,
  ];

  return lines.join('\n');
};

/**
 * Formats a clinical trial block separately from literature blocks.
 *
 * @param {import('../retriever/normalizer').Document} trial
 * @param {number} citationIndex
 * @returns {string}
 */
const formatTrialBlock = (trial, citationIndex) => {
  const status    = trial.trialStatus ?? 'Unknown';
  const phase     = trial.trialPhase  ?? '';
  const locations = trial.trialLocations?.slice(0, 3).join('; ') ?? '';

  const eligibility = trial.eligibilityText
    ? `    Eligibility: ${trial.eligibilityText.slice(0, 300).replace(/\n+/g, ' ').trim()}...`
    : '';

  const lines = [
    `[${citationIndex}] TRIAL: ${trial.title}`,
    `    ${trial.trialId} | Status: ${status}${phase ? ` | ${phase}` : ''}`,
    `    ${trial.abstract?.slice(0, 400).replace(/\n+/g, ' ').trim() ?? ''}`,
    eligibility,
    locations ? `    Locations: ${locations}` : '',
  ];

  return lines.filter(Boolean).join('\n');
};

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * @typedef {object} BuiltContext
 * @property {string}   contextBlock     — Formatted string injected into the prompt
 * @property {Array}    includedSources  — Metadata for each included document
 * @property {number}   estimatedTokens  — Approximate context token count
 * @property {boolean}  budgetExceeded   — True if documents were dropped to fit
 */

/**
 * Builds the context block for prompt injection.
 *
 * Algorithm:
 *   1. Separate trials from articles (trials go into their own section)
 *   2. For each article: chunk → score chunks → pick best chunk per doc
 *   3. Rank all (doc, chunk) pairs by: hybridScore × chunkScore
 *   4. Greedily include pairs until the character budget is exhausted
 *   5. Format all included pairs into numbered blocks
 *
 * @param {import('../retriever/normalizer').Document[]} rankedDocs
 *   Top-K documents from ranker/mmrSelector, in ranked order.
 * @param {string} primaryQuery
 *   Used for chunk scoring (not the full expanded set).
 * @param {string} [mode='research']
 * @param {string} [requestId]
 * @returns {BuiltContext}
 */
const buildContext = (rankedDocs, primaryQuery, mode = 'research', requestId) => {
  const articles = rankedDocs.filter((d) => d.docType !== 'trial');
  const trials   = rankedDocs.filter((d) => d.docType === 'trial');

  // --- Step 1: Produce (doc, chunk) candidates for articles ---
  const candidates = [];
  for (const doc of articles) {
    const chunks = chunkDocument(doc);
    if (chunks.length === 0) continue;

    // Score each chunk and pick the best one for this document
    const scored = chunks
      .map((chunk) => ({
        doc,
        chunk,
        chunkScore: scoreChunk(chunk.text, primaryQuery, chunk.weight),
      }))
      .sort((a, b) => b.chunkScore - a.chunkScore);

    const best = scored[0];
    // Overall priority = document relevance × chunk quality
    const priority = (doc._hybridScore ?? 0.5) * best.chunkScore;
    candidates.push({ ...best, priority });
  }

  // Sort by priority so we include the best material first
  candidates.sort((a, b) => b.priority - a.priority);

  // --- Step 2: Greedily fill character budget ---
  let usedChars       = 0;
  const included      = [];
  let budgetExceeded  = false;

  for (const candidate of candidates) {
    const blockChars = candidate.chunk.text.length + 200; // +200 for metadata lines
    if (usedChars + blockChars > MAX_CONTEXT_CHARS) {
      budgetExceeded = true;
      continue; // Try next — a shorter chunk might still fit
    }
    included.push(candidate);
    usedChars += blockChars;
  }

  // --- Step 3: Build numbered blocks ---
  const blocks          = [];
  const includedSources = [];
  let   citationIndex   = 1;

  // Literature blocks
  if (included.length > 0) {
    blocks.push('=== RESEARCH LITERATURE ===');
    for (const { doc, chunk } of included) {
      blocks.push(formatDocumentBlock(doc, citationIndex, chunk.text, mode));
      includedSources.push({
        citationIndex,
        id:            doc.id,
        title:         doc.title,
        year:          doc.year,
        journal:       doc.journal,
        evidenceLevel: doc._evidenceLevel,
        studyType:     doc.studyType,
        doi:           doc.doi,
        url:           doc.url,
        hybridScore:   doc._hybridScore,
        scoreBreakdown: doc._scoreBreakdown,
      });
      citationIndex++;
    }
  }

  // Trial blocks (always included if present — not subject to char budget)
  if (trials.length > 0) {
    blocks.push('\n=== CLINICAL TRIALS ===');
    for (const trial of trials.slice(0, 4)) { // Cap at 4 trials
      blocks.push(formatTrialBlock(trial, citationIndex));
      includedSources.push({
        citationIndex,
        id:       trial.id,
        title:    trial.title,
        trialId:  trial.trialId,
        status:   trial.trialStatus,
        phase:    trial.trialPhase,
        url:      trial.url,
        docType:  'trial',
      });
      citationIndex++;
    }
  }

  const contextBlock      = blocks.join('\n\n');
  const estimatedTokens   = Math.ceil(contextBlock.length / CHARS_PER_TOKEN);

  logger.info({
    articlesIncluded: included.length,
    articlesDropped:  candidates.length - included.length,
    trialsIncluded:   Math.min(trials.length, 4),
    estimatedTokens,
    budgetExceeded,
    requestId,
  }, 'Context built');

  return { contextBlock, includedSources, estimatedTokens, budgetExceeded };
};

module.exports = { buildContext, chunkDocument, scoreChunk, formatDocumentBlock };