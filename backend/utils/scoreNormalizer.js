'use strict';

/**
 * Min-max normalisation utilities.
 *
 * Every signal entering hybridScorer operates on a different scale:
 *   - BM25 raw scores can be 0–25+
 *   - Cosine similarity is already [-1, 1]
 *   - Citation velocity is log-normalised but still unbounded above
 *   - Cross-encoder scores are logits ranging roughly [-10, 10]
 *
 * Mixing un-normalised signals via a weighted sum would let the largest-
 * valued signal dominate regardless of its assigned weight.  Min-max
 * normalisation maps each signal to [0, 1] before they are combined.
 *
 * Degenerate cases (all values identical, empty array, NaN values) return
 * safe defaults — 0.5 (neutral) — rather than throwing or emitting Infinity.
 */

/**
 * Min-max normalises an array of numbers to [0, 1].
 *
 * Degenerate cases:
 *   - Empty array → []
 *   - All values identical → every element becomes 0.5 (uninformative neutral)
 *   - NaN / Infinity values are replaced with 0 before normalisation
 *
 * @param {number[]} scores
 * @returns {number[]}
 */
const normalize = (scores) => {
  if (!Array.isArray(scores) || scores.length === 0) return [];

  // Sanitise: replace NaN / ±Infinity with 0
  const clean = scores.map((s) => (Number.isFinite(s) ? s : 0));

  const min = Math.min(...clean);
  const max = Math.max(...clean);
  const range = max - min;

  if (range === 0) {
    // All values are identical — no information in this signal
    return clean.map(() => 0.5);
  }

  return clean.map((s) => (s - min) / range);
};

/**
 * Normalises scores stored in an array of objects by a given key.
 * Writes the normalised value to a new key `${key}_norm` on each object.
 * Returns the mutated array for chaining.
 *
 * @template T
 * @param {T[]}   items
 * @param {string} key      — Property to read raw scores from
 * @param {string} [outKey] — Property to write normalised scores to (default: `${key}Norm`)
 * @returns {T[]}
 *
 * @example
 * const docs = [{ bm25: 12.3, ... }, { bm25: 4.1, ... }];
 * normalizeField(docs, 'bm25');
 * // docs[0].bm25Norm === 1.0, docs[1].bm25Norm === 0.0
 */
const normalizeField = (items, key, outKey) => {
  if (!items || items.length === 0) return items;
  const out  = outKey ?? `${key}Norm`;
  const raw  = items.map((item) => item[key] ?? 0);
  const nrm  = normalize(raw);
  items.forEach((item, i) => { item[out] = nrm[i]; });
  return items;
};

/**
 * Clamps a value to [min, max].
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

/**
 * Applies sigmoid to squash any real-valued score to (0, 1).
 * Useful for cross-encoder logits before combining with normalised signals.
 * @param {number} x
 * @returns {number}
 */
const sigmoid = (x) => 1 / (1 + Math.exp(-x));

module.exports = { normalize, normalizeField, clamp, sigmoid };
