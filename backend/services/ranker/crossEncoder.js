'use strict';

const { withRetry }         = require('../../utils/apiRetry');
const { sigmoid }           = require('../../utils/scoreNormalizer');
const { createChildLogger } = require('../../config/logger');
const { SIDECAR_URLS }      = require('../../config/index');
const axios                 = require('axios');

const logger = createChildLogger('crossEncoder');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Batch size for the cross-encoder HTTP call.
 * The ms-marco-MiniLM-L-6-v2 model processes pairs in one forward pass.
 * Smaller batches reduce per-batch latency but increase total overhead.
 * 50 is a good balance: ~150 ms per batch at float32, 3 batches for 150 docs.
 */
const RERANK_BATCH_SIZE = 50;

/**
 * Maximum characters of document text sent to the cross-encoder.
 * The underlying model has a 512-token context window.
 * 800 chars ≈ 600 tokens — leaves room for the query without truncation artefacts.
 */
const MAX_DOC_CHARS = 800;

/**
 * Cross-encoder sidecar URL (ms-marco-MiniLM-L-6-v2).
 * Running as a Flask server on port 5002.
 */
const CROSS_ENCODER_URL = SIDECAR_URLS?.CROSS_ENCODER ?? 'http://localhost:5002';

// ---------------------------------------------------------------------------
// Document text for cross-encoder
// ---------------------------------------------------------------------------

/**
 * Builds the document-side text for a cross-encoder pair.
 * Uses Title + Abstract (not the full BM25 corpus text) because the cross-
 * encoder model was fine-tuned on short query-passage pairs, not long
 * concatenations.  Sending too much text causes truncation at the *end*,
 * which often loses the Results and Conclusions — the most relevant sections.
 *
 * For trial documents we use Title + EligibilityCriteria (first 800 chars).
 *
 * @param {import('../retriever/normalizer').Document} doc
 * @returns {string}
 */
const buildCrossEncoderDocText = (doc) => {
  const title = (doc.title ?? '').trim();
  const body  = doc.docType === 'trial'
    ? (doc.eligibilityText ?? doc.abstract ?? '').trim()
    : (doc.abstract ?? '').trim();

  // Title prepended because the cross-encoder attends heavily to the start
  return `${title}. ${body}`.slice(0, MAX_DOC_CHARS);
};

// ---------------------------------------------------------------------------
// HTTP batch scoring
// ---------------------------------------------------------------------------

/**
 * Sends one batch of (query, document) pairs to the cross-encoder sidecar
 * and returns raw logit scores (one per pair).
 *
 * The sidecar runs:
 *   model = CrossEncoder('cross-encoder/ms-marco-MiniLM-L-6-v2', max_length=512)
 *   scores = model.predict(pairs)  # returns float32 logits
 *
 * Logits are unbounded (typically -10 to +10); we apply sigmoid downstream
 * to map them to [0, 1] before combining with other signals.
 *
 * @param {Array<{ query: string, document: string }>} pairs
 * @param {string} [requestId]
 * @returns {Promise<number[]>}  Raw logit scores, same order as pairs
 */
const scoreBatch = async (pairs, requestId) => {
  const response = await withRetry(
    () => axios.post(`${CROSS_ENCODER_URL}/rerank`, { pairs }, {
      timeout: 30_000,
      headers: { 'Content-Type': 'application/json' },
    }),
    {
      label:       'cross-encoder-batch',
      requestId,
      maxAttempts:  3,
      baseDelayMs: 500,
    }
  );

  const scores = response.data?.scores;
  if (!Array.isArray(scores) || scores.length !== pairs.length) {
    throw new Error(
      `Cross-encoder returned ${scores?.length ?? 'no'} scores for ${pairs.length} pairs`
    );
  }

  return scores;
};

// ---------------------------------------------------------------------------
// Main function
// ---------------------------------------------------------------------------

