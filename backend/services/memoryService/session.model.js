'use strict';

const mongoose = require('mongoose');

// ---------------------------------------------------------------------------
// Sub-schemas
// ---------------------------------------------------------------------------

/**
 * A single tracked disease / condition node.
 * Diseases are the primary retrieval anchor — the context engine's most
 * important memory unit.  Every query enrichment decision flows from here.
 */
const DiseaseNodeSchema = new mongoose.Schema({
  name:        { type: String, required: true, trim: true },
  canonical:   { type: String, trim: true },       // UMLS preferred name
  cui:         { type: String, trim: true },        // UMLS CUI (e.g. "C0684249")
  subtype:     { type: String, trim: true },        // e.g. "adenocarcinoma", "Stage IIIB"
  biomarkers:  [{ type: String, trim: true }],      // e.g. ["EGFR exon 19 del", "PD-L1 50%"]
  firstSeenAt: { type: Date, default: Date.now },
  lastSeenAt:  { type: Date, default: Date.now },
  mentionCount:{ type: Number, default: 1 },
}, { _id: false });

/**
 * A tracked drug / treatment entity.
 * Stored separately from other entities because drugs are the second-most
 * important retrieval anchor after disease.
 */
const DrugNodeSchema = new mongoose.Schema({
  name:         { type: String, required: true, trim: true },
  canonical:    { type: String, trim: true },
  drugClass:    { type: String, trim: true },       // e.g. "EGFR-TKI", "immunotherapy"
  firstSeenAt:  { type: Date, default: Date.now },
  lastSeenAt:   { type: Date, default: Date.now },
  mentionCount: { type: Number, default: 1 },
}, { _id: false });

/**
 * A general entity (gene, supplement, symptom, anatomy).
 * Lower priority than disease/drug but tracked for disambiguation.
 */
const EntityNodeSchema = new mongoose.Schema({
  text:         { type: String, required: true, trim: true },
  type:         {
    type:   String,
    enum:   ['GENE', 'ANATOMY', 'SYMPTOM', 'SUPPLEMENT', 'BIOMARKER', 'OTHER'],
    default: 'OTHER',
  },
  firstSeenAt:  { type: Date, default: Date.now },
  lastSeenAt:   { type: Date, default: Date.now },
  mentionCount: { type: Number, default: 1 },
}, { _id: false });

/**
 * A single turn in the conversation history.
 * Stores the resolved (enriched) query that was actually sent to retrieval,
 * not just the raw user input — this is what makes follow-up resolution work.
 */
const HistoryTurnSchema = new mongoose.Schema({
  turnIndex:     { type: Number, required: true },
  rawQuery:      { type: String, required: true },
  resolvedQuery: { type: String, required: true },  // After context injection
  intent:        { type: String, required: true },
  entities: {
    diseases: [String],
    drugs:    [String],
    genes:    [String],
    other:    [String],
  },
  wasEnriched:   { type: Boolean, default: false },  // True if context was injected
  enrichmentLog: { type: String },                   // Human-readable explanation of enrichment
  timestamp:     { type: Date, default: Date.now },
}, { _id: false });

/**
 * Optional user-provided demographic profile.
 * Populated when the user mentions age, location, or other attributes.
 * NEVER inferred — only stored when explicitly stated.
 */
const ProfileSchema = new mongoose.Schema({
  age:              { type: Number, min: 0, max: 120 },
  sex:              { type: String, enum: ['male', 'female', 'other', null] },
  location: {
    city:     { type: String, trim: true },
    state:    { type: String, trim: true },
    country:  { type: String, trim: true },
  },
  role:             { type: String, enum: ['patient', 'caregiver', 'clinician', 'researcher', null] },
  maxTrialDistance: { type: Number, default: 100 },   // miles
}, { _id: false });

// ---------------------------------------------------------------------------
// Root session schema
// ---------------------------------------------------------------------------

