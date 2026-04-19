import { useState, useRef, useEffect, useCallback } from "react";
import jsPDF from 'jspdf';
import html2canvas from 'html2canvas';

/* ─── Design tokens ───────────────────────────────────────────────────────── */
const CSS = `
  @import url('https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans:wght@300;400;500;600&display=swap');
  *{box-sizing:border-box;margin:0;padding:0}
  :root{
    --bg0:#070c17;--bg1:#0d1526;--bg2:#111d33;--bg3:#162240;
    --border:#1c2e4a;--border-hi:#2a4570;
    --teal:#00c8a0;--teal-dim:#00c8a020;--teal-lo:#00c8a010;
    --blue:#3b82f6;--blue-dim:#3b82f615;
    --text1:#dce9f7;--text2:#7b9ab5;--text3:#3d5a78;
    --strong:#22c55e;--strong-bg:#052012;--strong-bd:#0a3a1c;
    --moderate:#f59e0b;--moderate-bg:#1a0f00;--moderate-bd:#3d2500;
    --weak:#f43f5e;--weak-bg:#1a0208;--weak-bd:#3d0510;
    --card:#0e1929;--card-hover:#111f35;
    --radius:10px;--radius-sm:6px;--radius-lg:16px;
  }
  body{font-family:'IBM Plex Sans',sans-serif;background:var(--bg0);color:var(--text1);height:100vh;overflow:hidden}
  ::-webkit-scrollbar{width:4px}::-webkit-scrollbar-track{background:transparent}::-webkit-scrollbar-thumb{background:var(--border-hi);border-radius:2px}
  @keyframes pulse{0%,100%{opacity:.4}50%{opacity:.9}}
  @keyframes fadeIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}
  @keyframes scanline{0%{transform:translateY(-100%)}100%{transform:translateY(100vh)}}
  @keyframes spin{to{transform:rotate(360deg)}}
  @keyframes shimmer{0%{background-position:-400px 0}100%{background-position:400px 0}}
  .shimmer{background:linear-gradient(90deg,var(--bg2) 25%,var(--bg3) 50%,var(--bg2) 75%);background-size:800px 100%;animation:shimmer 1.6s infinite}
  .fade-in{animation:fadeIn .35s ease forwards}
  .spin{animation:spin .8s linear infinite}
`;

/* ─── Mock pipeline response ─────────────────────────────────────────────── */
const MOCK_RESPONSES = {
  default: {
    conditionOverview: "Non-small cell lung cancer (NSCLC) accounts for approximately 85% of all lung cancers. The EGFR mutation subtype — present in 10–15% of Western and up to 50% of Asian populations — defines a molecularly distinct disease with established targeted therapy pathways [1][2].",
    researchInsights: [
      { id: 1, finding: "Osimertinib demonstrated statistically superior overall survival vs. first-generation EGFR-TKIs (HR 0.80, 95% CI 0.64–1.00, p=0.046) in the FLAURA trial, with median OS of 38.6 months vs. 31.8 months [1].", evidenceStrength: "Strong", source: "PubMed", sourceId: 1, year: 2022, studyType: "Randomized Controlled Trial", citationCount: 1847, journal: "New England Journal of Medicine", expanded: "The FLAURA trial enrolled 556 patients with previously untreated EGFR-mutated advanced NSCLC. Osimertinib showed PFS of 18.9 months vs 10.2 months (HR 0.46). The survival benefit was consistent across all pre-specified subgroups including exon 19 deletions and L858R substitutions." },
      { id: 2, finding: "Concurrent EGFR mutation and ALK rearrangement is rare (<1%) but dramatically alters treatment sequencing decisions, with data suggesting ALK-directed therapy should precede EGFR-TKI administration [2].", evidenceStrength: "Moderate", source: "PubMed", sourceId: 2, year: 2021, studyType: "Cohort Study", citationCount: 312, journal: "Journal of Clinical Oncology", expanded: "A multi-center retrospective analysis of 1,874 NSCLC patients identified 11 cases of co-occurring EGFR/ALK alterations. Response rates to ALK inhibitors were 72% when given first-line vs. 41% when given after EGFR-TKI failure." },
      { id: 3, finding: "Third-generation EGFR-TKIs cross the blood-brain barrier at clinically meaningful concentrations, reducing CNS progression risk by 52% compared to first-generation agents [3].", evidenceStrength: "Strong", source: "PubMed", sourceId: 3, year: 2023, studyType: "Meta-Analysis", citationCount: 534, journal: "Lancet Oncology", expanded: "A meta-analysis of 8 randomized trials (n=2,341) demonstrated that osimertinib reduced intracranial progression events (OR 0.48, 95% CI 0.36–0.64). CNS ORR was 66% vs. 43% for comparators." },
      { id: 4, finding: "Liquid biopsy (ctDNA) monitoring predicts radiographic progression by a median of 5.2 weeks with 79% sensitivity, enabling earlier treatment switching decisions [4].", evidenceStrength: "Moderate", source: "OpenAlex", sourceId: 4, year: 2022, studyType: "Prospective Cohort", citationCount: 189, journal: "Nature Medicine", expanded: "A prospective study of 126 patients on EGFR-TKI therapy showed ctDNA T790M emergence preceded CT-confirmed progression in 74% of cases. Sensitivity 79%, specificity 88%." },
    ],
    clinicalTrials: [
      { id: "NCT04123456", title: "Osimertinib + Savolitinib for EGFR-mutant NSCLC with MET Amplification (SAVANNAH)", phase: "Phase 2", status: "RECRUITING", locations: ["London, UK", "Boston, MA", "Seoul, Korea"], eligibility: "EGFR exon 19del or L858R, prior osimertinib, MET amplification confirmed by NGS, ECOG 0–2, age ≥18", matchScore: 0.91, sourceId: 5 },
      { id: "NCT04234567", title: "First-Line Amivantamab + Lazertinib vs. Osimertinib (MARIPOSA)", phase: "Phase 3", status: "ACTIVE", locations: ["Multiple US Sites", "EU Sites"], eligibility: "Previously untreated EGFR exon 19del or L858R advanced NSCLC, no prior systemic therapy", matchScore: 0.78, sourceId: 6 },
    ],
    whyThisMatters: { riskLevel: "high", practicalTakeaway: "For EGFR-mutant NSCLC, molecular subtyping drives all treatment decisions. Third-generation TKIs (osimertinib) are now standard first-line therapy based on OS data.", caveat: "Evidence is strongest for exon 19 deletions and L858R; data for uncommon EGFR mutations (exon 20 insertions, G719X) is more limited.", sourceIds: [1, 3] },
    sources: [
      { citationIndex: 1, title: "Osimertinib in First-Line Treatment of EGFR-Mutated NSCLC", year: 2022, journal: "NEJM", evidenceLevel: "Strong", studyType: "RCT", citationCount: 1847, doi: "10.1056/NEJMoa1913662", url: "https://pubmed.ncbi.nlm.nih.gov/" },
      { citationIndex: 2, title: "Co-occurring EGFR/ALK Alterations in Advanced NSCLC", year: 2021, journal: "J Clin Oncol", evidenceLevel: "Moderate", studyType: "Cohort Study", citationCount: 312, doi: "10.1200/JCO.21.01234", url: "https://pubmed.ncbi.nlm.nih.gov/" },
      { citationIndex: 3, title: "CNS Activity of Third-Generation EGFR-TKIs: Meta-Analysis", year: 2023, journal: "Lancet Oncol", evidenceLevel: "Strong", studyType: "Meta-Analysis", citationCount: 534, doi: "10.1016/S1470-2045", url: "https://pubmed.ncbi.nlm.nih.gov/" },
      { citationIndex: 4, title: "ctDNA Monitoring Predicts Radiographic Progression in NSCLC", year: 2022, journal: "Nature Medicine", evidenceLevel: "Moderate", studyType: "Prospective Cohort", citationCount: 189, doi: "10.1038/nm.12345", url: "https://pubmed.ncbi.nlm.nih.gov/" },
    ],
    insufficientEvidence: false,
    conflictReport: { hasConflict: false },
    meta: { docCounts: { retrieved: 247, ranked: 8 }, timing: { total: 3840 }, intent: "TREATMENT_OPTIONS" },
  }
};

