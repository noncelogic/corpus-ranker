// The skills-flywheel policies (CRANK-382) and their deterministic intake
// scorers. The two Policy objects here must match the rows seeded in
// db/migrations/0004_skills_and_gtm_corpora.sql exactly (the schema test checks
// it); the importer validates each produced score against the stored version
// with the kernel's checkScore.
//
// Scoring is deterministic: each dimension value is a pure function of the
// record's evidence, and its `reason` quotes that evidence, so a downstream
// catalog can show why an item ranked where it did. Nothing here fetches or
// executes anything: the record carries the evidence the intake already
// collected (and the GitHub enrichment the bundle build recorded).
import type { DimensionScore, EvidenceRef, Policy, Scorer } from "../kernel/index.ts";

export const SKILLS_CORPUS_ID = "cr_corpus_skills";
export const GTM_CORPUS_ID = "cr_corpus_gtm";
export const SKILLS_POLICY_ID = "cr_pol_skills";
export const GTM_POLICY_ID = "cr_pol_gtm";
export const SKILLS_SCORER: Scorer = { identity: "program:skills-intake-v1" };
export const GTM_SCORER: Scorer = { identity: "program:gtm-intake-v1" };

export interface PolicyOptions {
  createdBy: string;
  createdAt: string;
}

export function skillsFitV1(opts: PolicyOptions): Policy {
  return {
    id: SKILLS_POLICY_ID,
    name: "skills-fit",
    corpus_id: SKILLS_CORPUS_ID,
    version: 1,
    dimensions: [
      {
        name: "Gap fit",
        scale: { kind: "integer", min: 0, max: 5 },
        definition: {
          "0": "No fit: not a skill NonceLogic can use, or a false positive.",
          "1": "Weak fit: a skill in a live-work domain but no clear need and unvetted (tracker-seen only).",
          "2": "Plausible fit: a genuine skill in a live-work domain (GTM/SEO, design-UX, agent-ops) or a variant of one already on hand.",
          "3": "Good fit: addresses live work and overlaps an on-hand capability only partially.",
          "4": "Strong fit: a promote-to-verification candidate or an owner/Juno-endorsed skill tied to live work.",
          "5": "Direct fit: fills a named open gap in the on-hand catalogue (security-audit, eval-design discipline).",
        },
        weight: 3,
        judge_instructions:
          "Score Gap fit against NonceLogic's on-hand catalogue and its named gaps (no security-audit, no eval-design discipline) and live work (GTM/SEO, design-UX, agent-ops), reusing any existing curation verdict for the candidate. Tracker-seen-only repos are not vetted candidates.",
      },
      {
        name: "Artefact quality & traction",
        scale: { kind: "integer", min: 0, max: 5 },
        definition: {
          "0": "No artefact or no evidence: a claim, a dead link, or no retrievable skill.",
          "1": "Thin: an artefact exists but little independent signal.",
          "2": "Some traction: modest stars/installs/engagement, or an authoritative article.",
          "3": "Good traction: solid independent signal (stars, installs, upvotes, engagement).",
          "4": "Strong traction: high independent signal from a credible source.",
          "5": "Exceptional traction: very high independent signal with a real, licensed artefact.",
        },
        weight: 2,
        judge_instructions:
          "Score from the evidenced artefact and external traction the intake collects (skills.sh installs, GitHub stars/forks, Reddit upvotes, X engagement). Engagement is known noisy and log-scaled; prefer durable signals (stars, installs) over one viral post.",
      },
      {
        name: "Freshness & maintenance",
        scale: { kind: "integer", min: 0, max: 5 },
        definition: {
          "0": "Dead or unknown: archived, disabled, missing, or no activity signal.",
          "1": "Stale: last activity over a year ago.",
          "2": "Ageing: last activity within a year.",
          "3": "Maintained: last activity within ~90 days.",
          "4": "Active: last activity within ~30 days.",
          "5": "Very active: last activity within ~7 days.",
        },
        weight: 1,
        judge_instructions:
          "Score from the repo's pushed/updated time (observation time recorded) or the post/article date. An archived, disabled or missing repo is 0.",
      },
      {
        name: "Provenance",
        scale: { kind: "integer", min: 0, max: 5 },
        definition: {
          "0": "Unknown: anonymous or unretrievable origin.",
          "1": "Name only: a repo name seen with no record, or a dead link.",
          "2": "Seen: surfaced by a tracker with an owner but no licence.",
          "3": "Sourced: a tracker repo with a clear owner and licence, or a Reddit candidate with an artefact.",
          "4": "Named candidate: an X-bookmark candidate with a known author and clear artefact.",
          "5": "Trusted: owner-sent or a named candidate from a trusted source with a clear licence.",
        },
        weight: 1,
        judge_instructions:
          "Score from which intake surfaced it and when, its author/owner, and licence clarity. A named curation candidate outranks a tracker-seen-only repo; tracker-seen is not a vetted candidate.",
      },
      {
        name: "Safety-validity flag",
        scale: { kind: "integer", min: -4, max: 0 },
        definition: {
          "0": "Clean: a genuine, retrievable skill with no flag.",
          "-1": "Minor flag: a fork or copy of another listing.",
          "-2": "Flag: a duplicate/mirror of a canonical skill, or a repo that cannot be verified (missing/dead).",
          "-3": "Strong flag: not a skill (product launch, release notes, benchmark, news) — classifier false positive.",
          "-4": "Severe flag: unsafe-looking or clearly out of scope.",
        },
        weight: 1,
        judge_instructions:
          "A penalty for dead, duplicate/mirror, non-skill (product/news/release-notes/benchmark) or unsafe-looking material. Reuse the curation false-positive verdicts. Never a reason to silently omit; the record is kept with the flag.",
      },
    ],
    judge_config: {
      allowed_scorers: [
        { kind: "program", identity: "program:skills-intake-v1" },
        { kind: "human", identity: "joe" },
      ],
      source_blind: false,
    },
    composite_rule: {
      method: "weighted_sum",
      tie_breaks: ["Gap fit", "Artefact quality & traction", "Freshness & maintenance", "Provenance"],
    },
    created_by: opts.createdBy,
    created_at: opts.createdAt,
    supersedes_version: null,
  };
}

