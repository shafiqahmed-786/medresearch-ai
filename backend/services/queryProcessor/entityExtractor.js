'use strict';

/**
 * entityExtractor.js
 *
 * Named Entity Recognition for medical queries.
 *
 * Primary path:  HTTP call to the QuickUMLS/scispaCy Python sidecar,
 *                which runs en_core_sci_lg and returns typed entity spans.
 *
 * Fallback path: Pure-JS regex + curated vocabulary for the most common
 *                medical entity classes.  Runs when the sidecar is down.
 *                Lower recall than the ML model, but keeps the pipeline alive.
 *
 * Returned EntitySet:
 * {
 *   diseases:     string[]   — canonical disease / condition names
 *   drugs:        string[]   — drug / compound names
 *   genes:        string[]   — gene / protein symbols (e.g. "EGFR", "BRCA1")
 *   anatomy:      string[]   — body sites, organs
 *   symptoms:     string[]   — symptom descriptions
 *   rawSpans:     Span[]     — all detected spans with type + confidence
 * }
 */

const axios                = require('axios');
const { withRetry }        = require('../../utils/apiRetry');
const { createChildLogger } = require('../../config/logger');
const { SIDECAR_URLS }     = require('../../config/index');

const logger = createChildLogger('entityExtractor');

const SIDECAR_URL = SIDECAR_URLS?.QUICKUMLS ?? 'http://localhost:5001';

// ---------------------------------------------------------------------------
// Curated vocabulary for regex fallback
// ---------------------------------------------------------------------------

/**
 * Partial vocabulary for the regex fallback path.
 *
 * Design: lists are intentionally incomplete — they cover the highest-frequency
 * entities in general medical queries.  The sidecar handles the long tail.
 * Each entry is the CANONICAL form; variants are handled by the regex builder.
 */

const DISEASE_VOCAB = [
  // Oncology
  'lung cancer', 'non-small cell lung cancer', 'nsclc', 'small cell lung cancer', 'sclc',
  'breast cancer', 'colorectal cancer', 'colon cancer', 'rectal cancer',
  'prostate cancer', 'pancreatic cancer', 'ovarian cancer', 'cervical cancer',
  'melanoma', 'glioblastoma', 'glioma', 'leukemia', 'lymphoma', 'myeloma',
  'multiple myeloma', 'acute myeloid leukemia', 'aml', 'chronic lymphocytic leukemia', 'cll',
  'hepatocellular carcinoma', 'hcc',
  // Cardiovascular
  'myocardial infarction', 'heart attack', 'heart failure', 'cardiac failure',
  'atrial fibrillation', 'afib', 'stroke', 'hypertension', 'high blood pressure',
  'coronary artery disease', 'cad', 'atherosclerosis',
  // Metabolic
  'type 2 diabetes', 'type 1 diabetes', 'diabetes mellitus', 'obesity',
  'metabolic syndrome', 'hyperlipidemia', 'hypercholesterolemia',
  // Respiratory
  'copd', 'chronic obstructive pulmonary disease', 'asthma', 'pneumonia',
  'pulmonary fibrosis', 'pulmonary hypertension', 'covid-19', 'covid', 'sars-cov-2',
  // Neurological
  'alzheimer', "alzheimer's disease", 'dementia', 'parkinson', "parkinson's disease",
  'multiple sclerosis', 'ms', 'epilepsy', 'migraine', 'depression', 'schizophrenia',
  // Autoimmune / inflammatory
  'rheumatoid arthritis', 'ra', 'lupus', 'sle', 'crohn', "crohn's disease",
  'ulcerative colitis', 'psoriasis', 'ankylosing spondylitis',
  // Infectious
  'hiv', 'aids', 'tuberculosis', 'hepatitis b', 'hepatitis c', 'malaria',
  // Renal / hepatic
  'chronic kidney disease', 'ckd', 'acute kidney injury', 'liver cirrhosis',
  // Paediatric
  'autism', 'adhd', 'attention deficit hyperactivity disorder',
];

