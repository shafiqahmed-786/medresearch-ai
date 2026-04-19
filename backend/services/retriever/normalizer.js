'use strict';

/**
 * Canonical document schema every downstream stage consumes.
 * All fields have typed defaults so callers never receive undefined.
 *
 * @typedef {object} Document
 * @property {string}   id             — Source-prefixed unique ID (e.g. "pm:38123456")
 * @property {'pubmed'|'openAlex'|'clinicalTrials'} source
 * @property {'article'|'trial'}  docType
 * @property {string}   title
 * @property {string}   abstract       — Full abstract or eligibility criteria text
 * @property {string[]} authors        — "Lastname, FI" format
 * @property {number}   year           — Publication or trial start year (YYYY)
 * @property {string}   journal        — Journal name or sponsoring organisation
 * @property {string}   doi
 * @property {string}   url            — Canonical URL to full record
 * @property {string}   pmid           — Empty string for non-PubMed documents
 * @property {string}   pmcid          — Empty string if no PMC full text
 * @property {string}   openAlexId     — Empty string for non-OpenAlex documents
 * @property {number}   citationCount
 * @property {string}   studyType      — Publication type / study design
 * @property {string[]} meshTerms
 * @property {string[]} keywords
 * @property {string}   fullTextUrl    — PMC OA PDF or OpenAlex OA URL
 * @property {object}   sections       — Section-aware chunks (populated later by sectionChunker)
 * @property {string}   trialId        — NCT number, empty for non-trial documents
 * @property {string}   trialPhase     — "Phase 2" etc., empty for non-trial documents
 * @property {string}   trialStatus    — "RECRUITING" etc., empty for non-trial documents
 * @property {string[]} conditions     — Trial conditions or MeSH disease terms
 * @property {string}   eligibilityText — Raw eligibility criteria (trials only)
 * @property {string[]} trialLocations  — City, State, Country strings
 * @property {number}   _fetchedAt      — Unix timestamp ms
 */

/**
 * Returns the canonical empty document shape with safe defaults.
 * @returns {Document}
 */
const emptyDoc = () => ({
  id:               '',
  source:           'pubmed',
  docType:          'article',
  title:            '',
  abstract:         '',
  authors:          [],
  year:             0,
  journal:          '',
  doi:              '',
  url:              '',
  pmid:             '',
  pmcid:            '',
  openAlexId:       '',
  citationCount:    0,
  studyType:        'Unknown',
  meshTerms:        [],
  keywords:         [],
  fullTextUrl:      '',
  sections:         { intro: '', methods: '', results: '', discussion: '', conclusion: '' },
  trialId:          '',
  trialPhase:       '',
  trialStatus:      '',
  conditions:       [],
  eligibilityText:  '',
  trialLocations:   [],
  _fetchedAt:       Date.now(),
});

// ---------------------------------------------------------------------------
// Publication-type → study design mapping
// PubMed returns an array of publication types; we rank them by evidence tier.
// ---------------------------------------------------------------------------
const PUB_TYPE_PRIORITY = [
  ['Meta-Analysis',             'Meta-Analysis'],
  ['Systematic Review',         'Systematic Review'],
  ['Randomized Controlled Trial','Randomized Controlled Trial'],
  ['Multicenter Study',         'Multicenter Study'],
  ['Controlled Clinical Trial', 'Controlled Clinical Trial'],
  ['Clinical Trial, Phase IV',  'Clinical Trial Phase 4'],
  ['Clinical Trial, Phase III', 'Clinical Trial Phase 3'],
  ['Clinical Trial, Phase II',  'Clinical Trial Phase 2'],
  ['Clinical Trial, Phase I',   'Clinical Trial Phase 1'],
  ['Clinical Trial',            'Clinical Trial'],
  ['Observational Study',       'Cohort Study'],
  ['Comparative Study',         'Comparative Study'],
  ['Case Reports',              'Case Report'],
  ['Review',                    'Review'],
  ['Journal Article',           'Journal Article'],
];

/**
 * Derives the highest-tier study type from a PubMed publication-type array.
 * @param {string[]} pubTypes
 * @returns {string}
 */
const resolveStudyType = (pubTypes = []) => {
  const typeSet = new Set(pubTypes.map((t) => t.trim()));
  for (const [pubType, label] of PUB_TYPE_PRIORITY) {
    if (typeSet.has(pubType)) return label;
  }
  return 'Journal Article';
};

/**
 * Formats an author object from PubMed efetch JSON into "Lastname, FI" style.
 * @param {{ LastName?: string, ForeName?: string, Initials?: string }} author
 * @returns {string}
 */
const formatPubMedAuthor = (author) => {
  if (!author?.LastName) return '';
  const initials = author.Initials ?? (author.ForeName ? author.ForeName[0] : '');
  return initials ? `${author.LastName}, ${initials}` : author.LastName;
};

// ---------------------------------------------------------------------------
// PubMed normaliser
// Consumes the JSON response from NCBI efetch ?rettype=json.
// Each article is nested under result.uids → result[uid].
// ---------------------------------------------------------------------------