const SessionSchema = new mongoose.Schema(
  {
    sessionId: {
      type:     String,
      required: true,
      unique:   true,
      index:    true,
      trim:     true,
    },

    // ------------------------------------------------------------------
    // Primary retrieval anchors (the engine's most-used memory)
    // ------------------------------------------------------------------

    /**
     * Ordered list of diseases encountered in this session.
     * Index 0 = oldest, last = most recently mentioned.
     * The context engine uses the last disease as the default enrichment anchor.
     */
    diseases: [DiseaseNodeSchema],

    /**
     * Ordered list of drugs/treatments encountered.
     */
    drugs: [DrugNodeSchema],

    /**
     * Other entities: genes, supplements, symptoms, anatomy.
     */
    entities: [EntityNodeSchema],

    // ------------------------------------------------------------------
    // Intent tracking
    // ------------------------------------------------------------------

    /**
     * Ordered list of intents from each turn.
     * Used to detect topical pivots (e.g. user switches from TREATMENT_OPTIONS
     * to SIDE_EFFECTS after seeing a recommendation).
     */
    intents: [{ type: String, trim: true }],

    /**
     * The most recently active intent — drives prompt framing for follow-ups.
     */
    activeIntent: { type: String, trim: true },

    // ------------------------------------------------------------------
    // Conversation history
    // ------------------------------------------------------------------

    /**
     * Full turn-by-turn history.  Capped at 20 turns via pre-save hook —
     * older turns are summarised rather than stored verbatim.
     */
    history: [HistoryTurnSchema],

    /**
     * Rolling natural-language summary of the session (≤150 words).
     * Generated by the summariser every 3 turns.  Injected into the LLM
     * prompt as prior context, keeping the model aware of the session
     * without needing to read all history turns.
     */
    summary: { type: String, trim: true, default: '' },

    /**
     * Total number of turns ever processed in this session.
     * Persists across the capped history array — used for turn-index
     * continuity even after old turns are pruned.
     */
    totalTurns: { type: Number, default: 0 },

    // ------------------------------------------------------------------
    // User profile
    // ------------------------------------------------------------------
    profile: { type: ProfileSchema, default: () => ({}) },

    // ------------------------------------------------------------------
    // Mode preference
    // ------------------------------------------------------------------
    mode: {
      type:    String,
      enum:    ['research', 'patient'],
      default: 'research',
    },

    // ------------------------------------------------------------------
    // TTL — sessions expire after 24 h of inactivity
    // MongoDB TTL index on this field handles automatic cleanup.
    // ------------------------------------------------------------------
    expiresAt: {
      type:    Date,
      default: () => new Date(Date.now() + 24 * 60 * 60 * 1000),
      index:   { expireAfterSeconds: 0 },
    },
  },
  {
    timestamps: true,   // adds createdAt, updatedAt automatically
    versionKey: false,
  }
);

// ---------------------------------------------------------------------------
// Indexes
// ---------------------------------------------------------------------------

SessionSchema.index({ updatedAt: 1 });

// ---------------------------------------------------------------------------
// Pre-save hook: cap history and refresh TTL
// ---------------------------------------------------------------------------

SessionSchema.pre('save', function (next) {
  // Keep only the most recent 20 turns
  const MAX_HISTORY = 20;
  if (this.history.length > MAX_HISTORY) {
    this.history = this.history.slice(-MAX_HISTORY);
  }

  // Refresh TTL on every write
  this.expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

  next();
});

// ---------------------------------------------------------------------------
// Virtuals
// ---------------------------------------------------------------------------

/**
 * Most recently mentioned disease (the default enrichment anchor).
 */
SessionSchema.virtual('primaryDisease').get(function () {
  return this.diseases.length > 0 ? this.diseases[this.diseases.length - 1] : null;
});

/**
 * Most recently mentioned drug.
 */
SessionSchema.virtual('primaryDrug').get(function () {
  return this.drugs.length > 0 ? this.drugs[this.drugs.length - 1] : null;
});

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

const Session = mongoose.models.Session ?? mongoose.model('Session', SessionSchema);
module.exports = { Session, SessionSchema };