export function gtmRelevanceV1(opts: PolicyOptions): Policy {
  return {
    id: GTM_POLICY_ID,
    name: "gtm-relevance",
    corpus_id: GTM_CORPUS_ID,
    version: 1,
    dimensions: [
      {
        name: "GTM relevance",
        scale: { kind: "integer", min: 0, max: 5 },
        definition: {
          "0": "Off-topic: a reference/data image with no transferable explanatory structure.",
          "1": "Weak: a consumer topic whose structure barely transfers to our product explainers.",
          "2": "Some: a checklist or list structure weakly usable for our content.",
          "3": "Relevant: a process/sequence structure transferable to explaining our products.",
          "4": "Strong: a decision-process, triage or formula structure directly transferable to our product explainers (Corpus Ranker, Loop Closer, Walwarden).",
          "5": "Direct: an explainer technique about our domain usable as-is for social GTM content.",
        },
        weight: 3,
        judge_instructions:
          "Score relevance to NonceLogic social GTM: does the explainer technique transfer to explaining our products to a named audience? Topic matters less than transferable structure; r/coolguides finds are rarely about AI, so value the technique.",
      },
      {
        name: "Explanatory technique",
        scale: { kind: "integer", min: 0, max: 5 },
        definition: {
          "0": "None: a flat data/reference image, no explanatory structure.",
          "1": "Minimal: a simple labelled reference.",
          "2": "List: an unordered set of items.",
          "3": "Checklist: an ordered set to work through.",
          "4": "Process: a numbered sequence, formula or triage flow (ByteByteGo-style diagrammable).",
          "5": "Decision model: a decision tree or multi-question reasoning process.",
        },
        weight: 2,
        judge_instructions:
          "Score the strength and reusability of the explainer craft it demonstrates (the ByteByteGo-style diagram standard Joe set): a decision model or process flow outranks a flat reference.",
      },
      {
        name: "Audience signal",
        scale: { kind: "integer", min: 0, max: 5 },
        definition: {
          "0": "No signal.",
          "1": "Low: under ~100 upvotes.",
          "2": "Modest: ~100+ upvotes.",
          "3": "Good: ~500+ upvotes.",
          "4": "High: ~1000+ upvotes.",
          "5": "Very high: ~2000+ upvotes.",
        },
        weight: 1,
        judge_instructions:
          "A SECONDARY signal only (weight 1 against relevance weight 3): observed resonance (upvotes). Ranking is by GTM relevance and technique, not popularity.",
      },
      {
        name: "Freshness",
        scale: { kind: "integer", min: 0, max: 5 },
        definition: {
          "0": "Unknown: no observation date.",
          "1": "Old: over a year.",
          "2": "Ageing: within a year.",
          "3": "Recent: within ~90 days.",
          "4": "Fresh: within ~30 days.",
          "5": "Current: within ~7 days.",
        },
        weight: 1,
        judge_instructions: "Score from the latest tracker observation date of the explainer.",
      },
    ],
    judge_config: {
      allowed_scorers: [
        { kind: "program", identity: "program:gtm-intake-v1" },
        { kind: "human", identity: "joe" },
      ],
      source_blind: false,
    },
    composite_rule: {
      method: "weighted_sum",
      tie_breaks: ["GTM relevance", "Explanatory technique", "Audience signal"],
    },
    created_by: opts.createdBy,
    created_at: opts.createdAt,
    supersedes_version: null,
  };
}

