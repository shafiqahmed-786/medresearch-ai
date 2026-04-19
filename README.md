# MedResearch AI

> A clinical evidence synthesis platform built on Retrieval-Augmented Generation — designed from the ground up to be verifiably accurate, not just plausibly accurate.

[![Node.js](https://img.shields.io/badge/Node.js-18+-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black)](https://reactjs.org)
[![MongoDB](https://img.shields.io/badge/MongoDB-7-47A248?logo=mongodb&logoColor=white)](https://mongodb.com)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

---
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**[🚀 Live Application](https://medresearch-ai-nu.vercel.app/)** · **[🎥 Demo Video](https://www.loom.com/share/b798167b3fb24759848d493057c4609b)**

---

## Overview

Most medical AI systems generate plausible-sounding answers. MedResearch AI generates *verifiable* ones.

The system retrieves live evidence from PubMed, OpenAlex, and ClinicalTrials.gov, ranks it through a five-signal hybrid ranker, classifies each source by evidence strength, detects contradictions across sources, and synthesises a structured response where every factual claim carries an explicit citation index — verified programmatically before it reaches the user.

The core design question: **how do you make an LLM medically trustworthy without fine-tuning?** The answer implemented here is structural constraints at every stage of the pipeline, not prompting alone.

---

## Architecture

The system processes every query through a deterministic 7-stage pipeline. Each stage has a defined input schema, output schema, and failure fallback — the pipeline degrades gracefully at any point rather than crashing.

```
User Query
    │
    ▼
┌─────────────────────────────────────────────────────────┐
│  Stage 1 · Memory Resolution                            │
│  Anaphora resolution · Disease/drug injection           │
│  "can I take vitamin D?" → "vitamin D + lung cancer"    │
└────────────────────────────┬────────────────────────────┘
                             │
                             ▼
┌─────────────────────────────────────────────────────────┐
│  Stage 2 · Query Intelligence                           │
│  NER (diseases, drugs, genes) · Intent classification   │
│  PICO extraction · 5× semantic query expansion          │
└────────────────────────────┬────────────────────────────┘
                             │
                             ▼
┌─────────────────────────────────────────────────────────┐
│  Stage 3 · Multi-Source Retrieval                       │
│  PubMed (esearch + PMC full-text)                       │
│  OpenAlex (cursor pagination + citation enrichment)     │
│  ClinicalTrials.gov v2 (eligibility NLP + geo filter)   │
│  Promise.allSettled · Adaptive depth · 50–300 results   │
└────────────────────────────┬────────────────────────────┘
                             │
                             ▼
┌─────────────────────────────────────────────────────────┐
│  Stage 4 · Preprocessing                                │
│  DOI + trigram-Jaccard deduplication                    │
│  Section-aware chunking (Results > Conclusion > Abstract│
│  UMLS concept linking                                   │
└────────────────────────────┬────────────────────────────┘
                             │
                             ▼
┌─────────────────────────────────────────────────────────┐
│  Stage 5 · Hybrid Ranking                               │
│  [1] Bi-encoder · cosine similarity + BM25 → top-150   │
│  [2] Cross-encoder · joint attention reranking          │
│  [3] Hybrid scorer · 5-signal weighted composite        │
│      ├─ Cross-encoder score     (0.40)                  │
│      ├─ PICO alignment          (0.25)                  │
│      ├─ Evidence quality        (0.15)                  │
│      ├─ Recency (3yr half-life) (0.10)                  │
│      └─ Citation velocity       (0.10)                  │
│  [4] MMR · λ=0.6 diversity selection → top-8           │
└────────────────────────────┬────────────────────────────┘
                             │
                             ▼
┌─────────────────────────────────────────────────────────┐
│  Stage 6 · Evidence Analysis                            │
│  Study-type classification (17 types → 5-tier pyramid) │
│  PICO alignment scoring per document                    │
│  Contradiction detection via NLI stance classification  │
└────────────────────────────┬────────────────────────────┘
                             │
                             ▼
┌─────────────────────────────────────────────────────────┐
│  Stage 7 · LLM Synthesis                                │
│  Context builder · section-aware chunk scoring          │
│  Synthesis agent (BioMistral-7B, temp=0.3)             │
│  Citation verifier · strips uncited claims              │
│  Statistical claim checker · LLM fact-check at temp=0  │
│  Mode adapter · Research or Patient output              │
└────────────────────────────┬────────────────────────────┘
                             │
                             ▼
               Structured Response + SSE Stream
               ┌──────────────────────────────┐
               │ Condition Overview            │
               │ Research Insights + [N] cites │
               │ Evidence badges (Strong/Mod/Weak)│
               │ Clinical Trials + match score │
               │ Why This Matters              │
               │ Conflict flags (if detected)  │
               └──────────────────────────────┘
                             │
                             ▼
          Memory update (non-blocking, async)
          Persists context graph to MongoDB
```

---

## Anti-Hallucination Design

This is the core engineering contribution of the system. Three structural layers enforce grounding — not prompting alone.

### Layer 1 — Context isolation
The LLM prompt contains only retrieved document chunks. There is no pathway for the model to draw on parametric knowledge. If a fact does not appear in the retrieved context, the model is instructed to return `INSUFFICIENT_EVIDENCE`.

### Layer 2 — Programmatic citation verification
Every output finding must include a `sourceIds` array referencing numbered context documents. A deterministic post-generation check computes the intersection of claimed source IDs against the actual source list. Any finding referencing a non-existent source ID is stripped without an LLM call — mechanical, not heuristic.

### Layer 3 — Statistical claim validation
Claims containing specific values (percentages, hazard ratios, p-values) trigger a second LLM call at temperature=0 that asks a binary question: "Does this specific value appear in the cited source text?" Claims that fail this check are stripped before the response is returned.

### Contradiction surfacing
When retrieved papers hold opposing positions on the same claim, the system surfaces the conflict explicitly — it does not silently average contradicting studies into one confident paragraph. A conflict banner appears in the UI and the synthesis prompt is structurally forced to acknowledge the disagreement.

---

## Key Features

**Retrieval**
- Parallel fetching from three indexed sources (up to 300 raw results)
- Adaptive fetch depth — simple queries get 50 results, complex comparative queries get 300
- Exponential backoff with Retry-After header handling per source
- Citation velocity scoring (cites per year, not raw citation count) to avoid bias toward old papers

**Ranking**
- Two-stage cascade: bi-encoder for recall (fast, O(n)), cross-encoder for precision (accurate, O(k))
- Maximal Marginal Relevance selection prevents redundant results from the same research group
- PICO alignment scoring: each document is scored against the query's Population, Intervention, and Outcome independently

**Memory**
- Session context stored as a typed entity graph (diseases, drugs, biomarkers — not a flat chat log)
- Anaphora resolution: "it," "this drug," "the condition" resolved to specific session entities
- Disease injection: follow-up queries that omit the condition have it added automatically
- Rolling 150-word session summary injected into every synthesis prompt

**Output**
- Structured JSON response with evidence-strength labels per finding
- SSE token streaming with graceful client-disconnect abort
- Two output modes: Research (clinical terminology, statistics) and Patient (plain language, analogies)
- PDF export for clinical appointments

---

## Tech Stack

### Backend
| Layer | Technology | Purpose |
|---|---|---|
| Runtime | Node.js 18+ | Non-blocking I/O for concurrent API calls |
| Framework | Express 4 | HTTP server, middleware chain |
| Database | MongoDB 7 + Mongoose | Session graph storage |
| Cache | Redis 7 + ioredis | Embedding cache, rate limit counters |
| LLM | BioMistral-7B via Ollama | Medical domain synthesis |
| Validation | Joi | Request schema validation |
| Logging | Winston | Structured JSON logging |

### Python Sidecars (ML inference)
| Sidecar | Model | Port |
|---|---|---|
| Embedding service | `all-MiniLM-L6-v2` | 5003 |
| Cross-encoder | `ms-marco-MiniLM-L-6-v2` | 5002 |
| NER | QuickUMLS / scispaCy | 5001 |

### Frontend
| Technology | Purpose |
|---|---|
| React 18 + Vite | Component framework |
| IBM Plex Sans / Mono | Typography (precision + readability) |
| Axios | API client + SSE streaming |

### External APIs (all free)
| Source | Data | Rate Limit |
|---|---|---|
| NCBI E-utilities | PubMed abstracts + PMC full text | 10 req/s with API key |
| OpenAlex | 250M+ scholarly works + citation counts | Polite pool: unlimited |
| ClinicalTrials.gov v2 | Recruiting trials + eligibility | No documented limit |

---

## Project Structure

```
medresearch-ai/
├── backend/
│   ├── pipeline/
│   │   └── orchestrator.js         # 7-stage runner + LRU cache
│   ├── services/
│   │   ├── queryProcessor/         # NER, intent, PICO, expansion
│   │   ├── retriever/              # PubMed, OpenAlex, ClinicalTrials clients
│   │   ├── ranker/                 # bi-encoder, cross-encoder, hybrid, MMR
│   │   ├── evidenceAnalyzer/       # study classification, contradiction detection
│   │   ├── llmService/             # agents: synthesis, verifier, adapter
│   │   └── memoryService/          # context graph, resolver, updater
│   ├── utils/                      # vectorMath, bm25, scoreNormalizer, apiRetry
│   └── sidecars/                   # Python ML servers
└── frontend/
    └── src/
        ├── components/
        │   ├── layout/             # SplitLayout, ChatSidebar, ResearchPanel
        │   ├── research/           # InsightCard, TrialCard, WhyThisMatters
        │   └── ui/                 # EvidenceBadge, ModeToggle, StageLoader
        └── services/
            └── api.js              # axios client + SSE handler
```

---

## Quick Start

### Prerequisites
- Node.js 18+, Python 3.10+
- MongoDB 7 and Redis 7 (Docker recommended)
- [Ollama](https://ollama.ai) with `mistral` or `biomistral` pulled

### 1. Clone and install
```bash
git clone https://github.com/your-username/medresearch-ai.git
cd medresearch-ai

# Backend
cd backend && npm install

# Frontend
cd ../frontend && npm install

# Python sidecars
cd ../backend/sidecars
python -m venv venv && source venv/bin/activate
pip install flask sentence-transformers torch
```

### 2. Databases (Docker)
```bash
docker run -d --name mongo  -p 27017:27017 mongo:7
docker run -d --name redis  -p 6379:6379  redis:7-alpine
```

### 3. Environment
```bash
# backend/.env
PORT=4000
MONGO_URI=mongodb://localhost:27017/medresearch
REDIS_URL=redis://localhost:6379
OLLAMA_URL=http://localhost:11434
LLM_MODEL=mistral
OPENALEX_EMAIL=you@example.com   # required for polite pool
NCBI_API_KEY=                    # optional — 10 req/s vs 3 req/s

# frontend/.env
VITE_API_BASE_URL=http://localhost:4000/api
```

### 4. Start services (in order)
```bash
# Terminal 1 — LLM
ollama serve

# Terminal 2 — ML sidecars
cd backend/sidecars && source venv/bin/activate
python embedding_server.py &
python cross_encoder_server.py &

# Terminal 3 — Backend
cd backend && node server.js

# Terminal 4 — Frontend
cd frontend && npm run dev
```

Open [http://localhost:5173](http://localhost:5173).

### Verify
```bash
curl http://localhost:4000/api/health
curl -X POST http://localhost:4000/api/query \
  -H "Content-Type: application/json" \
  -d '{"query":"EGFR lung cancer treatment options","mode":"research"}'
```

---

## How It Works — Example Query

**User (Turn 1):** `"EGFR-positive NSCLC treatment options"`

1. No prior context — session created, query proceeds unchanged
2. NER extracts `EGFR` (gene), `NSCLC` (disease); intent: `TREATMENT_OPTIONS`; PICO: `population=EGFR+ NSCLC, intervention=targeted therapy, outcome=treatment efficacy`
3. Retriever fetches 247 results across three sources in parallel
4. Deduplication removes 31 cross-source duplicates; section chunking extracts Results sections from PMC full texts
5. Cross-encoder scores 150 candidates; hybrid scorer applies 5 signals; MMR selects 8 diverse documents
6. Osimertinib FLAURA trial: Strong evidence (RCT, 2022, NEJM, 1,847 citations)
7. Synthesis produces structured JSON; verifier confirms all 4 findings cite valid sources

**User (Turn 2):** `"what about side effects?"`

1. Memory resolver detects no disease entity; injects "NSCLC" from session graph
2. Enriched query: `"side effects of EGFR-targeted therapy in NSCLC patients"`
3. Intent switches to `SIDE_EFFECTS`; new retrieval cycle begins

---

## Deployment

| Component | Platform | Notes |
|---|---|---|
| Backend | Render (Web Service) | Node 18, set env vars in dashboard |
| Frontend | Vercel | Auto-deploys from `frontend/` directory |
| Database | MongoDB Atlas (M0 free tier) | Connection string → `MONGO_URI` |
| Cache | Upstash Redis | Serverless Redis → `REDIS_URL` |
| LLM | Render (separate service) | Ollama Docker image; GPU instance recommended |
| ML Sidecars | Render (separate services) | Python Docker images, internal network URLs |

The Python sidecars are optional at deployment — the system falls back to BM25-only ranking (no cross-encoder) and regex NER (no scispaCy) if they are unavailable. Core retrieval and LLM synthesis continue to function.

---

## Performance Characteristics

| Stage | Typical latency | Notes |
|---|---|---|
| Memory resolve | <5ms | In-memory session lookup |
| Query processing | 50–200ms | NER sidecar call + expansion |
| Retrieval | 1.5–4s | Network-bound; parallel across 3 sources |
| Ranking | 200–600ms | Cross-encoder dominant; 150 pairs concurrent |
| LLM synthesis | 3–8s | Streaming starts within 500ms |
| **End-to-end** | **~6–12s** | First token visible at ~5s via SSE |

---

## Known Limitations

- **No evaluation benchmark.** Ranking quality is architected for precision but not measured against a labeled relevance dataset. NDCG@8 measurement against a clinician-annotated query set is the highest-priority next step.
- **UMLS full-text linking requires a free UMLS license.** The NER sidecar uses a stub in the public repository; regex fallback covers ~70% of common entity types.
- **BioMistral-7B vs. GPT-4 quality gap.** The 7B model underperforms larger models on complex multi-arm comparative synthesis. The citation verification compensates for this partially.
- **Single-instance Ollama throughput.** One model inference at a time. Horizontal scaling requires an Ollama pool behind a load balancer.

---

## Future Improvements

- [ ] Clinical guideline ingestion (NCCN, ASCO, AHA PDFs) via document pipeline
- [ ] Clinician-annotated evaluation set with NDCG@8 measurement
- [ ] FHIR integration for EHR patient context import
- [ ] Differential diagnosis mode with structured DDx output
- [ ] Redis Streams for async pipeline with guaranteed memory update delivery
- [ ] Fine-tuning on a labeled medical QA dataset once sufficient data is collected

---

## License

MIT — see [LICENSE](LICENSE) for details.

---

*Built with the goal of making evidence-based medicine more accessible — not by simplifying the evidence, but by making it structurally trustworthy.*