/**
 * Normalises a single PubMed article record.
 * @param {object} raw   — One entry from efetch result[uid]
 * @param {string} uid   — The PMID string
 * @returns {Document}
 */
const normalizePubMedRecord = (raw, uid) => {
  const doc = emptyDoc();
  doc.source  = 'pubmed';
  doc.docType = 'article';
  doc.pmid    = uid;
  doc.id      = `pm:${uid}`;
  doc.url     = `https://pubmed.ncbi.nlm.nih.gov/${uid}/`;

  doc.title    = raw.title    ?? '';
  doc.abstract = raw.abstract ?? '';
  doc.journal  = raw.fulljournalname ?? raw.source ?? '';

  // Year
  const pubdate = raw.pubdate ?? raw.epubdate ?? '';
  const yearMatch = pubdate.match(/\d{4}/);
  doc.year = yearMatch ? parseInt(yearMatch[0], 10) : 0;

  // Authors
  doc.authors = (raw.authors ?? [])
    .map(formatPubMedAuthor)
    .filter(Boolean);

  // DOI
  const doiId = (raw.articleids ?? []).find((a) => a.idtype === 'doi');
  doc.doi = doiId?.value ?? '';

  // PMCID
  const pmcId = (raw.articleids ?? []).find((a) => a.idtype === 'pmc');
  if (pmcId?.value) {
    doc.pmcid      = pmcId.value;
    doc.fullTextUrl = `https://pmc.ncbi.nlm.nih.gov/articles/${pmcId.value}/`;
  }

  // MeSH terms
  doc.meshTerms = (raw.meshheadings ?? []).map((m) => m.name ?? '').filter(Boolean);

  // Keywords (author-supplied)
  doc.keywords = (raw.keywords ?? []).map((k) => (typeof k === 'string' ? k : k.value ?? '')).filter(Boolean);

  // Study type from publication types
  doc.studyType = resolveStudyType(raw.pubtype ?? []);

  // Conditions from MeSH
  doc.conditions = doc.meshTerms.filter((t) => /disease|syndrome|disorder|cancer|tumor|carcinoma|infection/i.test(t));

  return doc;
};

/**
 * Normalises an array of PubMed efetch records.
 * @param {object} efetchResult  — Full NCBI efetch JSON response
 * @returns {Document[]}
 */
const normalizePubMed = (efetchResult) => {
  const result = efetchResult?.result ?? {};
  const uids   = result?.uids ?? [];
  return uids
    .map((uid) => {
      const raw = result[uid];
      if (!raw || raw.error) return null;
      try {
        return normalizePubMedRecord(raw, uid);
      } catch {
        return null; // Skip malformed records silently
      }
    })
    .filter(Boolean);
};

// ---------------------------------------------------------------------------
// OpenAlex normaliser
// Consumes the /works response from the OpenAlex REST API.
// ---------------------------------------------------------------------------

/**
 * Normalises a single OpenAlex Work object.
 * @param {object} raw
 * @returns {Document}
 */
const normalizeOpenAlexRecord = (raw) => {
  const doc       = emptyDoc();
  doc.source      = 'openAlex';
  doc.docType     = 'article';
  doc.openAlexId  = raw.id ?? '';
  doc.id          = `oa:${(raw.id ?? '').replace('https://openalex.org/', '')}`;
  doc.url         = raw.id ?? '';

  doc.title    = raw.title ?? '';
  doc.abstract = raw.abstract ?? raw.abstract_inverted_index
    ? reconstructAbstract(raw.abstract_inverted_index)
    : '';

  // Publication year
  doc.year = raw.publication_year ?? 0;

  // Journal / venue
  doc.journal = raw.primary_location?.source?.display_name ?? '';

  // DOI — OpenAlex stores as full URL
  doc.doi = (raw.doi ?? '').replace('https://doi.org/', '');

  // PMID cross-reference
  const pmid = raw.ids?.pmid;
  if (pmid) {
    doc.pmid = pmid.replace('https://pubmed.ncbi.nlm.nih.gov/', '').replace('/', '');
    doc.id   = `pm:${doc.pmid}`; // Normalise ID to PubMed to enable deduplication
  }

  // Open-access full-text
  const oaUrl = raw.open_access?.oa_url;
  if (oaUrl) doc.fullTextUrl = oaUrl;

  // Citation count
  doc.citationCount = raw.cited_by_count ?? 0;

  // Authors
  doc.authors = (raw.authorships ?? [])
    .map((a) => a.author?.display_name ?? '')
    .filter(Boolean);

  // Concepts → keywords + conditions
  const concepts = (raw.concepts ?? []).map((c) => c.display_name ?? '').filter(Boolean);
  doc.keywords   = concepts;
  doc.meshTerms  = concepts; // OpenAlex concepts are analogous to MeSH

  // Study type — OpenAlex does not classify study design; derive heuristically
  const typeVal = raw.type ?? '';
  if (typeVal === 'review') {
    doc.studyType = 'Review';
  } else {
    doc.studyType = 'Journal Article';
  }

  return doc;
};

