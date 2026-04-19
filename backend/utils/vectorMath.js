'use strict';

/**
 * Pure vector math utilities.
 *
 * All functions accept Float32Array for performance — V8 can SIMD-optimise
 * typed array loops far better than regular JS arrays.  Callers that receive
 * plain number[] should convert first: new Float32Array(arr).
 *
 * No external dependencies — this module must remain importable in any
 * environment, including Python sidecars calling Node via child_process.
 */

// ---------------------------------------------------------------------------
// Core operations
// ---------------------------------------------------------------------------

/**
 * Dot product of two equal-length vectors.
 * @param {Float32Array} a
 * @param {Float32Array} b
 * @returns {number}
 */
const dotProduct = (a, b) => {
  if (a.length !== b.length) {
    throw new RangeError(`dotProduct: vector length mismatch (${a.length} vs ${b.length})`);
  }
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
};

/**
 * L2 (Euclidean) norm of a vector.
 * @param {Float32Array} v
 * @returns {number}
 */
const l2Norm = (v) => {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
  return Math.sqrt(sum);
};

/**
 * Returns a new unit-length vector (in-place modification avoided for safety).
 * Returns the zero vector unchanged — callers must handle the degenerate case.
 * @param {Float32Array} v
 * @returns {Float32Array}
 */
const l2Normalize = (v) => {
  const norm = l2Norm(v);
  if (norm === 0) return new Float32Array(v.length);
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / norm;
  return out;
};

/**
 * Cosine similarity ∈ [-1, 1].
 * Inputs do not need to be pre-normalised — this function normalises internally.
 * Returns 0 for zero vectors (safe default for missing embeddings).
 *
 * @param {Float32Array|number[]} a
 * @param {Float32Array|number[]} b
 * @returns {number}
 */
const cosineSimilarity = (a, b) => {
  const fa = a instanceof Float32Array ? a : new Float32Array(a);
  const fb = b instanceof Float32Array ? b : new Float32Array(b);

  if (fa.length !== fb.length) {
    throw new RangeError(`cosineSimilarity: length mismatch (${fa.length} vs ${fb.length})`);
  }

  const normA = l2Norm(fa);
  const normB = l2Norm(fb);
  if (normA === 0 || normB === 0) return 0;

  return dotProduct(fa, fb) / (normA * normB);
};

/**
 * Unweighted mean of an array of equal-length vectors.
 * Returns a zero vector when the input array is empty.
 *
 * @param {Float32Array[]} vecs
 * @returns {Float32Array}
 */
const vectorMean = (vecs) => {
  if (vecs.length === 0) return new Float32Array(0);
  const dim = vecs[0].length;
  const out  = new Float32Array(dim);
  for (const v of vecs) {
    if (v.length !== dim) throw new RangeError('vectorMean: all vectors must have the same dimension');
    for (let i = 0; i < dim; i++) out[i] += v[i];
  }
  for (let i = 0; i < dim; i++) out[i] /= vecs.length;
  return out;
};

/**
 * Weighted mean of an array of equal-length vectors.
 * Weights are normalised internally — they need not sum to 1.
 *
 * @param {Float32Array[]} vecs
 * @param {number[]}       weights  — One weight per vector
 * @returns {Float32Array}
 */
const weightedVectorMean = (vecs, weights) => {
  if (vecs.length !== weights.length) {
    throw new RangeError('weightedVectorMean: vecs and weights must have the same length');
  }
  if (vecs.length === 0) return new Float32Array(0);

  const dim       = vecs[0].length;
  const totalWeight = weights.reduce((s, w) => s + w, 0);
  if (totalWeight === 0) return new Float32Array(dim);

  const out = new Float32Array(dim);
  for (let vi = 0; vi < vecs.length; vi++) {
    const w = weights[vi] / totalWeight;
    for (let i = 0; i < dim; i++) out[i] += vecs[vi][i] * w;
  }
  return out;
};

/**
 * Euclidean distance between two vectors.
 * @param {Float32Array} a
 * @param {Float32Array} b
 * @returns {number}
 */
const euclideanDistance = (a, b) => {
  if (a.length !== b.length) throw new RangeError('euclideanDistance: length mismatch');
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
};

module.exports = {
  dotProduct,
  l2Norm,
  l2Normalize,
  cosineSimilarity,
  vectorMean,
  weightedVectorMean,
  euclideanDistance,
};
