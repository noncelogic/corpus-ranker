// Hard eligibility gates for the funding-fit v2 deterministic scorer
// (src/funding/funding-score.ts). The gate is evaluated BEFORE the score
// dimensions: a gated program is ineligible/untakeable AS TRACKED and the gate
// reason names the rule and quotes the tracked phrase, so the Eligibility-gate
// dimension (value 0 when gated) carries a human-readable reason into
// explain_score and its numeric 0/1 into top-n's dimension_values.
//
// Founder context (the gate is relative to this): a solo-founded AI product
// company whose founder has a DAY JOB, works in NYC and lives in NJ (East
// Orange), with US work authorization. A gate fires only when the program's
// tracked terms make it UNTAKEABLE for that founder — not merely because it has
// terms. US-based requirements are SATISFIED (NJ/NY = US); an in-person program
// IN NYC is takeable; ordinary accelerator equity (6-8%) or a small application
// fee ($19-$50) do NOT gate (they are scored under the Terms-risk dimension).
//
// Two layers, in order:
//  1. A CURATED decision table keyed by the program's normalized apply-link URL
//     (identical normalization to the item identity). Every entry was verified
//     by reading that program's tracked Eligibility/Notes text on 2026-12-14;
//     each gated entry names the rule and quotes the phrase. This covers the
//     programs decided for the 2026-12-14 tracker export (the must-gate set —
//     Kreeaa and Antler US Residency — and the must-not-gate set — .TECH No
//     Excuses, Mozilla Fellowship, IFundWomen, all NYC-option programs).
//  2. A CONSERVATIVE fallback of general text rules for any program not in the
//     curated table (e.g. a new tracker row synced before it is reviewed). It
//     defaults to NOT gated and fires only on unambiguous phrases, with
//     exculpatory guards (day-job-OK, NYC option, "no gender restriction").
import { normalizeProgramUrl } from "../import/tracker-importer.ts";

/** The hard eligibility gate rules. A gate = untakeable as tracked for the founder context above. */
export type GateRule =
  | "full_time_on_startup" // requires a founder full-time on the startup / leave other work / full exclusivity
  | "residency_relocation" // requires in-person residency/relocation to a city away from NY metro for the program
  | "geography_lockout" //    restricted to a non-US region excluding NY/NJ/US
  | "demographic_lockout" //  restricted to a group the founder is not in (women-only, age-capped, students-only)
  | "domain_exclusivity_lockin" // requires a domain/platform exclusivity the company cannot meet
  | "terms_untakeable"; //    equity/fee terms that as tracked make it untakeable (not ordinary equity/small fee)

export interface GateVerdict {
  gated: boolean;
  rule: GateRule | null;
  /** Names the rule and quotes the tracked phrase (gated) or why it is takeable (not gated). */
  reason: string;
}

interface CuratedEntry {
  gated: boolean;
  rule?: GateRule;
  reason: string;
}

/**
 * Curated gate decisions, verified against each program's tracked text
 * 2026-12-14. Keyed by normalizeProgramUrl(apply_link) — the SAME normalization
 * the item identity uses, so the lookup key equals the record's program URL.
 * The three gated programs without an http apply link (Anthropic Fellows, Hub71
 * Abu Dhabi, Entrepreneur First Bangalore) are rejected at ingestion (no URL)
 * and so never become items — they need no entry here.
 */