const DRUG_VOCAB = [
  // Oncology — targeted
  'erlotinib', 'osimertinib', 'gefitinib', 'afatinib', 'alectinib', 'crizotinib',
  'imatinib', 'dasatinib', 'ibrutinib', 'venetoclax', 'palbociclib', 'ribociclib',
  'olaparib', 'niraparib', 'vemurafenib', 'dabrafenib', 'trametinib',
  'pembrolizumab', 'nivolumab', 'atezolizumab', 'durvalumab', 'ipilimumab',
  'trastuzumab', 'pertuzumab', 'bevacizumab', 'cetuximab',
  // Chemotherapy
  'cisplatin', 'carboplatin', 'oxaliplatin', 'docetaxel', 'paclitaxel',
  'gemcitabine', 'pemetrexed', 'doxorubicin', 'cyclophosphamide', 'fluorouracil',
  // Cardiovascular
  'aspirin', 'warfarin', 'apixaban', 'rivaroxaban', 'clopidogrel', 'ticagrelor',
  'metoprolol', 'carvedilol', 'atorvastatin', 'rosuvastatin', 'ramipril',
  'lisinopril', 'amlodipine', 'furosemide',
  // Metabolic
  'metformin', 'insulin', 'glp-1', 'semaglutide', 'liraglutide', 'empagliflozin',
  'dapagliflozin', 'sitagliptin',
  // Neurological
  'levodopa', 'memantine', 'donepezil', 'sertraline', 'fluoxetine', 'venlafaxine',
  'quetiapine', 'olanzapine', 'valproate', 'lamotrigine',
  // Anti-infective
  'amoxicillin', 'azithromycin', 'doxycycline', 'ciprofloxacin',
  'remdesivir', 'nirmatrelvir', 'tenofovir', 'dolutegravir',
];

const GENE_VOCAB = [
  'egfr', 'kras', 'braf', 'alk', 'ros1', 'met', 'ret', 'ntrk',
  'her2', 'erbb2', 'brca1', 'brca2', 'tp53', 'p53', 'pten',
  'vegf', 'vegfr', 'pd-1', 'pd-l1', 'ctla-4',
  'ras', 'mek', 'erk', 'pi3k', 'akt', 'mtor',
  'aml1', 'npm1', 'flt3', 'idh1', 'idh2',
  'jak1', 'jak2', 'stat3', 'nf1', 'nf2', 'apc',
];

const ANATOMY_VOCAB = [
  'lung', 'breast', 'colon', 'rectum', 'prostate', 'ovary', 'cervix',
  'brain', 'liver', 'kidney', 'pancreas', 'stomach', 'bladder', 'thyroid',
  'heart', 'aorta', 'coronary', 'lymph node', 'bone marrow', 'skin',
  'blood', 'plasma', 'urine', 'cerebrospinal fluid',
];

const SYMPTOM_VOCAB = [
  'pain', 'fatigue', 'dyspnoea', 'dyspnea', 'shortness of breath', 'nausea',
  'vomiting', 'diarrhea', 'constipation', 'fever', 'cough', 'haemoptysis',
  'haematemesis', 'weight loss', 'anorexia', 'oedema', 'edema', 'syncope',
  'palpitations', 'chest pain', 'headache', 'confusion', 'seizure',
];

// ---------------------------------------------------------------------------
// Regex builder
// ---------------------------------------------------------------------------

/**
 * Compiles a case-insensitive regex from a vocabulary list that:
 *   1. Matches whole words/phrases (word boundaries on letter edges)
 *   2. Sorts longest entries first to prevent shorter substrings from
 *      shadowing longer compound terms ("lung" before "lung cancer")
 *
 * @param {string[]} terms
 * @returns {RegExp}
 */
const buildVocabRegex = (terms) => {
  const escaped = [...terms]
    .sort((a, b) => b.length - a.length)   // longest match first
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`\\b(${escaped.join('|')})\\b`, 'gi');
};

const DISEASE_RE = buildVocabRegex(DISEASE_VOCAB);
const DRUG_RE    = buildVocabRegex(DRUG_VOCAB);
const GENE_RE    = buildVocabRegex(GENE_VOCAB);
const ANATOMY_RE = buildVocabRegex(ANATOMY_VOCAB);
const SYMPTOM_RE = buildVocabRegex(SYMPTOM_VOCAB);

// ---------------------------------------------------------------------------
// Fallback extractor (regex-based)
// ---------------------------------------------------------------------------

/**
 * Extracts medical entities using curated vocabulary regexes.
 * Returns the same shape as the sidecar, but with lower recall.
 *
 * @param {string} text
 * @returns {EntitySet}
 */
