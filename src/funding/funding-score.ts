// The deterministic, server-side funding-fit v2 scorer. One pure function of a
// funding program record (the tracker row's fields) and the scoring instant,
// returning the six funding-fit v2 dimension scores, each reason quoting the
// tracked evidence it rests on. Nothing here fetches anything: the record
// carries the text the tracker already holds.
//
// The hard Eligibility gate (src/funding/funding-gate.ts) is evaluated FIRST
// and surfaced as the weight-0 "Eligibility gate" dimension (0 = gated, 1 =
// takeable) so it never distorts the composite but stays visible in top-n and
// explain_score. The other five dimensions (Value offered, Fit, Deadline
// urgency, Application effort, Terms risk) are deterministic functions of the
// record's offers / eligibility / deadline / next-action / notes text.
//
// The tracker Sheet stays the system of record for a program's Status and Next
// action; Corpus Ranker holds only the score and its reasons. The consumer
// apply-ready read joins top-n back to the Sheet export (see
// devops/funding/ingest-client.ts) and drops closed-status and gated programs.
import type { DimensionScore, EvidenceRef } from "../kernel/index.ts";
import { normalizeProgramUrl } from "../import/tracker-importer.ts";
import { evaluateGate } from "./funding-gate.ts";

const DAY = 86_400_000;
const ev = (evidence: EvidenceRef[]) => structuredClone(evidence);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const clampLen = (s: string, n = 180): string => (s.length > n ? s.slice(0, n) + "…" : s);

/**
 * One funding program record from the tracker export bundle. Only these fields
 * are interpreted; any others are retained as evidence in the content-addressed
 * Original. `apply_link` is the program identity (normalized to the item id).
 */
export interface FundingProgramRecord {
  program: string;
  apply_link: string;
  offers?: string;
  eligibility?: string;
  needs_shipped?: string;
  deadline?: string;
  status?: string;
  next_action?: string;
  last_updated?: string;
  notes?: string;
  observed_at: string;
}

/** Read a program record into item identity/title/canonical fields, or an error string to reject it. */
export function readProgram(rec: Record<string, unknown>): { identity_key: string; title: string; canonical: Record<string, unknown>; observed_at: string } | string {
  const title = str(rec.program).trim();
  if (title === "") return "program record has no program name";
  const url = normalizeProgramUrl(str(rec.apply_link));
  if (url === undefined) return `program has no valid http(s) apply link: ${JSON.stringify(str(rec.apply_link)).slice(0, 80)}`;
  const observed_at = str(rec.observed_at).trim();
  if (observed_at === "") return "program record has no observed_at";
  return {
    identity_key: url,
    title,
    observed_at,
    canonical: {
      program_url: url,
      offers: str(rec.offers) || null,
      eligibility: str(rec.eligibility) || null,
      needs_shipped: str(rec.needs_shipped) || null,
      deadline: str(rec.deadline) || null,
      status: str(rec.status) || null,
      next_action: str(rec.next_action) || null,
      last_updated: str(rec.last_updated) || null,
      notes: str(rec.notes) || null,
      provenance: { source: "funding-tracker", observed_at },
    },
  };
}

/** Largest USD figure in `text` (handles $5K, $1.5M, $250,000, "$100k-$500k"); null if none. */
function maxUsd(text: string): number | null {
  let max: number | null = null;
  const re = /\$\s?([0-9][0-9,.]*)\s*([kKmM])?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const n = Number(m[1]!.replace(/,/g, ""));
    if (!Number.isFinite(n)) continue;
    const mult = m[2]?.toLowerCase() === "m" ? 1_000_000 : m[2]?.toLowerCase() === "k" ? 1_000 : 1;
    const val = n * mult;
    if (max === null || val > max) max = val;
  }
  return max;
}

const MONTHS = "jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec";

/**
 * Parse the first explicit calendar date in `text` to epoch ms, or null.
 * Accepts ISO (2026-12-20), "Dec 20, 2026", and a bare "Dec 20" / "December
 * 20" — for the bare form the year is inferred from `now` as the nearest
 * occurrence (this year unless that is already well past, then next year), so a
 * common tracker deadline like "December 20" scores its urgency correctly.
 */
function parseDeadlineDate(text: string, now: number): { ms: number; shown: string } | null {
  const iso = /\b(20\d{2})-(\d{2})-(\d{2})\b/.exec(text);
  if (iso) {
    const t = Date.parse(`${iso[1]}-${iso[2]}-${iso[3]}T23:59:59Z`);
    if (!Number.isNaN(t)) return { ms: t, shown: iso[0] };
  }
  const md = new RegExp(`\\b(${MONTHS})[a-z]*\\.?\\s+(\\d{1,2})(?:,)?\\s+(20\\d{2})`, "i").exec(text);
  if (md) {
    const t = Date.parse(`${md[1]} ${md[2]}, ${md[3]} 23:59:59 UTC`);
    if (!Number.isNaN(t)) return { ms: t, shown: md[0] };
  }
  const bare = new RegExp(`\\b(${MONTHS})[a-z]*\\.?\\s+(\\d{1,2})\\b`, "i").exec(text);
  if (bare) {
    const year = new Date(now).getUTCFullYear();
    let t = Date.parse(`${bare[1]} ${bare[2]}, ${year} 23:59:59 UTC`);
    // If this year's occurrence is already well past (> ~60 days), it is next year's.
    if (!Number.isNaN(t) && t < now - 60 * DAY) t = Date.parse(`${bare[1]} ${bare[2]}, ${year + 1} 23:59:59 UTC`);
    if (!Number.isNaN(t)) return { ms: t, shown: bare[0] };
  }
  return null;
}

