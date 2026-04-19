'use strict';

const { cosineSimilarity }          = require('../../utils/vectorMath');
const { BM25 }                      = require('../../utils/bm25');
const { normalize, normalizeField } = require('../../utils/scoreNormalizer');
const embeddingService              = require('../../services/embeddingService');
const { createChildLogger }         = require('../../config/logger');

const logger = createChildLogger('biEncoder');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Weights for the Stage 1 combined score.
 * Embedding similarity captures semantic meaning; BM25 handles exact medical
 * terminology that embedding models sometimes conflate (drug names, gene IDs).
 *
 * Stage 1 is a high-recall filter — precision is not critical here because
 * the cross-encoder in Stage 2 will re-score candidates with full attention.
 * We lean toward embedding (0.6) to capture semantic variation.
 */
const BI_ENCODER_WEIGHTS = {
  embedding: 0.60,
  bm25:      0.40,
};

/**
 * Number of candidates forwarded to Stage 2 cross-encoder.
 * 150 is the practical sweet spot: large enough for the cross-encoder to find
 * excellent precision results, small enough that 150 × ~3 ms ≈ 450 ms latency.
 */
const TOP_K_CANDIDATES = 150;

// ---------------------------------------------------------------------------
// Document text builder
// ---------------------------------------------------------------------------

/**
 * Constructs the text string that represents a document for embedding and BM25.
 * Uses a weighted concatenation strategy:
 *   Title is repeated × 3 because titles are high-density, curated signal.
 *   Abstract / eligibility text provides the bulk semantic content.
 *   MeSH terms are appended to improve exact-term matching in BM25.
 *
 * @param {import('../retriever/normalizer').Document} doc
 * @returns {string}
 */
const buildDocumentText = (doc) => {
  const title   = (doc.title ?? '').trim();
  const body    = (doc.abstract ?? doc.eligibilityText ?? '').trim().slice(0, 1500);
  const mesh    = (doc.meshTerms ?? []).join(', ');
  const journal = (doc.journal ?? '').trim();

  // Title repeated × 3 boosts its weight in both embedding space and BM25 IDF
  return [title, title, title, body, mesh, journal].filter(Boolean).join('. ');
};

/**
 * Constructs the query text for embedding.
 * Incorporates all 5 expanded query variants, joined with a separator that
 * the embedding model treats as distinct semantic units.
 *
 * @param {import('./index').ProcessedQuery} processedQuery
 * @returns {string}
 */
const buildQueryText = (processedQuery) => {
  const { expanded = [], entities = {}, pico = {} } = processedQuery;

  const parts = [...expanded];

  // Append PICO fields if available — they carry precise intent signal
  if (pico.population)    parts.push(`Population: ${pico.population}`);
  if (pico.intervention)  parts.push(`Intervention: ${pico.intervention}`);
  if (pico.outcome)       parts.push(`Outcome: ${pico.outcome}`);
  if (pico.comparator)    parts.push(`Comparator: ${pico.comparator}`);

  // MeSH preferred terms for exact-match boost
  const meshTerms = entities.normalizedTerms ?? [];
  if (meshTerms.length > 0) parts.push(meshTerms.join(', '));

  return parts.join('. ');
};

// ---------------------------------------------------------------------------
// Main function
// ---------------------------------------------------------------------------

/**
 * Stage 1: Fast bi-encoder candidate selection.
 *
 * Pipeline:
 *   1. Build document corpus text (title×3 + abstract + MeSH)
 *   2. Embed query and all documents via embeddingService (Redis-cached)
 *   3. Compute cosine similarity between query and each document
 *   4. Build BM25 index from corpus; score all documents
 *   5. Normalise both signals to [0,1]
 *   6. Combine with configured weights into a stage-1 score
 *   7. Return top-150 sorted by stage-1 score descending
 *
 * @param {import('../retriever/normalizer').Document[]} documents
 * @param {import('./index').ProcessedQuery}             processedQuery
 * @param {string}                                       [requestId]
 * @returns {Promise<import('../retriever/normalizer').Document[]>}
 *   Top-150 documents annotated with _stage1Score, _cosineSim, _bm25Score
 */