// ---- Normalised bundle records ------------------------------------------

export interface SkillRecord {
  record_kind: "x_candidate" | "tracker_repo" | "named_seen";
  identity_key: string;
  title: string;
  intake_source: string;
  status: "candidate" | "seen";
  domain?: string | null;
  skill_type?: string | null;
  url?: string | null;
  x?: {
    likes?: number;
    reposts?: number;
    replies?: number;
    author?: string;
    post_created_at?: string;
    x_url?: string;
  } | null;
  github?: {
    found: boolean;
    stars?: number | null;
    forks?: number | null;
    license?: string | null;
    archived?: boolean | null;
    disabled?: boolean | null;
    is_fork?: boolean | null;
    pushed_at?: string | null;
    created_at?: string | null;
    topics?: string[];
    description?: string | null;
  } | null;
  curation?: {
    verdict?: "promote" | "variant" | "park" | "false_positive" | null;
    fills_gap?: "security-audit" | "eval-design" | null;
    endorsement?: "joe_gtm" | "joe_direct" | "juno_strong" | "maxxmalist" | null;
    non_skill?: boolean;
    note?: string | null;
  } | null;
  duplicate_of?: string | null;
  observed_at: string;
}

export interface ExplainerRecord {
  identity_key: string;
  title: string;
  source: string;
  technique: string;
  observations: { date: string; upvotes: number | string }[];
  excluded?: boolean;
  observed_at: string;
}

const DAY = 86_400_000;
const ev = (evidence: EvidenceRef[]) => structuredClone(evidence);
const clampInt = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(n)));

/** Parse "1.5K" / "2,000+" / 575 to a number; NaN-safe (returns 0). */
export function parseCount(v: number | string | null | undefined): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v !== "string") return 0;
  const m = /([0-9][0-9,.]*)\s*([kKmM]?)/.exec(v.replace(/,/g, ""));
  if (!m) return 0;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return 0;
  const mult = m[2]?.toLowerCase() === "k" ? 1_000 : m[2]?.toLowerCase() === "m" ? 1_000_000 : 1;
  return n * mult;
}

/** Days from `iso` to `now`; Infinity when absent/unparseable. */
function ageDays(iso: string | null | undefined, now: number): number {
  if (!iso) return Infinity;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? Infinity : (now - t) / DAY;
}

function freshnessFromAge(days: number): number {
  if (!Number.isFinite(days)) return 0;
  if (days <= 7) return 5;
  if (days <= 30) return 4;
  if (days <= 90) return 3;
  if (days <= 365) return 2;
  return 1;
}

/**
 * The skills-fit v1 dimension scores for one skill record, each citing
 * `evidence` (the record's Original). `now` is the scoring instant.
 */
