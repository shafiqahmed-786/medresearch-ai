'use strict';

module.exports = {
  // Intent types consumed by all pipeline stages
  INTENT_TYPES: {
    TREATMENT_OPTIONS: 'TREATMENT_OPTIONS',
    PROGNOSIS:         'PROGNOSIS',
    MECHANISM:         'MECHANISM',
    SIDE_EFFECTS:      'SIDE_EFFECTS',
    COMPARISON:        'COMPARISON',
    TRIAL_SEARCH:      'TRIAL_SEARCH',
    DIAGNOSIS:         'DIAGNOSIS',
  },

  // Hybrid scorer weights (must sum to 1.0)
  SCORING_WEIGHTS: {
    crossEncoder:     0.40,
    picoAlignment:    0.25,
    evidenceQuality:  0.15,
    recency:          0.10,
    citationVelocity: 0.10,
  },

  // Evidence tier thresholds
  EVIDENCE_TIERS: {
    STRONG:   0.70,
    MODERATE: 0.40,
  },

  // Adaptive fetch depth bounds per source
  FETCH_DEPTH: {
    PUBMED:          { MIN: 50,  MAX: 200 },
    OPEN_ALEX:       { MIN: 30,  MAX: 100 },
    CLINICAL_TRIALS: { MIN: 15,  MAX: 50  },
  },

  // MMR diversity lambda (0 = pure diversity, 1 = pure relevance)
  MMR_LAMBDA: 0.6,

  // Final top-K documents passed to llmService
  TOP_K_FINAL: 8,

  // SSE event names
  SSE_EVENTS: {
    TOKEN:    'token',
    METADATA: 'metadata',
    ERROR:    'error',
    DONE:     'done',
  },

  // Pipeline stage names (used in timing logs)
  STAGES: {
    MEMORY_RESOLVE: 'memory_resolve',
    QUERY_PROCESS:  'query_process',
    RETRIEVE:       'retrieve',
    PREPROCESS:     'preprocess',
    RANK:           'rank',
    LLM_GENERATE:   'llm_generate',
    MEMORY_UPDATE:  'memory_update',
  },
};