const selectCandidates = async (documents, processedQuery, requestId) => {
  const start = Date.now();

  if (documents.length === 0) {
    logger.warn({ requestId }, 'biEncoder received 0 documents');
    return [];
  }

  // ── Step 1: Build corpus text ──────────────────────────────────────────
  const corpusTexts = documents.map(buildDocumentText);
  const queryText   = buildQueryText(processedQuery);

  logger.debug({
    docCount:  documents.length,
    queryLen:  queryText.length,
    requestId,
  }, 'biEncoder: corpus and query text built');

  // ── Step 2: Embed in parallel ──────────────────────────────────────────
  // embeddingService hits the all-MiniLM-L6-v2 sidecar and caches by SHA-256.
  // Documents that appeared in a previous query reuse cached embeddings.
  let queryEmbedding;
  let docEmbeddings;

  try {
    [queryEmbedding, docEmbeddings] = await Promise.all([
      embeddingService.embed(queryText, requestId),
      embeddingService.embedBatch(corpusTexts, requestId),
    ]);
  } catch (err) {
    // Embedding sidecar failure: fall back to BM25-only ranking.
    // This degrades quality but keeps the pipeline alive.
    logger.error({ message: err.message, requestId }, 'Embedding sidecar unavailable — falling back to BM25-only ranking');
    return bm25OnlyFallback(documents, processedQuery, requestId);
  }

  // ── Step 3: Cosine similarity ──────────────────────────────────────────
  const cosineRaw = docEmbeddings.map((docEmb) =>
    docEmb ? cosineSimilarity(queryEmbedding, docEmb) : 0
  );

  // ── Step 4: BM25 ──────────────────────────────────────────────────────
  // Use the primary query variant (not all 5) to avoid over-boosting papers
  // that match multiple phrasings of the same concept artificially.
  const primaryQuery = processedQuery.expanded?.[0] ?? queryText.slice(0, 200);
  const bm25Index    = new BM25(corpusTexts);
  const bm25Raw      = bm25Index.scoreAll(primaryQuery);

  // ── Step 5: Normalise both signals to [0, 1] ───────────────────────────
  const cosineNorm = normalize(cosineRaw);
  const bm25Norm   = normalize(bm25Raw);

  // ── Step 6: Weighted combination ──────────────────────────────────────
  const { embedding: wEmb, bm25: wBm25 } = BI_ENCODER_WEIGHTS;

  const scored = documents.map((doc, i) => ({
    ...doc,
    _cosineSim:   cosineRaw[i],
    _cosineNorm:  cosineNorm[i],
    _bm25Raw:     bm25Raw[i],
    _bm25Norm:    bm25Norm[i],
    _stage1Score: wEmb * cosineNorm[i] + wBm25 * bm25Norm[i],
    // Store the raw embedding for MMR diversity selection later
    _embedding:   docEmbeddings[i] ?? null,
  }));

  // ── Step 7: Sort and return top-K ────────────────────────────────────
  const candidates = scored
    .sort((a, b) => b._stage1Score - a._stage1Score)
    .slice(0, TOP_K_CANDIDATES);

  logger.info({
    inputDocs:  documents.length,
    candidates: candidates.length,
    elapsedMs:  Date.now() - start,
    topScore:   candidates[0]?._stage1Score?.toFixed(4),
    requestId,
  }, 'Stage 1 bi-encoder complete');

  return candidates;
};

// ---------------------------------------------------------------------------
// BM25-only fallback when embedding sidecar is unavailable
// ---------------------------------------------------------------------------

/**
 * Emergency fallback: pure BM25 ranking without embeddings.
 * Lower quality than the full bi-encoder, but keeps the pipeline running.
 *
 * @param {import('../retriever/normalizer').Document[]} documents
 * @param {import('./index').ProcessedQuery} processedQuery
 * @param {string} [requestId]
 * @returns {import('../retriever/normalizer').Document[]}
 */
const bm25OnlyFallback = (documents, processedQuery, requestId) => {
  logger.warn({ requestId }, 'Running BM25-only fallback ranking');

  const corpusTexts  = documents.map(buildDocumentText);
  const primaryQuery = processedQuery.expanded?.[0] ?? '';
  const bm25Index    = new BM25(corpusTexts);
  const bm25Raw      = bm25Index.scoreAll(primaryQuery);
  const bm25Norm     = normalize(bm25Raw);

  return documents
    .map((doc, i) => ({
      ...doc,
      _cosineSim:   0,
      _cosineNorm:  0,
      _bm25Raw:     bm25Raw[i],
      _bm25Norm:    bm25Norm[i],
      _stage1Score: bm25Norm[i],
      _embedding:   null,
    }))
    .sort((a, b) => b._stage1Score - a._stage1Score)
    .slice(0, TOP_K_CANDIDATES);
};

module.exports = { selectCandidates, buildDocumentText, buildQueryText, TOP_K_CANDIDATES };