/**
 * Stage 2: Cross-encoder precision reranking.
 *
 * Why cross-encoders beat bi-encoders for precision:
 *
 *   Bi-encoders embed query and document INDEPENDENTLY, then compare vectors.
 *   This is fast (embeddings are cached) but lossy — the model cannot see
 *   both texts simultaneously, so it cannot detect subtle semantic mismatches.
 *
 *   Cross-encoders concatenate [QUERY] [SEP] [DOCUMENT] and feed both through
 *   the full transformer in a single forward pass.  Every attention head can
 *   attend from any query token to any document token.  This is 40–60% more
 *   precise for relevance classification at the cost of ~3 ms per pair.
 *
 *   For 150 candidates: 150 × 3 ms ≈ 450 ms — acceptable latency for a
 *   medical research query where quality matters more than speed.
 *
 * Pipeline:
 *   1. Build (query, docText) pairs for all candidates
 *   2. Batch into groups of RERANK_BATCH_SIZE (50)
 *   3. Send each batch to the Python sidecar concurrently
 *   4. Apply sigmoid to convert logits → probabilities [0, 1]
 *   5. Attach _crossScore to each document and sort descending
 *
 * @param {string}                                       queryText
 *   — The primary query string (first expanded variant from queryProcessor)
 * @param {import('../retriever/normalizer').Document[]} candidates
 *   — Top-150 from Stage 1 bi-encoder
 * @param {string}                                       [requestId]
 * @returns {Promise<import('../retriever/normalizer').Document[]>}
 *   Candidates sorted by _crossScore descending, annotated with _crossScore
 */
const rerank = async (queryText, candidates, requestId) => {
  const start = Date.now();

  if (candidates.length === 0) {
    logger.warn({ requestId }, 'crossEncoder received 0 candidates');
    return [];
  }

  // ── Step 1: Build pairs ────────────────────────────────────────────────
  const pairs = candidates.map((doc) => ({
    query:    queryText,
    document: buildCrossEncoderDocText(doc),
  }));

  // ── Step 2: Batch ─────────────────────────────────────────────────────
  const batches = [];
  for (let i = 0; i < pairs.length; i += RERANK_BATCH_SIZE) {
    batches.push({ pairs: pairs.slice(i, i + RERANK_BATCH_SIZE), offset: i });
  }

  logger.debug({
    candidates: candidates.length,
    batches:    batches.length,
    batchSize:  RERANK_BATCH_SIZE,
    requestId,
  }, 'crossEncoder: sending batches to sidecar');

  // ── Step 3: Score batches — run concurrently ───────────────────────────
  // Concurrent batch calls cut total latency roughly by batch count.
  // The sidecar is single-threaded but the HTTP overhead is parallelised.
  const rawScores = new Array(candidates.length).fill(0);

  let scoringFailed = false;
  try {
    const batchResults = await Promise.all(
      batches.map((batch) => scoreBatch(batch.pairs, requestId))
    );

    for (let bi = 0; bi < batches.length; bi++) {
      const { offset } = batches[bi];
      for (let pi = 0; pi < batchResults[bi].length; pi++) {
        rawScores[offset + pi] = batchResults[bi][pi];
      }
    }
  } catch (err) {
    // Cross-encoder sidecar failure: fall back to stage-1 scores.
    // This is worse than cross-encoder ranking but far better than crashing.
    logger.error(
      { message: err.message, requestId },
      'Cross-encoder sidecar failed — using Stage 1 scores as fallback'
    );
    scoringFailed = true;
  }

  // ── Step 4 & 5: Apply sigmoid, annotate, sort ─────────────────────────
  const reranked = candidates.map((doc, i) => ({
    ...doc,
    _crossRawLogit: rawScores[i],
    // Sigmoid maps logits to [0,1]; a logit of 0 punches 0.5 (neutral)
    _crossScore:    scoringFailed
      ? (doc._stage1Score ?? 0.5)   // Fallback to Stage 1 score
      : sigmoid(rawScores[i]),
    _crossEncoderUsed: !scoringFailed,
  }));

  reranked.sort((a, b) => b._crossScore - a._crossScore);

  logger.info({
    input:     candidates.length,
    output:    reranked.length,
    topScore:  reranked[0]?._crossScore?.toFixed(4),
    fallback:  scoringFailed,
    elapsedMs: Date.now() - start,
    requestId,
  }, 'Stage 2 cross-encoder complete');

  return reranked;
};

module.exports = { rerank, buildCrossEncoderDocText };