export function scoreSkill(rec: SkillRecord, evidence: EvidenceRef[], now: number): DimensionScore[] {
  const gh = rec.github ?? null;
  const cur = rec.curation ?? null;
  const dead = rec.record_kind === "tracker_repo" && gh !== null && gh.found === false;
  const archived = !!gh?.archived || !!gh?.disabled;

  // --- Gap fit ---
  let gap: number;
  let gapWhy: string;
  if (cur?.non_skill || cur?.verdict === "false_positive") {
    gap = 0;
    gapWhy = `Curation verdict ${cur?.verdict ?? "non-skill"}: not a usable skill.`;
  } else if (cur?.fills_gap) {
    gap = 5;
    gapWhy = `Fills a named open gap (${cur.fills_gap}) in the on-hand catalogue.`;
  } else if (cur?.verdict === "promote" || cur?.endorsement === "juno_strong") {
    gap = 4;
    gapWhy = cur?.endorsement === "juno_strong" ? "Juno flagged it the strongest find; promote-class." : "Curation pass-1 promote-to-verification candidate.";
  } else if (cur?.endorsement === "joe_gtm" || cur?.endorsement === "joe_direct") {
    gap = 4;
    gapWhy = `Owner-endorsed (${cur.endorsement}) and tied to live work.`;
  } else if (cur?.verdict === "variant") {
    gap = 3;
    gapWhy = "Variant of an on-hand capability (partial overlap).";
  } else if (cur?.verdict === "park") {
    gap = 2;
    gapWhy = "Parked in pass 1: real but no live consumer yet.";
  } else if (["agent-ops", "design-ux", "seo-aeo", "gtm-marketing"].includes(rec.domain ?? "")) {
    gap = 2;
    gapWhy = `Genuine skill in a live-work domain (${rec.domain}); unvetted.`;
  } else if (rec.record_kind === "tracker_repo" && !dead) {
    gap = 1;
    gapWhy = "Tracker-seen repo in the skills space; not a vetted candidate.";
  } else {
    gap = rec.record_kind === "named_seen" ? 1 : 0;
    gapWhy = rec.record_kind === "named_seen" ? "Repo name seen only; unassessed." : "No evidence of fit.";
  }

  // --- Artefact quality & traction ---
  let traction: number;
  let tractionWhy: string;
  if (dead) {
    traction = 0;
    tractionWhy = "No retrievable artefact (repo missing/dead on GitHub).";
  } else if (gh?.found) {
    const stars = gh.stars ?? 0;
    const base = stars >= 200_000 ? 5 : stars >= 50_000 ? 4 : stars >= 5_000 ? 3 : stars >= 500 ? 2 : stars >= 1 ? 1 : 0;
    traction = clampInt(gh.license ? base : Math.max(0, base - 0), 0, 5);
    tractionWhy = `GitHub ${stars} stars, ${gh.forks ?? 0} forks${gh.license ? `, ${gh.license}` : ", no licence"} (observed ${rec.observed_at.slice(0, 10)}).`;
  } else if (rec.x) {
    const likes = rec.x.likes ?? 0;
    // X engagement is known noisy; cap at 4.
    traction = likes >= 4_000 ? 4 : likes >= 1_000 ? 3 : likes >= 250 ? 2 : likes >= 1 ? 1 : 0;
    const host = rec.url ? safeHost(rec.url) : null;
    if (host && /claude\.(com|dev)|anthropic\.com/.test(host)) traction = Math.max(traction, 4);
    tractionWhy = `X engagement ${likes} likes/${rec.x.reposts ?? 0} reposts (noisy, capped)${host ? `; artefact host ${host}` : ""}.`;
  } else if (rec.record_kind === "named_seen") {
    traction = 1;
    tractionWhy = "Name seen only; no traction evidence retained.";
  } else {
    traction = 0;
    tractionWhy = "No traction evidence.";
  }

  // --- Freshness & maintenance ---
  let fresh: number;
  let freshWhy: string;
  if (dead || archived) {
    fresh = 0;
    freshWhy = archived ? "Repo archived/disabled." : "Repo missing/dead on GitHub.";
  } else if (gh?.found) {
    const d = ageDays(gh.pushed_at, now);
    fresh = freshnessFromAge(d);
    freshWhy = `Last pushed ${gh.pushed_at?.slice(0, 10) ?? "unknown"} (${Number.isFinite(d) ? Math.round(d) + "d ago" : "unknown"}).`;
  } else if (rec.x?.post_created_at) {
    const d = ageDays(rec.x.post_created_at, now);
    fresh = freshnessFromAge(d);
    freshWhy = `Source post ${rec.x.post_created_at.slice(0, 10)} (${Number.isFinite(d) ? Math.round(d) + "d ago" : "unknown"}).`;
  } else {
    fresh = 0;
    freshWhy = "No activity/date signal.";
  }

  // --- Provenance ---
  let prov: number;
  let provWhy: string;
  if (cur?.endorsement === "joe_direct") {
    prov = 5;
    provWhy = "Owner sent it directly.";
  } else if (dead) {
    prov = 1;
    provWhy = "Dead link; origin unverifiable.";
  } else if (rec.record_kind === "x_candidate") {
    prov = 4;
    provWhy = `Named X-bookmark candidate (author ${rec.x?.author ?? "unknown"}, ${rec.x?.x_url ?? "x"}).`;
  } else if (rec.record_kind === "tracker_repo") {
    prov = gh?.license ? 3 : 2;
    provWhy = `Tracker-seen repo ${rec.url}${gh?.license ? ` (${gh.license})` : " (no licence)"}; not a vetted candidate.`;
  } else {
    prov = 1;
    provWhy = "Repo name seen with no record.";
  }
  if (rec.intake_source === "reddit" && rec.record_kind === "x_candidate") {
    prov = Math.min(prov, 3);
    provWhy += " Reddit-sourced.";
  }

  // --- Safety-validity flag ---
  let flag = 0;
  let flagWhy = "Clean: a genuine skill record.";
  if (cur?.non_skill || cur?.verdict === "false_positive") {
    flag = -3;
    flagWhy = "Classifier false positive: not a skill (product/news/benchmark/release-notes).";
  } else if (dead) {
    flag = -2;
    flagWhy = "Cannot verify: repo missing/dead on GitHub.";
  } else if (rec.duplicate_of) {
    flag = -2;
    flagWhy = `Duplicate/mirror of ${rec.duplicate_of} (copied-listing problem).`;
  } else if (gh?.is_fork) {
    flag = -1;
    flagWhy = "A fork/copy of another repo.";
  }

  return [
    { dimension: "Gap fit", value: gap, reason: gapWhy, evidence: ev(evidence) },
    { dimension: "Artefact quality & traction", value: traction, reason: tractionWhy, evidence: ev(evidence) },
    { dimension: "Freshness & maintenance", value: fresh, reason: freshWhy, evidence: ev(evidence) },
    { dimension: "Provenance", value: prov, reason: provWhy, evidence: ev(evidence) },
    { dimension: "Safety-validity flag", value: flag, reason: flagWhy, evidence: ev(evidence) },
  ];
}

