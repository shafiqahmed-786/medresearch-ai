'use strict';

/**
 * Okapi BM25 implementation for medical literature ranking.
 *
 * Formula:
 *   score(q, d) = Σ IDF(qᵢ) · (f(qᵢ,d) · (k1+1)) / (f(qᵢ,d) + k1·(1−b+b·|d|/avgdl))
 *
 * where:
 *   f(qᵢ,d) = term frequency of query term qᵢ in document d
 *   |d|      = document length in tokens
 *   avgdl    = average document length across the corpus
 *   k1       = term saturation parameter (higher = slower saturation)
 *   b        = length normalisation parameter (0 = no normalisation, 1 = full)
 *
 * Standard defaults: k1 = 1.5, b = 0.75 (Okapi BM25 original paper).
 * For medical abstracts (typically shorter, denser terminology) we use
 * k1 = 1.2 and b = 0.65 to reduce length bias.
 */

/**
 * Medical domain stopwords that carry no discriminative value.
 * This list augments standard English stopwords with clinical boilerplate.
 */
const MEDICAL_STOPWORDS = new Set([
  // Standard English
  'a','an','the','and','or','but','in','on','at','to','for','of','with',
  'by','from','up','out','as','is','it','its','be','been','being',
  'was','were','are','have','has','had','do','does','did','will','would',
  'could','should','may','might','shall','can','this','that','these',
  'those','i','we','you','he','she','they','them','their','our','your',
  // Clinical boilerplate
  'patient','patients','study','studies','results','methods','conclusion',
  'background','objective','purpose','aim','aims','design','setting',
  'intervention','interventions','outcome','outcomes','evidence','trial',
  'trials','clinical','based','data','analysis','group','groups',
  'treatment','treatments','compared','comparison','significant','reported',
  'found','showed','demonstrated','associated','included','excluded',
  'conducted','performed','evaluated','assessed','measured','used','using',
]);

/**
 * Tokenises a text string into lowercase alpha-numeric terms,
 * filtering out stopwords and terms shorter than 3 characters.
 * @param {string} text
 * @returns {string[]}
 */
const tokenize = (text) => {
  if (!text || typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ') // preserve hyphens (e.g. "EGFR-mutant")
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !MEDICAL_STOPWORDS.has(t));
};

/**
 * BM25 index for a fixed corpus of documents.
 *
 * Usage:
 *   const bm25 = new BM25(corpus, { k1: 1.2, b: 0.65 });
 *   const score = bm25.score('EGFR erlotinib lung cancer', 0);
 *
 * The corpus is tokenised once at construction time.  Scores are computed
 * lazily per query — no pre-computation needed.
 */
class BM25 {
  /**
   * @param {string[]} corpus  — Array of document text strings (abstract + title)
   * @param {object}   [opts]
   * @param {number}   [opts.k1=1.2]  — Term frequency saturation
   * @param {number}   [opts.b=0.65]  — Length normalisation
   */
  constructor(corpus, opts = {}) {
    this.k1 = opts.k1 ?? 1.2;
    this.b  = opts.b  ?? 0.65;
    this.N  = corpus.length;

    // Tokenise every document once
    this._tokenizedDocs = corpus.map(tokenize);

    // Document lengths
    this._docLengths = this._tokenizedDocs.map((d) => d.length);
    this._avgdl      = this._docLengths.reduce((s, l) => s + l, 0) / (this.N || 1);

    // Pre-compute per-document term frequency maps for O(1) tf lookup
    this._tfMaps = this._tokenizedDocs.map((tokens) => {
      const tf = new Map();
      for (const token of tokens) {
        tf.set(token, (tf.get(token) ?? 0) + 1);
      }
      return tf;
    });

    // Pre-compute document frequencies: df[term] = #docs containing term
    this._df = new Map();
    for (const tfMap of this._tfMaps) {
      for (const term of tfMap.keys()) {
        this._df.set(term, (this._df.get(term) ?? 0) + 1);
      }
    }
  }

  /**
   * Computes the IDF weight for a term using Robertson's smoothed IDF formula:
   *   IDF(t) = ln((N − df(t) + 0.5) / (df(t) + 0.5) + 1)
   * The +1 inside the log ensures IDF is always positive.
   * @param {string} term
   * @returns {number}
   */
  _idf(term) {
    const df = this._df.get(term) ?? 0;
    return Math.log((this.N - df + 0.5) / (df + 0.5) + 1);
  }

  /**
   * Scores a query string against a document at the given corpus index.
   * Returns 0 for out-of-range indices or empty queries.
   *
   * @param {string} query
   * @param {number} docIndex
   * @returns {number}  Raw BM25 score (not normalised — use ScoreNormalizer downstream)
   */
  score(query, docIndex) {
    if (docIndex < 0 || docIndex >= this.N) return 0;
    const queryTerms = tokenize(query);
    if (queryTerms.length === 0) return 0;

    const tfMap = this._tfMaps[docIndex];
    const docLen = this._docLengths[docIndex];
    const { k1, b, _avgdl } = this;

    let totalScore = 0;
    for (const term of queryTerms) {
      const tf  = tfMap.get(term) ?? 0;
      if (tf === 0) continue;
      const idf = this._idf(term);
      // BM25 TF component
      const tfComponent = (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (docLen / _avgdl)));
      totalScore += idf * tfComponent;
    }

    return totalScore;
  }

  /**
   * Scores a query against ALL documents and returns an array of raw scores
   * in corpus order.  Used by biEncoder.js to score all candidates at once.
   * @param {string} query
   * @returns {number[]}
   */
  scoreAll(query) {
    const queryTerms = tokenize(query);
    if (queryTerms.length === 0) return new Array(this.N).fill(0);
    return this._tfMaps.map((_, i) => this.score(query, i));
  }
}

module.exports = { BM25, tokenize, MEDICAL_STOPWORDS };