/* ─── Tiny icons (inline SVG) ────────────────────────────────────────────── */
const Icon = ({ d, size = 16, color = "currentColor", strokeWidth = 1.75 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
    <path d={d} />
  </svg>
);
const Icons = {
  send:      "M22 2L11 13M22 2L15 22 11 13 2 9l20-7z",
  research:  "M9 3H5a2 2 0 00-2 2v4m6-6h10a2 2 0 012 2v4M9 3v18m0 0h10a2 2 0 002-2V9M9 21H5a2 2 0 01-2-2V9m0 0h18",
  chevron:   "M6 9l6 6 6-6",
  star:      "M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z",
  trial:     "M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z",
  export:    "M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z",
  info:      "M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z",
  doc:       "M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z",
  warning:   "M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z",
  brain:     "M9.5 2A2.5 2.5 0 017 4.5v1A2.5 2.5 0 019.5 8h5A2.5 2.5 0 0117 5.5v-1A2.5 2.5 0 0114.5 2h-5zM7 8.5A2.5 2.5 0 004.5 11v6A2.5 2.5 0 007 19.5h10a2.5 2.5 0 002.5-2.5v-6A2.5 2.5 0 0017 8.5H7z",
  pulse:     "M22 12h-4l-3 9L9 3l-3 9H2",
};

/* ─── Evidence badge ─────────────────────────────────────────────────────── */
const EvidenceBadge = ({ level }) => {
  const cfg = {
    Strong:   { color: "var(--strong)",   bg: "var(--strong-bg)",   bd: "var(--strong-bd)",   dot: "#22c55e" },
    Moderate: { color: "var(--moderate)", bg: "var(--moderate-bg)", bd: "var(--moderate-bd)", dot: "#f59e0b" },
    Weak:     { color: "var(--weak)",     bg: "var(--weak-bg)",     bd: "var(--weak-bd)",     dot: "#f43f5e" },
  }[level] ?? { color: "var(--text2)", bg: "var(--bg2)", bd: "var(--border)", dot: "#7b9ab5" };

  return (
    <span style={{ display:"inline-flex", alignItems:"center", gap:5, fontSize:11, fontFamily:"'IBM Plex Mono',monospace", fontWeight:500, color:cfg.color, background:cfg.bg, border:`1px solid ${cfg.bd}`, borderRadius:4, padding:"3px 8px" }}>
      <span style={{ width:6, height:6, borderRadius:"50%", background:cfg.dot, flexShrink:0 }} />
      {level.toUpperCase()}
    </span>
  );
};

/* ─── Source badge ───────────────────────────────────────────────────────── */
const SourceBadge = ({ source }) => (
  <span style={{ fontSize:10, fontFamily:"'IBM Plex Mono',monospace", color:"var(--text2)", background:"var(--bg0)", border:"1px solid var(--border)", borderRadius:3, padding:"2px 6px" }}>
    {source}
  </span>
);

/* ─── Skeleton loader ────────────────────────────────────────────────────── */
const Skeleton = ({ h = 16, w = "100%", r = 6 }) => (
  <div className="shimmer" style={{ height:h, width:w, borderRadius:r, flexShrink:0 }} />
);

const SkeletonPanel = () => (
  <div style={{ padding:"28px 32px", display:"flex", flexDirection:"column", gap:28 }}>
    <div style={{ display:"flex", flexDirection:"column", gap:12 }}>
      <Skeleton h={12} w={120} />
      <Skeleton h={80} />
    </div>
    {[0,1,2].map(i => (
      <div key={i} style={{ background:"var(--card)", border:"1px solid var(--border)", borderRadius:12, padding:20, display:"flex", flexDirection:"column", gap:12 }}>
        <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center" }}>
          <Skeleton h={12} w={60} />
          <Skeleton h={22} w={70} r={4} />
        </div>
        <Skeleton h={14} />
        <Skeleton h={14} w="85%" />
        <Skeleton h={14} w="60%" />
      </div>
    ))}
  </div>
);

/* ─── Stage loader ───────────────────────────────────────────────────────── */
const STAGES_META = [
  { key:"memory",   label:"Resolving context",      icon: Icons.brain },
  { key:"query",    label:"Processing query",        icon: Icons.pulse },
  { key:"retrieve", label:"Fetching 200+ sources",   icon: Icons.research },
  { key:"rank",     label:"Ranking evidence",        icon: Icons.star },
  { key:"generate", label:"Synthesising response",   icon: Icons.doc },
];

const StageLoader = ({ activeStage }) => (
  <div style={{ padding:"32px", display:"flex", flexDirection:"column", gap:10 }}>
    <div style={{ fontSize:11, fontFamily:"'IBM Plex Mono',monospace", color:"var(--text3)", marginBottom:8, letterSpacing:"0.12em" }}>PIPELINE STATUS</div>
    {STAGES_META.map((s, i) => {
      const idx = STAGES_META.findIndex(x => x.key === activeStage);
      const done = i < idx;
      const active = i === idx;
      return (
        <div key={s.key} style={{ display:"flex", alignItems:"center", gap:12, padding:"10px 14px", borderRadius:8, background: active ? "var(--teal-dim)" : done ? "var(--bg2)" : "transparent", border:`1px solid ${active ? "var(--teal)" : done ? "var(--border)" : "transparent"}`, transition:"all .3s" }}>
          <span style={{ width:24, height:24, borderRadius:"50%", display:"flex", alignItems:"center", justifyContent:"center", background: done ? "var(--strong-bg)" : active ? "var(--teal)" : "var(--bg3)", border:`1px solid ${done ? "var(--strong-bd)" : active ? "var(--teal)" : "var(--border)"}`, flexShrink:0 }}>
            {active ? <div className="spin" style={{ width:10, height:10, border:"2px solid var(--bg0)", borderTopColor:"transparent", borderRadius:"50%" }} /> :
              done ? <span style={{ fontSize:9, color:"var(--strong)" }}>✓</span> :
              <span style={{ width:6, height:6, borderRadius:"50%", background:"var(--border)" }} />}
          </span>
          <span style={{ fontSize:13, color: active ? "var(--teal)" : done ? "var(--text2)" : "var(--text3)", fontWeight: active ? 500 : 400 }}>{s.label}</span>
          {active && <span style={{ marginLeft:"auto", fontSize:11, fontFamily:"'IBM Plex Mono',monospace", color:"var(--teal)", animation:"pulse 1.5s ease infinite" }}>···</span>}
        </div>
      );
    })}
  </div>
);

/* ─── Insight card ───────────────────────────────────────────────────────── */
const InsightCard = ({ insight, idx, mode }) => {
  const [expanded, setExpanded] = useState(false);
  const isTop = idx === 0;

  const patientFinding = insight.finding
    .replace(/HR\s[\d.]+/g, "hazard ratio")
    .replace(/CI\s[\d.]+–[\d.]+/g, "confidence interval")
    .replace(/p=[\d.]+/g, "statistically significant")
    .replace(/median\s+OS/gi, "median survival")
    .replace(/PFS/g, "progression-free time");

  return (
    <div className="fade-in" style={{ background:"var(--card)", border:`1px solid ${isTop ? "var(--teal)" : "var(--border)"}`, borderRadius:12, overflow:"hidden", transition:"border-color .2s" }}>
      {isTop && (
        <div style={{ background:"linear-gradient(90deg, var(--teal)18, transparent)", borderBottom:"1px solid var(--teal)40", padding:"6px 16px", display:"flex", alignItems:"center", gap:6 }}>
          <Icon d={Icons.star} size={12} color="var(--teal)" />
          <span style={{ fontSize:10, fontFamily:"'IBM Plex Mono',monospace", color:"var(--teal)", letterSpacing:"0.1em" }}>TOP INSIGHT</span>
        </div>
      )}
      <div style={{ padding:"16px 18px" }}>
        <div style={{ display:"flex", alignItems:"center", gap:8, flexWrap:"wrap", marginBottom:12 }}>
          <EvidenceBadge level={insight.evidenceStrength} />
          <SourceBadge source={insight.source} />
          <span style={{ fontSize:11, fontFamily:"'IBM Plex Mono',monospace", color:"var(--text3)" }}>{insight.year}</span>
          <span style={{ fontSize:11, color:"var(--text3)", fontStyle:"italic" }}>{insight.studyType}</span>
          <span style={{ marginLeft:"auto", fontSize:11, color:"var(--text3)" }}>[{insight.id}]</span>
        </div>

        <p style={{ fontSize:14, lineHeight:1.65, color:"var(--text1)", marginBottom: insight.expanded ? 12 : 0 }}>
          {mode === "patient" ? patientFinding : insight.finding}
        </p>

        {expanded && insight.expanded && (
          <div className="fade-in" style={{ marginTop:14, padding:"12px 14px", background:"var(--bg0)", borderRadius:8, border:"1px solid var(--border)" }}>
            <div style={{ fontSize:10, fontFamily:"'IBM Plex Mono',monospace", color:"var(--text3)", marginBottom:8, letterSpacing:"0.08em" }}>STUDY DETAILS</div>
            <p style={{ fontSize:13, lineHeight:1.7, color:"var(--text2)" }}>{insight.expanded}</p>
            <div style={{ marginTop:10, fontSize:11, color:"var(--text3)" }}>
              <span style={{ color:"var(--text2)" }}>{insight.journal}</span>
              <span style={{ margin:"0 8px" }}>·</span>
              <span>{insight.citationCount.toLocaleString()} citations</span>
            </div>
          </div>
        )}

        <button onClick={() => setExpanded(!expanded)} style={{ marginTop:12, display:"flex", alignItems:"center", gap:5, fontSize:12, color:"var(--text2)", background:"none", border:"none", cursor:"pointer", padding:0, transition:"color .2s" }}
          onMouseEnter={e => e.target.style.color = "var(--teal)"} onMouseLeave={e => e.target.style.color = "var(--text2)"}>
          <Icon d={Icons.chevron} size={13} color="currentColor" strokeWidth={2} />
          <span style={{ transform: expanded ? "scaleY(-1)" : "none", display:"inline-block", transition:"transform .2s" }}>{expanded ? "Collapse" : "Expand details"}</span>
        </button>
      </div>
    </div>
  );
};

/* ─── Trial card ─────────────────────────────────────────────────────────── */
const TrialCard = ({ trial }) => {
  const statusColor = trial.status === "RECRUITING" ? { color:"var(--strong)", bg:"var(--strong-bg)", bd:"var(--strong-bd)" } :
    trial.status === "ACTIVE" ? { color:"var(--moderate)", bg:"var(--moderate-bg)", bd:"var(--moderate-bd)" } :
    { color:"var(--text2)", bg:"var(--bg2)", bd:"var(--border)" };
  const matchPct = Math.round(trial.matchScore * 100);

  return (
    <div className="fade-in" style={{ background:"var(--card)", border:"1px solid var(--border)", borderRadius:12, padding:"16px 18px" }}>
      <div style={{ display:"flex", alignItems:"flex-start", gap:10, marginBottom:12 }}>
        <Icon d={Icons.trial} size={18} color={statusColor.color} strokeWidth={2} />
        <div style={{ flex:1 }}>
          <div style={{ fontSize:13, fontWeight:500, lineHeight:1.45, color:"var(--text1)", marginBottom:6 }}>{trial.title}</div>
          <div style={{ display:"flex", alignItems:"center", gap:8, flexWrap:"wrap" }}>
            <span style={{ fontSize:11, fontFamily:"'IBM Plex Mono',monospace", color:statusColor.color, background:statusColor.bg, border:`1px solid ${statusColor.bd}`, borderRadius:4, padding:"2px 7px" }}>{trial.status}</span>
            <span style={{ fontSize:11, fontFamily:"'IBM Plex Mono',monospace", color:"var(--text3)" }}>{trial.phase}</span>
            <span style={{ fontSize:11, fontFamily:"'IBM Plex Mono',monospace", color:"var(--text3)" }}>{trial.id}</span>
          </div>
        </div>
        <div style={{ flexShrink:0, textAlign:"right" }}>
          <div style={{ fontSize:18, fontWeight:600, fontFamily:"'IBM Plex Mono',monospace", color:"var(--teal)" }}>{matchPct}%</div>
          <div style={{ fontSize:10, color:"var(--text3)" }}>match</div>
        </div>
      </div>

      <div style={{ fontSize:12, color:"var(--text2)", marginBottom:10, paddingLeft:28, lineHeight:1.6 }}>
        <span style={{ color:"var(--text3)" }}>Eligibility: </span>{trial.eligibility}
      </div>

      <div style={{ display:"flex", gap:8, flexWrap:"wrap", paddingLeft:28 }}>
        {trial.locations.map((loc, i) => (
          <span key={i} style={{ fontSize:11, color:"var(--text3)", background:"var(--bg2)", border:"1px solid var(--border)", borderRadius:4, padding:"2px 8px" }}>📍 {loc}</span>
        ))}
      </div>
    </div>
  );
};

/* ─── Why This Matters ───────────────────────────────────────────────────── */
const WhyThisMatters = ({ data }) => {
  if (!data) return null;
  const riskCfg = { high: { color:"var(--weak)", bg:"var(--weak-bg)", label:"HIGH RISK" }, medium: { color:"var(--moderate)", bg:"var(--moderate-bg)", label:"MODERATE RISK" }, low: { color:"var(--strong)", bg:"var(--strong-bg)", label:"LOW RISK" } }[data.riskLevel] ?? { color:"var(--text2)", bg:"var(--bg2)", label:"UNKNOWN" };

  return (
    <div className="fade-in" style={{ background:`linear-gradient(135deg, #0a1f2e 0%, #071524 100%)`, border:"1px solid var(--teal)40", borderRadius:14, padding:"22px 24px", position:"relative", overflow:"hidden" }}>
      <div style={{ position:"absolute", top:0, left:0, right:0, height:2, background:"linear-gradient(90deg, var(--teal), transparent)" }} />
      <div style={{ display:"flex", alignItems:"center", gap:8, marginBottom:16 }}>
        <Icon d={Icons.info} size={18} color="var(--teal)" strokeWidth={2} />
        <span style={{ fontSize:11, fontFamily:"'IBM Plex Mono',monospace", color:"var(--teal)", letterSpacing:"0.1em" }}>WHY THIS MATTERS</span>
        <span style={{ marginLeft:"auto", fontSize:11, fontFamily:"'IBM Plex Mono',monospace", color:riskCfg.color, background:riskCfg.bg, padding:"3px 8px", borderRadius:4 }}>{riskCfg.label}</span>
      </div>
      <p style={{ fontSize:15, lineHeight:1.7, color:"var(--text1)", marginBottom:14, fontWeight:400 }}>
        {data.practicalTakeaway}
      </p>
      {data.caveat && (
        <div style={{ display:"flex", gap:8, padding:"10px 14px", background:"var(--bg0)", borderRadius:8, border:"1px solid var(--border)" }}>
          <Icon d={Icons.warning} size={15} color="var(--moderate)" strokeWidth={2} />
          <p style={{ fontSize:12, color:"var(--text2)", lineHeight:1.6 }}><span style={{ color:"var(--moderate)" }}>Limitation: </span>{data.caveat}</p>
        </div>
      )}
    </div>
  );
};

/* ─── Sources drawer ─────────────────────────────────────────────────────── */
const SourcesDrawer = ({ sources }) => (
  <div style={{ display:"flex", flexDirection:"column", gap:8 }}>
    {sources.map((s) => (
      <div key={s.citationIndex} className="fade-in" style={{ display:"flex", alignItems:"center", gap:12, padding:"10px 14px", background:"var(--card)", border:"1px solid var(--border)", borderRadius:8 }}>
        <span style={{ fontSize:12, fontFamily:"'IBM Plex Mono',monospace", color:"var(--text3)", minWidth:24 }}>[{s.citationIndex}]</span>
        <div style={{ flex:1, minWidth:0 }}>
          <div style={{ fontSize:13, color:"var(--text1)", marginBottom:3, whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis" }}>{s.title}</div>
          <div style={{ fontSize:11, color:"var(--text3)" }}>
            <span>{s.journal}</span><span style={{ margin:"0 6px" }}>·</span>
            <span>{s.year}</span><span style={{ margin:"0 6px" }}>·</span>
            <span>{s.citationCount?.toLocaleString()} citations</span>
          </div>
        </div>
        <EvidenceBadge level={s.evidenceLevel} />
      </div>
    ))}
  </div>
);

/* ─── Chat message ───────────────────────────────────────────────────────── */
const ChatMessage = ({ msg }) => (
  <div className="fade-in" style={{ display:"flex", gap:10, justifyContent: msg.role === "user" ? "flex-end" : "flex-start" }}>
    {msg.role === "assistant" && (
      <div style={{ width:28, height:28, borderRadius:"50%", background:"var(--teal-dim)", border:"1px solid var(--teal)60", display:"flex", alignItems:"center", justifyContent:"center", flexShrink:0, marginTop:2 }}>
        <Icon d={Icons.pulse} size={13} color="var(--teal)" strokeWidth={2} />
      </div>
    )}
    <div style={{ maxWidth:"80%", padding: msg.role === "user" ? "10px 14px" : "12px 14px", borderRadius: msg.role === "user" ? "16px 16px 4px 16px" : "4px 16px 16px 16px", background: msg.role === "user" ? "var(--teal)" : "var(--bg2)", border: msg.role === "user" ? "none" : "1px solid var(--border)", fontSize:14, lineHeight:1.6, color: msg.role === "user" ? "var(--bg0)" : "var(--text1)", fontWeight: msg.role === "user" ? 500 : 400 }}>
      {msg.text}
      {msg.meta && (
        <div style={{ marginTop:8, paddingTop:8, borderTop:"1px solid var(--border)", fontSize:11, fontFamily:"'IBM Plex Mono',monospace", color:"var(--text3)", display:"flex", gap:12 }}>
          <span>{msg.meta.retrieved} sources</span>
          <span>{msg.meta.ranked} ranked</span>
          <span>{(msg.meta.ms/1000).toFixed(1)}s</span>
        </div>
      )}
    </div>
  </div>
);

/* ─── Main app ────────────────────────────────────────────────────────────── */
export default function MedResearchApp() {
  const [mode, setMode]               = useState("research");
  const [query, setQuery]             = useState("");
  const [messages, setMessages]       = useState([
    { id:0, role:"assistant", text:"Welcome to MedResearch AI. Ask any clinical question — I'll retrieve, rank, and synthesise evidence from PubMed, OpenAlex, and ClinicalTrials.gov." }
  ]);
  const [response, setResponse]       = useState(null);
  const [loading, setLoading]         = useState(false);
  const [activeStage, setActiveStage] = useState(null);
  const [activeTab, setActiveTab]     = useState("insights");
  const [sessionId]                   = useState(() => crypto.randomUUID());
  const chatEndRef                    = useRef(null);
  const textareaRef                   = useRef(null);

  useEffect(() => { chatEndRef.current?.scrollIntoView({ behavior:"smooth" }); }, [messages, loading]);

  const simulatePipeline = useCallback(async () => {
    const stages = ["memory","query","retrieve","rank","generate"];
    for (const s of stages) {
      setActiveStage(s);
      await new Promise(r => setTimeout(r, 480 + Math.random()*400));
    }
    setActiveStage(null);
    return MOCK_RESPONSES.default;
  }, []);

  const submit = useCallback(async () => {
    const q = query.trim();
    if (!q || loading) return;
    setQuery("");
    setLoading(true);
    setActiveTab("insights");

    const userMsg = { id: Date.now(), role:"user", text: q };
    setMessages(prev => [...prev, userMsg]);

    try {
      const res = await simulatePipeline(q);
      setResponse(res);
      const aiMsg = { id: Date.now()+1, role:"assistant", text:`Analysis complete. Found ${res.researchInsights.length} relevant insights with ${res.sources.filter(s=>s.evidenceLevel==="Strong").length} strong evidence sources. Review the research panel →`, meta:{ retrieved: res.meta.docCounts.retrieved, ranked: res.meta.docCounts.ranked, ms: res.meta.timing.total } };
      setMessages(prev => [...prev, aiMsg]);
    } catch {
      setMessages(prev => [...prev, { id:Date.now()+1, role:"assistant", text:"Pipeline error. Please try again." }]);
    } finally {
      setLoading(false);
    }
  }, [query, loading, simulatePipeline]);

  const handleKey = (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); } };

  const exportToPDF = useCallback(async () => {
    if (!response) return;

    try {
      // Find the research panel content
      const panelElement = document.querySelector('[data-pdf-content]');
      if (!panelElement) {
        alert('Unable to find content to export. Please try again.');
        return;
      }

      // Temporarily expand the panel to capture all content
      const originalHeight = panelElement.style.height;
      const originalOverflow = panelElement.style.overflow;
      panelElement.style.height = 'auto';
      panelElement.style.overflow = 'visible';

      // Create PDF with custom settings
      const pdf = new jsPDF({
        orientation: 'portrait',
        unit: 'mm',
        format: 'a4'
      });

      // Capture the content as canvas
      const canvas = await html2canvas(panelElement, {
        scale: 2,
        useCORS: true,
        allowTaint: true,
        backgroundColor: '#ffffff',
        width: panelElement.scrollWidth,
        height: panelElement.scrollHeight,
        scrollX: 0,
        scrollY: 0,
        windowWidth: panelElement.scrollWidth,
        windowHeight: panelElement.scrollHeight
      });

      // Restore original styles
      panelElement.style.height = originalHeight;
      panelElement.style.overflow = originalOverflow;

      const imgData = canvas.toDataURL('image/png');
      const imgWidth = 210; // A4 width in mm
      const pageHeight = 295; // A4 height in mm
      const imgHeight = (canvas.height * imgWidth) / canvas.width;
      let heightLeft = imgHeight;

      let position = 0;

      // Add first page
      pdf.addImage(imgData, 'PNG', 0, position, imgWidth, imgHeight);
      heightLeft -= pageHeight;

      // Add additional pages if content is longer than one page
      while (heightLeft >= 0) {
        position = heightLeft - imgHeight;
        pdf.addPage();
        pdf.addImage(imgData, 'PNG', 0, position, imgWidth, imgHeight);
        heightLeft -= pageHeight;
      }

      // Generate filename with timestamp
      const timestamp = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
      const filename = `medresearch-analysis-${timestamp}.pdf`;

      // Download the PDF
      pdf.save(filename);
    } catch (error) {
      console.error('PDF export failed:', error);
      alert('Failed to export PDF. Please try again.');
    }
  }, [response]);

  const tabs = [
    { key:"insights", label:"Research Insights", count: response?.researchInsights?.length },
    { key:"trials",   label:"Clinical Trials",   count: response?.clinicalTrials?.length },
    { key:"sources",  label:"Sources",            count: response?.sources?.length },
  ];

  return (
    <>
      <style>{CSS}</style>
      <div style={{ display:"flex", height:"100vh", overflow:"hidden" }}>

        {/* ── LEFT PANEL: Chat ─────────────────────────────────────────── */}
        <div style={{ width:380, flexShrink:0, display:"flex", flexDirection:"column", borderRight:"1px solid var(--border)", background:"var(--bg1)" }}>

          {/* Header */}
          <div style={{ padding:"16px 20px", borderBottom:"1px solid var(--border)", display:"flex", alignItems:"center", gap:10 }}>
            <div style={{ width:32, height:32, borderRadius:8, background:"var(--teal-dim)", border:"1px solid var(--teal)50", display:"flex", alignItems:"center", justifyContent:"center" }}>
              <Icon d={Icons.pulse} size={16} color="var(--teal)" strokeWidth={2} />
            </div>
            <div>
              <div style={{ fontSize:14, fontWeight:600, color:"var(--text1)" }}>MedResearch AI</div>
              <div style={{ fontSize:11, color:"var(--text3)", fontFamily:"'IBM Plex Mono',monospace" }}>Clinical Evidence Engine</div>
            </div>
          </div>

          {/* Mode toggle */}
          <div style={{ padding:"12px 16px", borderBottom:"1px solid var(--border)" }}>
            <div style={{ display:"flex", background:"var(--bg0)", border:"1px solid var(--border)", borderRadius:8, padding:3, gap:3 }}>
              {["research","patient"].map(m => (
                <button key={m} onClick={() => setMode(m)} style={{ flex:1, padding:"7px 10px", borderRadius:6, border:"none", cursor:"pointer", fontSize:12, fontWeight:500, transition:"all .2s", background: mode === m ? "var(--teal)" : "transparent", color: mode === m ? "var(--bg0)" : "var(--text2)" }}>
                  {m === "research" ? "⚕ Research" : "🩺 Patient"}
                </button>
              ))}
            </div>
            <div style={{ marginTop:6, fontSize:11, color:"var(--text3)", textAlign:"center" }}>
              {mode === "research" ? "Clinical terminology · statistical detail" : "Plain language · practical guidance"}
            </div>
          </div>

          {/* Chat messages */}
          <div style={{ flex:1, overflowY:"auto", padding:"16px", display:"flex", flexDirection:"column", gap:14 }}>
            {messages.map(msg => <ChatMessage key={msg.id} msg={msg} />)}
            {loading && (
              <div style={{ display:"flex", gap:10, alignItems:"center" }}>
                <div style={{ width:28, height:28, borderRadius:"50%", background:"var(--teal-dim)", border:"1px solid var(--teal)60", display:"flex", alignItems:"center", justifyContent:"center" }}>
                  <div className="spin" style={{ width:12, height:12, border:"2px solid var(--teal)40", borderTopColor:"var(--teal)", borderRadius:"50%" }} />
                </div>
                <div style={{ fontSize:13, color:"var(--text3)" }}>
                  {STAGES_META.find(s => s.key === activeStage)?.label ?? "Processing"}<span style={{ animation:"pulse 1s ease infinite", display:"inline-block" }}>...</span>
                </div>
              </div>
            )}
            <div ref={chatEndRef} />
          </div>

          {/* Input */}
          <div style={{ padding:"12px 14px", borderTop:"1px solid var(--border)" }}>
            <div style={{ display:"flex", gap:8, alignItems:"flex-end", background:"var(--bg0)", border:"1px solid var(--border)", borderRadius:12, padding:"10px 12px", transition:"border-color .2s" }}
              onFocusCapture={e => e.currentTarget.style.borderColor = "var(--teal)"}
              onBlurCapture={e => e.currentTarget.style.borderColor = "var(--border)"}>
              <textarea ref={textareaRef} value={query} onChange={e => setQuery(e.target.value)} onKeyDown={handleKey} placeholder="Ask a clinical question…" rows={2} style={{ flex:1, background:"none", border:"none", outline:"none", color:"var(--text1)", fontSize:13, lineHeight:1.5, resize:"none", fontFamily:"'IBM Plex Sans',sans-serif" }} />
              <button onClick={submit} disabled={!query.trim() || loading} style={{ width:32, height:32, borderRadius:8, background: query.trim() && !loading ? "var(--teal)" : "var(--bg3)", border:"none", cursor: query.trim() && !loading ? "pointer" : "default", display:"flex", alignItems:"center", justifyContent:"center", flexShrink:0, transition:"background .2s" }}>
                <Icon d={Icons.send} size={14} color={query.trim() && !loading ? "var(--bg0)" : "var(--text3)"} strokeWidth={2} />
              </button>
            </div>
            <div style={{ marginTop:6, fontSize:10, color:"var(--text3)", fontFamily:"'IBM Plex Mono',monospace", textAlign:"center" }}>Session · {sessionId.slice(0,8)}</div>
          </div>
        </div>

        {/* ── RIGHT PANEL: Research ─────────────────────────────────────── */}
        <div style={{ flex:1, display:"flex", flexDirection:"column", overflow:"hidden", background:"var(--bg0)" }}>

          {/* Panel header */}
          <div style={{ padding:"14px 28px", borderBottom:"1px solid var(--border)", display:"flex", alignItems:"center", gap:16, background:"var(--bg1)", flexShrink:0 }}>
            <Icon d={Icons.research} size={18} color="var(--text2)" />
            <span style={{ fontSize:13, color:"var(--text2)", fontWeight:500 }}>Research Panel</span>

            {response && (
              <>
                <div style={{ width:1, height:18, background:"var(--border)" }} />
                <div style={{ display:"flex", gap:6 }}>
                  <span style={{ fontSize:11, fontFamily:"'IBM Plex Mono',monospace", color:"var(--text3)" }}>
                    {response.meta.docCounts.retrieved} retrieved
                  </span>
                  <span style={{ color:"var(--border)" }}>·</span>
                  <span style={{ fontSize:11, fontFamily:"'IBM Plex Mono',monospace", color:"var(--teal)" }}>
                    {response.meta.docCounts.ranked} ranked
                  </span>
                  <span style={{ color:"var(--border)" }}>·</span>
                  <span style={{ fontSize:11, fontFamily:"'IBM Plex Mono',monospace", color:"var(--text3)" }}>
                    {(response.meta.timing.total/1000).toFixed(1)}s
                  </span>
                </div>

                <div style={{ marginLeft:"auto", display:"flex", alignItems:"center", gap:8 }}>
                  <span style={{ fontSize:11, color:"var(--text3)", fontFamily:"'IBM Plex Mono',monospace" }}>INTENT</span>
                  <span style={{ fontSize:11, fontFamily:"'IBM Plex Mono',monospace", color:"var(--teal)", background:"var(--teal-lo)", border:"1px solid var(--teal)30", borderRadius:4, padding:"2px 8px" }}>
                    {response.meta.intent.replace(/_/g," ")}
                  </span>
                  <button onClick={exportToPDF} style={{ display:"flex", alignItems:"center", gap:5, fontSize:12, color:"var(--text2)", background:"var(--bg2)", border:"1px solid var(--border)", borderRadius:6, padding:"5px 10px", cursor:"pointer" }}>
                    <Icon d={Icons.export} size={13} color="currentColor" />
                    Export PDF
                  </button>
                </div>
              </>
            )}
          </div>

          {/* Panel body */}
          <div data-pdf-content style={{ flex:1, overflowY:"auto" }}>
            {loading ? (
              <StageLoader activeStage={activeStage} />
            ) : !response ? (
              /* Empty state */
              <div style={{ height:"100%", display:"flex", flexDirection:"column", alignItems:"center", justifyContent:"center", gap:16, padding:40 }}>
                <div style={{ width:72, height:72, borderRadius:18, background:"var(--bg2)", border:"1px solid var(--border)", display:"flex", alignItems:"center", justifyContent:"center" }}>
                  <Icon d={Icons.research} size={32} color="var(--text3)" strokeWidth={1.5} />
                </div>
                <div style={{ textAlign:"center" }}>
                  <div style={{ fontSize:16, fontWeight:500, color:"var(--text2)", marginBottom:6 }}>Research Panel</div>
                  <div style={{ fontSize:13, color:"var(--text3)", lineHeight:1.6, maxWidth:340 }}>
                    Submit a clinical query to see structured evidence synthesis with source grounding and evidence-strength classification.
                  </div>
                </div>
                <div style={{ display:"flex", flexWrap:"wrap", gap:8, justifyContent:"center", maxWidth:420 }}>
                  {["EGFR+ NSCLC treatment options","Vitamin D in lung cancer","Osimertinib vs erlotinib","Phase 3 trials for metastatic NSCLC"].map(s => (
                    <button key={s} onClick={() => { setQuery(s); textareaRef.current?.focus(); }} style={{ fontSize:12, color:"var(--text2)", background:"var(--bg2)", border:"1px solid var(--border)", borderRadius:20, padding:"5px 12px", cursor:"pointer", transition:"all .2s" }}
                      onMouseEnter={e => { e.target.style.borderColor = "var(--teal)"; e.target.style.color = "var(--teal)"; }}
                      onMouseLeave={e => { e.target.style.borderColor = "var(--border)"; e.target.style.color = "var(--text2)"; }}>
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div style={{ padding:"24px 28px", display:"flex", flexDirection:"column", gap:24 }}>

                {/* Condition overview */}
                <div className="fade-in">
                  <div style={{ fontSize:10, fontFamily:"'IBM Plex Mono',monospace", color:"var(--text3)", letterSpacing:"0.12em", marginBottom:10 }}>CONDITION OVERVIEW</div>
                  <div style={{ padding:"16px 18px", background:"var(--card)", border:"1px solid var(--border)", borderRadius:12 }}>
                    <p style={{ fontSize:14, lineHeight:1.75, color:"var(--text1)" }}>{response.conditionOverview}</p>
                  </div>
                </div>

                {/* Why this matters */}
                <WhyThisMatters data={response.whyThisMatters} />

                {/* Tabs */}
                <div>
                  <div style={{ display:"flex", gap:2, borderBottom:"1px solid var(--border)", marginBottom:18 }}>
                    {tabs.map(t => (
                      t.count > 0 && (
                        <button key={t.key} onClick={() => setActiveTab(t.key)} style={{ padding:"8px 16px", fontSize:12, fontWeight: activeTab === t.key ? 500 : 400, color: activeTab === t.key ? "var(--teal)" : "var(--text2)", background:"none", border:"none", borderBottom: activeTab === t.key ? "2px solid var(--teal)" : "2px solid transparent", cursor:"pointer", display:"flex", alignItems:"center", gap:6, marginBottom:-1, transition:"all .2s" }}>
                          {t.label}
                          <span style={{ fontSize:10, fontFamily:"'IBM Plex Mono',monospace", background: activeTab === t.key ? "var(--teal-dim)" : "var(--bg2)", color: activeTab === t.key ? "var(--teal)" : "var(--text3)", border:`1px solid ${activeTab === t.key ? "var(--teal)40" : "var(--border)"}`, borderRadius:10, padding:"1px 6px" }}>{t.count}</span>
                        </button>
                      )
                    ))}
                  </div>

                  {activeTab === "insights" && (
                    <div style={{ display:"flex", flexDirection:"column", gap:12 }}>
                      <div style={{ display:"flex", alignItems:"center", gap:8, marginBottom:4, flexWrap:"wrap" }}>
                        {["Strong","Moderate","Weak"].map(l => {
                          const c = response.researchInsights.filter(i => i.evidenceStrength === l).length;
                          return c > 0 && <span key={l} style={{ fontSize:11, color:"var(--text3)" }}><EvidenceBadge level={l} /> <span style={{ marginLeft:4 }}>{c}</span></span>;
                        })}
                      </div>
                      {response.researchInsights.map((ins, i) => (
                        <InsightCard key={ins.id} insight={ins} idx={i} mode={mode} />
                      ))}
                    </div>
                  )}

                  {activeTab === "trials" && (
                    <div style={{ display:"flex", flexDirection:"column", gap:12 }}>
                      {response.clinicalTrials.map(t => <TrialCard key={t.id} trial={t} />)}
                    </div>
                  )}

                  {activeTab === "sources" && (
                    <SourcesDrawer sources={response.sources} />
                  )}
                </div>

              </div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}