const CURATED = new Map<string, CuratedEntry>([
  ["https://us.antler.co/", { gated: true, rule: "full_time_on_startup", reason: "full time on startup: “at least one founder needs to be full-time in residency”" }],
  ["https://kreeaa.com/launchpad", { gated: true, rule: "full_time_on_startup", reason: "full time on startup: “free 12-week hybrid programme; mentorship component is core” (full-time participation incompatible with the day job)" }],
  ["https://solofounders.com/program", { gated: true, rule: "full_time_on_startup", reason: "full time on startup: “full-time or ready to go full-time; 3 months in San Francisco, fully in person”" }],
  ["https://alignment.anthropic.com/2026/anthropic-residency", { gated: true, rule: "full_time_on_startup", reason: "full time on startup: “wanting to transition to full-time AI safety research”" }],
  ["https://vilcap.com/programs/sage-impact-entrepreneurship-united-states-2027", { gated: true, rule: "full_time_on_startup", reason: "full time on startup: “at least one full-time founder based in the US”" }],
  ["https://www.iterative.vc/sf-fellowship", { gated: true, rule: "full_time_on_startup", reason: "full time on startup: “must be committed to building full-time”" }],
  ["https://www.886studios.com/launchpad", { gated: true, rule: "full_time_on_startup", reason: "full time on startup: “founders must work full-time (or be ready to) and attend in person in Taipei”" }],
  ["https://www.livetheresidency.com/", { gated: true, rule: "residency_relocation", reason: "residency relocation: “live for 3 months in the residency (San Francisco base)”" }],
  ["https://foundationcapital.com/how-we-build/fc-build", { gated: true, rule: "residency_relocation", reason: "residency relocation: “Bay Area presence required during the 16-week in-person cohort”" }],
  ["https://www.gateway.xyz/build", { gated: true, rule: "residency_relocation", reason: "residency relocation: “core program is in person in St. Louis (Residency 4+ days/week in office)”" }],
  ["https://vercel.com/x", { gated: true, rule: "residency_relocation", reason: "residency relocation: “must be in San Francisco in person for the full six weeks”" }],
  ["https://www.yzilabs.com/easy-residency", { gated: true, rule: "residency_relocation", reason: "residency relocation: “the full cohort must attend 5 weeks in person in Hong Kong”" }],
  ["https://startupchile.org/en/apply/ignite", { gated: true, rule: "geography_lockout", reason: "geography lockout: “program is run in Chile with visa support”" }],
  ["https://x.com/i/status/2122231193274081735", { gated: true, rule: "geography_lockout", reason: "geography lockout: “Startups launching in Qatar”" }],
  ["https://x.com/i/status/2124911103012684250", { gated: true, rule: "demographic_lockout", reason: "demographic lockout: “Amber Grant: women-owned businesses” (bundled roundup row; also lists NYCEDC which is not gated)" }],
  ["https://www.njeda.gov/new-jersey-innovation-fellows-program", { gated: true, rule: "full_time_on_startup", reason: "full time on startup: “minimum three full-time entrepreneurs, 35 hours/week”" }],
  ["https://echoinggreen.org/", { gated: true, rule: "full_time_on_startup", reason: "full time on startup: “must commit a full 40-hour week to the organization”" }],
  ["https://vilcap.com/programs/us-women-in-tech-accelerator-2027", { gated: true, rule: "demographic_lockout", reason: "demographic lockout: “at least one full-time founder aged 35 or under who identifies as a woman; revenue-generating required”" }],
  ["https://x.com/i/status/2128893291718705234", { gated: true, rule: "demographic_lockout", reason: "demographic lockout: “First-time founders aged 18-25”" }],
  ["https://neo.com/residency", { gated: true, rule: "residency_relocation", reason: "residency relocation: “in-person SF + Texas bootcamp”" }],
  ["https://speedrun.a16z.com/apply", { gated: true, rule: "residency_relocation", reason: "residency relocation: “12-week in-person SF residency Feb 1-Apr 16 2027”" }],
  ["https://www.techstars.com/accelerators/nyc", { gated: true, rule: "full_time_on_startup", reason: "full time on startup: “if accepted Techstars expects full exclusivity to the startup (no other work or academic engagements)”" }],
  ["https://noexcuses.tech/", { gated: false, reason: "not gated: .tech primary-domain lock-in SATISFIED — Joe chose roveapi.tech, registered 2026-12-14 (brief-mandated; score it, Dec 15 deadline = high urgency)" }],
  ["https://www.ifundwomen.com/grants/startup-accelerator-grant", { gated: false, reason: "not gated: tracked text states “no gender restriction” for this grant (contradicts the generic IFundWomen women-only assumption)" }],
  ["https://www.ifundwomen.com/grants/apply-for-grants", { gated: false, reason: "not gated: “open to all small business owners regardless of industry, location, or stage” (this grant is not the women-only Honeycomb grant)" }],
  ["https://www.cartesia.ai/startups", { gated: false, reason: "not gated: “startups at any stage”; not restricted" }],
  ["https://www.southparkcommons.com/news/f26-founder-fellowship", { gated: false, reason: "not gated: “8-week in-person bootcamp from an SPC office in San Francisco, New York City or Bangalore” — NYC option is takeable" }],
  ["https://openai.com/openworks", { gated: false, reason: "not gated: “pilot live in 20 US cities including New York” — NYC in-person takeable" }],
  ["https://forms.gle/DK4nVRRuu9L4fiUeA", { gated: false, reason: "not gated: in-person in NYC; the 1% equity-to-501(c)(3) pledge is small, not untakeable" }],
  ["https://sftravelgrants.com/", { gated: false, reason: "not gated: “travel to SF is the point — no relocation”" }],
  ["https://digitalready.verizonwireless.com/funding", { gated: false, reason: "not gated: US/PR/USVI-based = satisfied; the two free courses are effort, not an eligibility gate" }],
  ["https://www.f6s.com/conscious-venture-lab-cohort-16/apply", { gated: false, reason: "not gated: US-based; hybrid with required in-person WEEKS in Baltimore (periodic travel, not relocation)" }],
  ["https://dogoodx.org/pre-accelerator", { gated: false, reason: "not gated: US-based founders = satisfied" }],
  ["https://www.shophand.com/small-business-boost-grant", { gated: false, reason: "not gated: US-based for-profit = satisfied; social-follow is effort not eligibility" }],
  ["https://nomadian500.com/?utm_source=nomadian_website&utm_medium=referral&utm_campaign=pre_launch_waitlist&utm_content=event_banner_cta", { gated: false, reason: "not gated: “legal residents of the 50 US and DC” = satisfied" }],
  ["https://www.alibabacloud.com/en/startup/ai?_p_lc=1", { gated: false, reason: "not gated: eligibility thresholds not published; no geography bar stated — do not gate on unknowns" }],
  ["https://openrouter.ai/startup-program", { gated: false, reason: "not gated: “full-time development (not a side project)” describes the PRODUCT, not the founder leaving a day job; referral requirement is reflected in effort/terms" }],
  ["https://alliance.xyz/apply", { gated: false, reason: "not gated: remote SAFE investment; no relocation" }],
  ["https://apollo.0g.ai/", { gated: false, reason: "not gated: “primarily remote except in-person Stanford graduation”" }],
  ["https://cofoundpartners.com/solo", { gated: false, reason: "not gated: “can apply while employed or in academia” — day-job-OK; remote" }],
  ["https://www.ewor.com/apply", { gated: false, reason: "not gated: “invests globally, no need to change incorporation”; remote" }],
  ["https://www.argon.vc/our-process", { gated: false, reason: "not gated: Cambridge MA is only the fund's location; remote applications" }],
  ["https://www.mozillafoundation.org/en/what-we-do/grantmaking/fellowship/2027-call-for-applications", { gated: false, reason: "not gated: charitable fellowship, must stay apply-ready (brief)" }],
  ["https://www.kaggle.com/benchmarks/build", { gated: false, reason: "not gated: “no geography, relocation, revenue or traction requirement”; online" }],
  ["https://www.kaggle.com/competitions/physical-engineerings-last-exam", { gated: false, reason: "not gated: online Kaggle competition; no geography/relocation requirement" }],
  ["https://freedfellowship.com/", { gated: false, reason: "not gated: “$19 application fee” is a small fee — not untakeable" }],
  ["https://app.bysengo.com/grant", { gated: false, reason: "not gated: free $1,000 tier; the $30/mo is only for the $3,000 tier" }],
  ["https://collidecap.com/catalyst", { gated: false, reason: "not gated: no full-time/relocation requirement in tracked eligibility (pre-incorporation, solo OK); in-person status uncertain — flag for Joe" }],
  ["https://www.discipulusventures.com/cohort", { gated: false, reason: "not gated: “founders balancing full-time jobs not excluded” (explicitly day-job-OK); in-person location not stated — flag for Joe" }],
  ["https://base44.com/accelerator", { gated: false, reason: "not gated: a Base44 app as a “significant internal tool” satisfies the requirement; Joe actively pursuing" }],
  ["https://elevenlabs.io/startup-grants", { gated: false, reason: "not gated: “startups under 25 employees” is an employee-count limit, not a founder-age restriction; a voice-AI credits grant" }],
  ["https://elev-x.secure-platform.com/ignite", { gated: false, reason: "not gated: “Early-stage B2B/B2G founders in North America; must be a US entity” and notes say “not a relocation program”; Phase-1 online, Bay Area only in a later phase" }],
]);