/**
 * OpenAlex stores abstracts as inverted indexes: { word: [positions] }.
 * This reconstructs the original string in O(n) time.
 * @param {Record<string, number[]>} invertedIndex
 * @returns {string}
 */
const reconstructAbstract = (invertedIndex) => {
  if (!invertedIndex || typeof invertedIndex !== 'object') return '';
  const positions = [];
  for (const [word, locs] of Object.entries(invertedIndex)) {
    for (const pos of locs) {
      positions[pos] = word;
    }
  }
  return positions.filter(Boolean).join(' ');
};

/**
 * Normalises an OpenAlex /works results array.
 * @param {object[]} results
 * @returns {Document[]}
 */
const normalizeOpenAlex = (results) =>
  (results ?? [])
    .map((raw) => {
      try {
        return normalizeOpenAlexRecord(raw);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

// ---------------------------------------------------------------------------
// ClinicalTrials.gov normaliser
// Consumes the /studies response from ClinicalTrials.gov v2 REST API.
// ---------------------------------------------------------------------------

/**
 * Normalises a single ClinicalTrials.gov study object.
 * @param {object} raw  — One element from studies[]
 * @returns {Document}
 */
const normalizeClinicalTrialRecord = (raw) => {
  const doc     = emptyDoc();
  const proto   = raw.protocolSection ?? {};
  const id      = proto.identificationModule ?? {};
  const status  = proto.statusModule         ?? {};
  const desc    = proto.descriptionModule    ?? {};
  const cond    = proto.conditionsModule     ?? {};
  const design  = proto.designModule         ?? {};
  const elig    = proto.eligibilityModule    ?? {};
  const contacts= proto.contactsLocationsModule ?? {};
  const sponsor = proto.sponsorCollaboratorsModule ?? {};

  const nctId        = id.nctId ?? '';
  doc.source         = 'clinicalTrials';
  doc.docType        = 'trial';
  doc.trialId        = nctId;
  doc.id             = `ct:${nctId}`;
  doc.url            = `https://clinicaltrials.gov/study/${nctId}`;

  doc.title          = id.briefTitle ?? id.officialTitle ?? '';
  doc.abstract       = desc.briefSummary ?? '';
  doc.eligibilityText = elig.eligibilityCriteria ?? '';

  // Use eligibility text as the abstract for retrieval ranking purposes
  if (!doc.abstract && doc.eligibilityText) {
    doc.abstract = doc.eligibilityText.slice(0, 2000);
  }

  // Status
  doc.trialStatus    = status.overallStatus ?? '';

  // Phase — normalise to "Phase N" format
  const phases       = design.phases ?? [];
  doc.trialPhase     = phases.length > 0
    ? phases.map((p) => p.replace('PHASE', 'Phase ').trim()).join(' / ')
    : '';

  // Start year
  const startDate    = status.startDateStruct?.date ?? '';
  const yearMatch    = startDate.match(/\d{4}/);
  doc.year           = yearMatch ? parseInt(yearMatch[0], 10) : 0;

  // Conditions
  doc.conditions     = cond.conditions ?? [];
  doc.meshTerms      = cond.keywords   ?? [];

  // Journal field repurposed as sponsor
  doc.journal        = sponsor.leadSponsor?.name ?? '';

  // Authors repurposed as principal investigators
  doc.authors = (contacts.centralContacts ?? [])
    .map((c) => c.name ?? '')
    .filter(Boolean);

  // Locations — flatten to "City, State, Country"
  doc.trialLocations = (contacts.locations ?? [])
    .map((loc) => {
      const parts = [loc.city, loc.state, loc.country].filter(Boolean);
      return parts.join(', ');
    })
    .filter(Boolean)
    .slice(0, 20); // Cap at 20 to avoid bloating the document

  doc.studyType = 'Clinical Trial';

  return doc;
};

/**
 * Normalises a ClinicalTrials.gov /studies response.
 * @param {object[]} studies
 * @returns {Document[]}
 */
const normalizeClinicalTrials = (studies) =>
  (studies ?? [])
    .map((raw) => {
      try {
        return normalizeClinicalTrialRecord(raw);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

// ---------------------------------------------------------------------------
// Unified entry point
// ---------------------------------------------------------------------------

/**
 * Dispatches raw API responses to the correct normaliser.
 * @param {object[]|object} rawData   Raw data from the source API
 * @param {'pubmed'|'openAlex'|'clinicalTrials'} source
 * @returns {Document[]}
 */
const normalize = (rawData, source) => {
  switch (source) {
    case 'pubmed':
      return normalizePubMed(rawData);
    case 'openAlex':
      return normalizeOpenAlex(rawData);
    case 'clinicalTrials':
      return normalizeClinicalTrials(rawData);
    default:
      throw new Error(`Unknown source: ${source}`);
  }
};

module.exports = {
  normalize,
  normalizePubMed,
  normalizeOpenAlex,
  normalizeClinicalTrials,
  reconstructAbstract,
  emptyDoc,
};