function safeHost(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

const PROCESS_TECHNIQUE = /process|sequence|triage|step|formula|break-even|flow/i;
const DECISION_TECHNIQUE = /decision|question|reasoning/i;
const CHECKLIST_TECHNIQUE = /checklist/i;

/** The gtm-relevance v1 dimension scores for one explainer record. */
export function scoreExplainer(rec: ExplainerRecord, evidence: EvidenceRef[], now: number): DimensionScore[] {
  const tech = rec.technique ?? "";
  const excluded = !!rec.excluded;

  // --- Explanatory technique ---
  let technique: number;
  let techniqueWhy: string;
  if (excluded) {
    technique = 1;
    techniqueWhy = `Excluded as a reference image, not an explainer model: "${tech}".`;
  } else if (DECISION_TECHNIQUE.test(tech)) {
    technique = 5;
    techniqueWhy = `Decision model / multi-question reasoning process: "${tech}".`;
  } else if (PROCESS_TECHNIQUE.test(tech)) {
    technique = 4;
    techniqueWhy = `Process/sequence/triage/formula flow (ByteByteGo-style diagrammable): "${tech}".`;
  } else if (CHECKLIST_TECHNIQUE.test(tech)) {
    technique = 3;
    techniqueWhy = `Checklist structure: "${tech}".`;
  } else {
    technique = 2;
    techniqueWhy = `List/reference structure: "${tech}".`;
  }

  // --- GTM relevance (transferability of the structure, not the topic) ---
  let relevance: number;
  let relevanceWhy: string;
  if (excluded) {
    relevance = 1;
    relevanceWhy = "Reference image; structure barely transfers to product explainers.";
  } else if (DECISION_TECHNIQUE.test(tech)) {
    relevance = 4;
    relevanceWhy = "Decision-process structure transfers directly to product explainers (Corpus Ranker / Loop Closer).";
  } else if (PROCESS_TECHNIQUE.test(tech)) {
    relevance = 4;
    relevanceWhy = "Process/triage/formula structure transfers to explaining our products; topic is consumer but technique is reusable.";
  } else if (CHECKLIST_TECHNIQUE.test(tech)) {
    relevance = 2;
    relevanceWhy = "Checklist structure weakly usable for our content.";
  } else {
    relevance = 2;
    relevanceWhy = "List structure, limited transferable craft.";
  }

  // --- Audience signal (secondary) ---
  const peak = Math.max(0, ...rec.observations.map((o) => parseCount(o.upvotes)));
  const audience = peak >= 2000 ? 5 : peak >= 1000 ? 4 : peak >= 500 ? 3 : peak >= 100 ? 2 : peak >= 1 ? 1 : 0;
  const audienceWhy = `Peak ${peak} upvotes on ${rec.source} (secondary signal).`;

  // --- Freshness ---
  const latest = rec.observations.map((o) => o.date).sort().at(-1) ?? null;
  const d = ageDays(latest, now);
  const freshness = freshnessFromAge(d);
  const freshnessWhy = `Latest observation ${latest ?? "unknown"} (${Number.isFinite(d) ? Math.round(d) + "d ago" : "unknown"}).`;

  return [
    { dimension: "GTM relevance", value: relevance, reason: relevanceWhy, evidence: ev(evidence) },
    { dimension: "Explanatory technique", value: technique, reason: techniqueWhy, evidence: ev(evidence) },
    { dimension: "Audience signal", value: audience, reason: audienceWhy, evidence: ev(evidence) },
    { dimension: "Freshness", value: freshness, reason: freshnessWhy, evidence: ev(evidence) },
  ];
}