/**
 * The funding-fit v2 dimension scores for one program record, each citing
 * `evidence` (the record's Original). `now` is the scoring instant (used only
 * by Deadline urgency; scored_at is the record's observed_at, so a same-day
 * retry is a no-op).
 */
export function scoreProgram(rec: FundingProgramRecord, evidence: EvidenceRef[], now: number): DimensionScore[] {
  const offers = str(rec.offers);
  const eligibility = str(rec.eligibility);
  const notes = str(rec.notes);
  const deadline = str(rec.deadline);
  const nextAction = str(rec.next_action);
  const needsShipped = str(rec.needs_shipped);
  const offersL = offers.toLowerCase();
  const valueText = `${offers}  ${notes}`;
  const effortText = `${nextAction}  ${needsShipped}  ${notes}`.toLowerCase();
  const fitText = `${eligibility}  ${offers}  ${rec.program}`.toLowerCase();

  // --- Eligibility gate (evaluated first; weight 0) ---
  const gate = evaluateGate(rec as unknown as Record<string, unknown>);
  const gateDim: DimensionScore = {
    dimension: "Eligibility gate",
    value: gate.gated ? 0 : 1,
    reason: gate.reason,
    evidence: ev(evidence),
  };

  // --- Value offered ---
  const usd = maxUsd(valueText);
  const credits = /\bcredits?\b/i.test(valueText);
  const equityFree = /equity[- ]free|no equity|0% equity|non-?dilutive/i.test(valueText);
  let value: number;
  let valueWhy: string;
  if (usd !== null && !credits && usd >= 250_000) {
    value = 5;
    valueWhy = `Large award ~$${usd.toLocaleString("en-US")}: “${clampLen(offers)}”.`;
  } else if (usd !== null && !credits && usd >= 25_000) {
    value = 4;
    valueWhy = `Substantial cash/grant ~$${usd.toLocaleString("en-US")}: “${clampLen(offers)}”.`;
  } else if ((credits && usd !== null && usd >= 100_000) || (equityFree && usd !== null && usd >= 25_000)) {
    value = 4;
    valueWhy = `Large${credits ? " credits" : " equity-free"} ~$${usd.toLocaleString("en-US")}: “${clampLen(offers)}”.`;
  } else if ((usd !== null && usd >= 5_000) || (credits && usd !== null && usd >= 10_000)) {
    value = 3;
    valueWhy = `Moderate value${credits ? " (credits)" : ""} ~$${usd.toLocaleString("en-US")}: “${clampLen(offers)}”.`;
  } else if (usd !== null && usd > 0) {
    value = 2;
    valueWhy = `Low amount ~$${usd.toLocaleString("en-US")}: “${clampLen(offers)}”.`;
  } else if (/mentorship|investor (intro|connection)|network|access|demo day|credits/i.test(valueText)) {
    value = 3;
    valueWhy = `Non-cash value (access/credits/mentorship), no headline amount: “${clampLen(offers)}”.`;
  } else {
    value = 2;
    valueWhy = offers ? `Perks/unclear amount: “${clampLen(offers)}”.` : "No stated offer.";
  }

  // --- Fit (solo-founded, early-stage AI product company) ---
  let fit = 3;
  const reasons: string[] = [];
  const ai = /\bai[- ]native\b|\bai\b|\bagent|\bllm\b|artificial intelligence/.test(fitText);
  const earlyStage = /pre[- ]seed|pre[- ]product|idea[- ]stage|early[- ]stage|seed stage|first check|inception/.test(fitText);
  const soloWelcome = /solo founders? (welcome|ok|eligible|only)|solo[- ]founder/.test(fitText);
  const startup = /startup|founder|accelerator|fellowship|grant for/.test(fitText);
  if (ai) { fit += 1; reasons.push("AI-focused"); }
  if (earlyStage) { fit += 1; reasons.push("early-stage"); }
  if (soloWelcome) { reasons.push("solo-founder welcome"); }
  if (!startup && !ai) { fit -= 1; reasons.push("general/non-startup focus"); }
  fit = Math.max(1, Math.min(5, fit));
  const fitWhy = `${reasons.length ? reasons.join(", ") : "general startup program"}; eligibility: “${clampLen(eligibility || rec.program)}”.`;

  // --- Deadline urgency ---
  let urgency: number;
  let urgencyWhy: string;
  const dated = parseDeadlineDate(deadline, now);
  if (dated) {
    const days = Math.round((dated.ms - now) / DAY);
    if (days < 0) { urgency = 1; urgencyWhy = `Deadline ${dated.shown} has passed (${-days}d ago).`; }
    else if (days <= 3) { urgency = 5; urgencyWhy = `Deadline ${dated.shown} is imminent (${days}d) — apply today.`; }
    else if (days <= 10) { urgency = 4; urgencyWhy = `Deadline ${dated.shown} is soon (${days}d).`; }
    else if (days <= 90) { urgency = 3; urgencyWhy = `Deadline ${dated.shown} in ${days}d — workable.`; }
    else { urgency = 2; urgencyWhy = `Deadline ${dated.shown} is distant (${days}d).`; }
  } else if (/rolling|no deadline|no published deadline|ongoing|always|open|rev(iew)?(ed)? (on )?a rolling/i.test(deadline)) {
    urgency = 3;
    urgencyWhy = `Rolling/open intake: “${clampLen(deadline, 80)}”.`;
  } else {
    urgency = 2;
    urgencyWhy = deadline ? `No parseable deadline date: “${clampLen(deadline, 80)}”.` : "No deadline stated.";
  }

  // --- Application effort (higher = less effort) ---
  let effort: number;
  let effortWhy: string;
  if (/referral|invitation|warm intro required|required courses|two free .* courses/i.test(effortText)) {
    effort = 1;
    effortWhy = "Heavy: a referral / invitation / prerequisite is required.";
  } else if (/pitch deck.*(video|interview)|video.*interview|essay|long application|multi-?round/i.test(effortText)) {
    effort = 2;
    effortWhy = "Substantial: deck + video / interview / essays.";
  } else if (/pitch deck|deck|business plan|application form with/i.test(effortText)) {
    effort = 3;
    effortWhy = "Moderate: a pitch deck or standard application.";
  } else if (/\b(2|3|5|two|three|five)[- ]?(minute|min)\b|short (form|application)|quick (form|application)|~?\d+[- ]minute/i.test(effortText)) {
    effort = 5;
    effortWhy = "Trivial: a short, few-minute application.";
  } else if (/\bform\b|apply (on|at|via)|sign up/i.test(effortText)) {
    effort = 4;
    effortWhy = "Light: a simple application form.";
  } else {
    effort = 3;
    effortWhy = nextAction ? `Moderate (default); next action: “${clampLen(nextAction, 80)}”.` : "Moderate (default); no next-action detail.";
  }

  // --- Terms risk (penalty, -3..0) ---
  const equityPct = /(\d{1,2})\s*%\s*(equity|for)/i.exec(valueText) ?? /(?:for|take)\s*(\d{1,2})\s*%/i.exec(valueText);
  const feeUsd = /(application|program)\s*fee|\$\s?\d+\s*(?:application )?fee|fee of \$\d+/i.test(valueText);
  const hasEquity = /\bequity\b|\bsafe\b|\bfor \d{1,2}%/i.test(valueText) && !equityFree;
  const exclusivity = /exclusivity|exclusive|token side[- ]letter|side letter/i.test(`${valueText}  ${eligibility}`);
  let terms: number;
  let termsWhy: string;
  const pct = equityPct ? Number(equityPct[1]) : null;
  if (equityFree || /\bgrant\b/i.test(offersL) && !hasEquity) {
    terms = 0;
    termsWhy = equityFree ? "Clean: equity-free / non-dilutive." : "Clean: a grant with no equity stated.";
  } else if (pct !== null && pct > 10) {
    terms = -2;
    termsWhy = `Notable: ~${pct}% equity.`;
  } else if (exclusivity || (feeUsd && hasEquity)) {
    terms = -2;
    termsWhy = exclusivity ? "Notable: exclusivity / token side-letter in terms." : "Notable: equity plus a fee.";
  } else if (hasEquity || pct !== null) {
    terms = -1;
    termsWhy = `Minor: ordinary accelerator equity${pct !== null ? ` (~${pct}%)` : ""}.`;
  } else if (feeUsd) {
    terms = -1;
    termsWhy = "Minor: an application/program fee.";
  } else {
    terms = 0;
    termsWhy = "Clean: no equity or fee in the tracked terms.";
  }

  return [
    gateDim,
    { dimension: "Value offered", value, reason: valueWhy, evidence: ev(evidence) },
    { dimension: "Fit", value: fit, reason: fitWhy, evidence: ev(evidence) },
    { dimension: "Deadline urgency", value: urgency, reason: urgencyWhy, evidence: ev(evidence) },
    { dimension: "Application effort", value: effort, reason: effortWhy, evidence: ev(evidence) },
    { dimension: "Terms risk", value: terms, reason: termsWhy, evidence: ev(evidence) },
  ];
}