/** The raw tracked text the fallback rules read (lower-cased). */
function gateText(rec: Record<string, unknown>): string {
  const parts = [rec.eligibility, rec.notes, rec.offers, rec.needs_shipped, rec.next_action]
    .map((v) => (typeof v === "string" ? v : ""))
    .join("  ")
    .toLowerCase();
  return parts;
}

// Phrases that make a program takeable despite a keyword match (day-job-OK, an
// NYC option, an explicit no-restriction). If present, the fallback never gates.
const EXCULPATORY =
  /\bno gender restriction\b|\bregardless of (industry|location|gender)\b|\bwhile (still )?employed\b|\bbalancing full[- ]time jobs? (are )?not excluded\b|\bnew york|\bnyc\b|\bno relocation\b|\bnot a relocation\b|\bfully remote\b|\bfrom anywhere\b|\bworldwide\b/;
const NON_US_CITY = /san francisco|bay area|taipei|hong kong|bangalore|chile|abu dhabi|qatar|st\.? ?louis|texas|singapore|london/;

/**
 * Conservative fallback for a program not in the curated table. Returns a gate
 * only on an unambiguous tracked phrase and never when an exculpatory phrase is
 * present; otherwise the program is NOT gated. Each reason quotes the signal.
 */
function fallbackGate(rec: Record<string, unknown>): GateVerdict {
  const t = gateText(rec);
  const exculpated = EXCULPATORY.test(t);

  if (!exculpated && /\bat least one founder (needs to be|must be) full[- ]time\b|\bfull[- ]time in residency\b|\bmust commit (a |to a )?full[- ]?\d+[- ]hour\b|\b(work|committed to building) full[- ]time\b|\bfull exclusivity\b|\btransition to full[- ]time\b/.test(t)) {
    return { gated: true, rule: "full_time_on_startup", reason: "full time on startup (fallback rule): the tracked eligibility requires a founder full-time on the startup, which the founder's day job precludes" };
  }
  if (!exculpated && /\brelocat/.test(t) && NON_US_CITY.test(t)) {
    return { gated: true, rule: "residency_relocation", reason: "residency relocation (fallback rule): the tracked eligibility requires relocation/in-person residency away from the NY metro" };
  }
  if (/\b(based in|launching in|scaling from|headquarter(ed|s) in)\b[^.]{0,30}(chile|qatar|abu dhabi|bangalore|singapore)\b/.test(t)) {
    return { gated: true, rule: "geography_lockout", reason: "geography lockout (fallback rule): the tracked eligibility restricts to a non-US region excluding NY/NJ" };
  }
  // Age restriction must be about FOUNDERS, not e.g. "under 25 employees".
  if (!exculpated && /\bwomen[- ]owned\b|\bfemale founders? only\b|\bwomen only\b|\baged 18[- ]?25\b|\bfounders? (aged )?under[- ]?25\b|\bstudents? only\b/.test(t)) {
    return { gated: true, rule: "demographic_lockout", reason: "demographic lockout (fallback rule): the tracked eligibility restricts to a group the founder is not in" };
  }
  return { gated: false, rule: null, reason: "no eligibility gate: takeable as tracked for a solo-founded AI product company (founder has a day job, works NYC, lives NJ, US work auth)" };
}

/**
 * The hard eligibility gate for one funding program record. Deterministic:
 * a curated decision (verified against the program's tracked text) when the
 * program's normalized URL is known, otherwise a conservative fallback over the
 * tracked eligibility/notes text. `rec` is the raw tracker record.
 */
export function evaluateGate(rec: Record<string, unknown>): GateVerdict {
  const raw = typeof rec.apply_link === "string" ? rec.apply_link : typeof rec.url === "string" ? rec.url : "";
  const url = normalizeProgramUrl(raw);
  if (url) {
    const curated = CURATED.get(url);
    if (curated) return { gated: curated.gated, rule: curated.rule ?? null, reason: curated.reason };
  }
  return fallbackGate(rec);
}