const extractWithRegex = (text) => {
  const matchAll = (re, str) => {
    const matches = [];
    let m;
    const clone = new RegExp(re.source, re.flags);
    while ((m = clone.exec(str)) !== null) {
      matches.push(m[1].toLowerCase());
    }
    return [...new Set(matches)]; // deduplicate
  };

  const diseases = matchAll(DISEASE_RE, text);
  const drugs    = matchAll(DRUG_RE,    text);
  const genes    = matchAll(GENE_RE,    text).map((g) => g.toUpperCase()); // gene symbols are uppercase
  const anatomy  = matchAll(ANATOMY_RE, text);
  const symptoms = matchAll(SYMPTOM_RE, text);

  const rawSpans = [
    ...diseases.map((e) => ({ text: e, type: 'DISEASE',  confidence: 0.70 })),
    ...drugs.map((e)    => ({ text: e, type: 'DRUG',     confidence: 0.70 })),
    ...genes.map((e)    => ({ text: e, type: 'GENE',     confidence: 0.75 })),
    ...anatomy.map((e)  => ({ text: e, type: 'ANATOMY',  confidence: 0.65 })),
    ...symptoms.map((e) => ({ text: e, type: 'SYMPTOM',  confidence: 0.60 })),
  ];

  return { diseases, drugs, genes, anatomy, symptoms, rawSpans };
};

// ---------------------------------------------------------------------------
// Sidecar extractor (ML-based primary path)
// ---------------------------------------------------------------------------

/**
 * Calls the QuickUMLS/scispaCy Python sidecar for ML-grade NER.
 *
 * Sidecar response schema:
 * {
 *   entities: [
 *     { text: string, type: 'DISEASE'|'DRUG'|'GENE'|'ANATOMY'|'SYMPTOM',
 *       start: number, end: number, cui: string, confidence: number }
 *   ]
 * }
 *
 * @param {string} text
 * @param {string} [requestId]
 * @returns {Promise<EntitySet>}
 */
const extractWithSidecar = async (text, requestId) => {
  const response = await withRetry(
    () => axios.post(`${SIDECAR_URL}/extract`, { text }, {
      timeout: 10_000,
      headers: { 'Content-Type': 'application/json' },
    }),
    { label: 'ner-sidecar', requestId, maxAttempts: 2, baseDelayMs: 300 }
  );

  const entities = response.data?.entities ?? [];

  const byType = (type) =>
    [...new Set(
      entities
        .filter((e) => e.type === type && e.confidence >= 0.60)
        .map((e) => e.text.toLowerCase())
    )];

  const diseases = byType('DISEASE');
  const drugs    = byType('DRUG');
  const genes    = byType('GENE').map((g) => g.toUpperCase());
  const anatomy  = byType('ANATOMY');
  const symptoms = byType('SYMPTOM');

  // Attach CUIs to the disease list for downstream UMLS normalisation
  const diseaseCUIs = entities
    .filter((e) => e.type === 'DISEASE' && e.cui)
    .reduce((map, e) => {
      map[e.text.toLowerCase()] = e.cui;
      return map;
    }, {});

  return { diseases, drugs, genes, anatomy, symptoms, rawSpans: entities, diseaseCUIs };
};

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Extracts medical entities from the query text.
 * Tries the ML sidecar first; falls back to regex if the sidecar is unavailable.
 *
 * @param {string} text       — Raw query string
 * @param {string} [requestId]
 * @returns {Promise<EntitySet>}
 */
const extract = async (text, requestId) => {
  if (!text || typeof text !== 'string' || text.trim().length < 3) {
    logger.warn({ requestId }, 'entityExtractor received empty or too-short input');
    return { diseases: [], drugs: [], genes: [], anatomy: [], symptoms: [], rawSpans: [] };
  }

  // Normalise whitespace — models dislike excessive newlines / tabs
  const normalised = text.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();

  try {
    const result = await extractWithSidecar(normalised, requestId);
    logger.debug({
      diseases: result.diseases.length,
      drugs:    result.drugs.length,
      genes:    result.genes.length,
      requestId,
    }, 'Entity extraction via sidecar');
    return result;
  } catch (err) {
    logger.warn({ message: err.message, requestId }, 'NER sidecar unavailable — using regex fallback');
    const result = extractWithRegex(normalised);
    logger.debug({
      diseases: result.diseases.length,
      drugs:    result.drugs.length,
      genes:    result.genes.length,
      requestId,
    }, 'Entity extraction via regex fallback');
    return result;
  }
};

module.exports = { extract, extractWithRegex, DISEASE_VOCAB, DRUG_VOCAB, GENE_VOCAB };
