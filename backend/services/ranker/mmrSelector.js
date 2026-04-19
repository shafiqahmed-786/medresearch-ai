'use strict';

const { cosineSimilarity } = require('../../utils/vectorMath');
const { createChildLogger } = require('../../config/logger');
const { MMR_LAMBDA }        = require('../../config/constants');

const logger = createChildLogger('mmrSelector');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Default λ for the MMR formula.
 * λ = 1.0 → pure relevance (no diversity enforcement)
 * λ = 0.0 → pure novelty  (ignore relevance, pick maximally diverse set)
 * λ = 0.6 → 60 % relevance + 40 % novelty
 *
 * For medical literature: 0.6 prevents 8 papers from the same research group
 * dominating the final set while keeping top-scored papers in the output.
 * Read from constants.js — can be overridden per-request.
 */
const DEFAULT_LAMBDA = MMR_LAMBDA ?? 0.6;

/** Default number of documents to return. */
const DEFAULT_K = 8;

// ---------------------------------------------------------------------------
// MMR implementation
// ---------------------------------------------------------------------------

/**
 * Maximal Marginal Relevance selection.
 *
 * The MMR objective:
 *   argmax_dᵢ ∈ R\S [ λ · sim(dᵢ, q) − (1−λ) · max_{dⱼ ∈ S} sim(dᵢ, dⱼ) ]
 *
 * where:
 *   R = remaining candidates not yet selected
 *   S = already-selected set
 *   sim(dᵢ, q)  = relevance of document i to the query (hybrid score)
 *   sim(dᵢ, dⱼ) = similarity between documents (cosine on embeddings)
 *
 * At each iteration we pick the document from R that maximises this tradeoff.
 * The algorithm is O(k · |R|) where |R| ≤ 150 — trivially fast.
 *
 * Why this matters:
 *   Without MMR, the top-8 from a pure relevance sort might include 6 papers
 *   from the same Johns Hopkins RCT, 2 Cochrane reviews of those same papers,
 *   and zero phase-2 trials or international cohort studies.  The LLM then
 *   synthesises an answer from a narrow slice of the evidence landscape.
 *
 *   MMR guarantees semantic diversity: the 2nd pick is penalised for overlapping
 *   with the 1st; the 3rd for overlapping with both.  The result covers more
 *   of the evidence space and produces more balanced LLM responses.
 *
 * @param {import('../retriever/normalizer').Document[]} candidates
 *   Documents sorted by _hybridScore, annotated with _embedding (Float32Array|null)
 * @param {Float32Array} queryEmbedding
 *   Query vector from embeddingService
 * @param {number} [k=8]
 *   Number of documents to return
 * @param {number} [lambda=0.6]
 *   MMR balance parameter
 * @param {string} [requestId]
 * @returns {import('../retriever/normalizer').Document[]}
 *   k documents in MMR-selected order (not sorted by score — order is meaningful)
 */
const select = (candidates, queryEmbedding, k = DEFAULT_K, lambda = DEFAULT_LAMBDA, requestId) => {
  if (candidates.length === 0) return [];
  if (candidates.length <= k) {
    logger.debug({ candidates: candidates.length, k, requestId }, 'MMR: fewer candidates than k — returning all');
    return candidates;
  }

  const start = Date.now();

  // Separate candidates with and without embeddings.
  // Documents without embeddings (embedding sidecar fallback) use only the
  // relevance score component and receive no diversity penalty.
  const hasEmbedding = candidates.map((d) => d._embedding !== null && d._embedding !== undefined);

  // We work with _hybridScore as the relevance measure inside MMR.
  // Normalise across this batch so scores are comparable.
  const maxHybrid  = Math.max(...candidates.map((d) => d._hybridScore ?? 0));
  const minHybrid  = Math.min(...candidates.map((d) => d._hybridScore ?? 0));
  const hybridRange = maxHybrid - minHybrid || 1;

  const relevance = candidates.map((d) =>
    ((d._hybridScore ?? 0) - minHybrid) / hybridRange
  );

  const selected    = [];   // Indices of selected documents (in selection order)
  const remaining   = candidates.map((_, i) => i); // Indices of remaining candidates

  while (selected.length < k && remaining.length > 0) {
    let bestIdx   = -1;
    let bestScore = -Infinity;

    for (const ri of remaining) {
      const rel = relevance[ri];

      // Diversity penalty: max cosine similarity to any already-selected document
      let maxSim = 0;
      if (selected.length > 0 && hasEmbedding[ri]) {
        const docEmb = candidates[ri]._embedding;
        for (const si of selected) {
          if (hasEmbedding[si]) {
            const sim = cosineSimilarity(docEmb, candidates[si]._embedding);
            if (sim > maxSim) maxSim = sim;
          }
        }
      }

      // Documents without embeddings: treat maxSim as 0 (no penalty applied)
      const mmrScore = lambda * rel - (1 - lambda) * maxSim;

      if (mmrScore > bestScore) {
        bestScore = mmrScore;
        bestIdx   = ri;
      }
    }

    if (bestIdx === -1) break;

    selected.push(bestIdx);
    const pos = remaining.indexOf(bestIdx);
    remaining.splice(pos, 1);
  }

  const result = selected.map((i) => ({
    ...candidates[i],
    _mmrRank:      selected.indexOf(i) + 1,
    _mmrLambda:    lambda,
  }));

  logger.info({
    input:     candidates.length,
    k,
    lambda,
    selected:  result.length,
    elapsedMs: Date.now() - start,
    requestId,
  }, 'MMR selection complete');

  return result;
};

// ---------------------------------------------------------------------------
// Specialised variant: trial-aware MMR
// ---------------------------------------------------------------------------

/**
 * MMR variant that guarantees at least one trial document in the output
 * when trials are present in the candidate set, regardless of their score.
 *
 * In many queries the top-8 by score are all journal articles.  For clinical
 * trial search intent (TRIAL_SEARCH, TREATMENT_OPTIONS) we want to ensure the
 * LLM always has at least one recruiting trial to present.
 *
 * @param {import('../retriever/normalizer').Document[]} candidates
 * @param {Float32Array} queryEmbedding
 * @param {number} [k=8]
 * @param {number} [lambda=0.6]
 * @param {boolean} [ensureTrial=false] — Force at least one trial in output
 * @param {string} [requestId]
 * @returns {import('../retriever/normalizer').Document[]}
 */
const selectWithTrials = (candidates, queryEmbedding, k = DEFAULT_K, lambda = DEFAULT_LAMBDA, ensureTrial = false, requestId) => {
  const base = select(candidates, queryEmbedding, k, lambda, requestId);

  if (!ensureTrial) return base;

  const hasTrial = base.some((d) => d.docType === 'trial');
  if (hasTrial)   return base;

  // No trial in current selection — find the best-scoring trial and swap it
  // into the last position (displacing the lowest-scoring article)
  const topTrial = candidates
    .filter((d) => d.docType === 'trial' && !base.some((b) => b.id === d.id))
    .sort((a, b) => (b._hybridScore ?? 0) - (a._hybridScore ?? 0))[0];

  if (!topTrial) return base; // No trials available at all

  logger.debug({ trialId: topTrial.id, requestId }, 'MMR: injecting top trial to satisfy ensureTrial constraint');

  return [...base.slice(0, k - 1), { ...topTrial, _mmrInjected: true }];
};

module.exports = { select, selectWithTrials, DEFAULT_LAMBDA, DEFAULT_K };
