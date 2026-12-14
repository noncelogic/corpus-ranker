// The second corpus (SPEC §A7 Phase 2): investors and funding opportunities,
// ranked under Policy `funding-fit` v1 (Fit / Timing / Deadline / Value).
// Migration 0002_funding_corpus seeds the corpus and this exact policy row;
// the funding acceptance test checks the two agree.
//
// Dimension weights are equal in v1. Changing them is a new Policy version
// that is replayed, never an edit of v1 (SPEC A3 `replay`).
import type { Policy, Scorer } from "../kernel/index.ts";

export const FUNDING_CORPUS_ID = "cr_corpus_funding";
export const FUNDING_CORPUS_NAME = "funding";
export const FUNDING_TAXONOMY_ID = "cr_tax_funding1";
/** The item types of the funding corpus: a funding program (grant, fellowship, accelerator) and an investor. */
export const FUNDING_ITEM_TYPES = ["program", "investor"] as const;
export type FundingItemType = (typeof FUNDING_ITEM_TYPES)[number];

export const FUNDING_FIT_ID = "cr_pol_funding";
export const FUNDING_FIT_NAME = "funding-fit";
export const FUNDING_FIT_DIMENSIONS = ["Fit", "Timing", "Deadline", "Value"] as const;
/** When migration 0002 recorded v1. */
export const FUNDING_FIT_V1_CREATED_AT = "2026-11-16T00:00:00Z";

export function fundingFitV1(): Policy {
  return {
    id: FUNDING_FIT_ID,
    name: FUNDING_FIT_NAME,
    corpus_id: FUNDING_CORPUS_ID,
    version: 1,
    dimensions: [
      {
        name: "Fit",
        scale: { kind: "integer", min: 1, max: 5 },
        definition: {
          "1": "No fit: the program or investor does not fund work like Joe's.",
          "2": "Weak fit: adjacent field or stage, a stretch to apply.",
          "3": "Plausible fit: eligible, but not what they usually fund.",
          "4": "Good fit: funds work like Joe's at Joe's stage.",
          "5": "Direct fit: funds exactly this kind of work, stage and applicant.",
        },
        weight: 1,
        judge_instructions: "Score Fit from the program or investor's stated focus, eligibility and portfolio: how well it matches Joe's work and stage.",
      },
      {
        name: "Timing",
        scale: { kind: "integer", min: 1, max: 5 },
        definition: {
          "1": "Wrong time: Joe could not use or qualify for this now.",
          "2": "Early or late: it fits a different phase of the work.",
          "3": "Workable: the timing neither helps nor hurts.",
          "4": "Good timing: it fits where the work is now.",
          "5": "Ideal timing: it fits the work's current phase exactly.",
        },
        weight: 1,
        judge_instructions: "Score Timing from the program or investor's cycle and the work's current phase: whether now is the right moment to pursue it.",
      },
      {
        name: "Deadline",
        scale: { kind: "integer", min: 1, max: 5 },
        definition: {
          "1": "Passed or impossible: no realistic way to apply in time.",
          "2": "Very tight: applying in time would displace other work.",
          "3": "Tight but feasible: enough time with focused effort.",
          "4": "Comfortable: ample time to prepare a strong application.",
          "5": "Open: rolling intake or a deadline far enough away to prepare well.",
        },
        weight: 1,
        judge_instructions: "Score Deadline from the stated deadline or intake schedule: how much room there is to prepare a strong application.",
      },
      {
        name: "Value",
        scale: { kind: "integer", min: 1, max: 5 },
        definition: {
          "1": "Not worth the effort: the award or terms cost more than they give.",
          "2": "Low value: small relative to the effort or with heavy strings.",
          "3": "Moderate value: worth pursuing if the effort is small.",
          "4": "High value: meaningful money, access or credibility.",
          "5": "Exceptional value: changes what the work can do.",
        },
        weight: 1,
        judge_instructions: "Score Value from the amount, terms and non-financial benefits relative to the effort of applying.",
      },
    ],
    judge_config: {
      allowed_scorers: [{ kind: "human", identity: "joe" }],
      source_blind: false,
    },
    composite_rule: { method: "weighted_sum", tie_breaks: ["Fit", "Timing", "Deadline", "Value"] },
    created_by: "joe",
    created_at: FUNDING_FIT_V1_CREATED_AT,
    supersedes_version: null,
  };
}

// ---- funding-fit v2 (2026-12-14) ----------------------------------------
//
// v2 supersedes v1 (same policy id `cr_pol_funding`, version 2) so top-n by
// policy name ranks v2, exactly as paper-rubric v1→v2 does. v1 is left
// untouched (its migration 0002 row and fundingFitV1() are unchanged). v2 is a
// deterministic, server-side funding-fit scorer (src/funding/funding-score.ts,
// scorer identity `program:funding-fit-v2`): a hard Eligibility gate evaluated
// BEFORE the score (weight 0 so it never distorts the composite, but its 0/1
// value and reason are visible in top-n dimension_values and explain_score),
// then Value offered / Fit / Deadline urgency / Application effort / Terms risk.
// Migration 0005_funding_fit_v2 seeds this exact row; the funding acceptance
// test checks the two agree.

export const FUNDING_FIT_V2_DIMENSIONS = [
  "Eligibility gate",
  "Value offered",
  "Fit",
  "Deadline urgency",
  "Application effort",
  "Terms risk",
] as const;
/** The deterministic server-side funding-fit v2 scorer (a `program` scorer in v2's allowed_scorers). */
export const FUNDING_SCORER: Scorer = { identity: "program:funding-fit-v2" };
/** When migration 0005 records v2. */
export const FUNDING_FIT_V2_CREATED_AT = "2026-12-14T00:00:00Z";

export function fundingFitV2(): Policy {
  return {
    id: FUNDING_FIT_ID,
    name: FUNDING_FIT_NAME,
    corpus_id: FUNDING_CORPUS_ID,
    version: 2,
    dimensions: [
      {
        name: "Eligibility gate",
        scale: { kind: "integer", min: 0, max: 1 },
        definition: {
          "0": "Gated: ineligible or untakeable as tracked for a solo-founded AI product company whose founder has a day job, works in NYC and lives in NJ (the reason names the rule and quotes the tracked phrase).",
          "1": "No eligibility gate: takeable as tracked.",
        },
        weight: 0,
        judge_instructions:
          "A hard eligibility gate evaluated BEFORE the score. 0 when the program's tracked terms make it untakeable for the founder context (full-time-on-startup, residency/relocation away from NY metro, non-US geography, demographic lock-out, domain/exclusivity lock-in, or untakeable equity/fee terms); 1 otherwise. US-based requirements and in-person-in-NYC are takeable; ordinary accelerator equity or small fees do not gate. Weight 0: it does not change the composite, but the gate and its reason stay visible.",
      },
      {
        name: "Value offered",
        scale: { kind: "integer", min: 1, max: 5 },
        definition: {
          "1": "Negligible: perks only or a token amount relative to the effort.",
          "2": "Low: small credits (under ~$10K) or a small cash prize (under ~$5K).",
          "3": "Moderate: meaningful credits (~$10K–$100K) or a small cash grant / non-cash access (mentorship, investor intros).",
          "4": "High: substantial cash/grant (~$25K–$250K), large credits (~$100K+), or equity-free money with real access.",
          "5": "Exceptional: a large investment/check or grant (~$250K+), or value that changes what the work can do.",
        },
        weight: 2,
        judge_instructions: "Score from the amount and kind of what the program offers (cash, grant, investment/SAFE, credits, access) relative to the effort of applying.",
      },
      {
        name: "Fit",
        scale: { kind: "integer", min: 1, max: 5 },
        definition: {
          "1": "No fit: does not fund work like a solo-founded AI product company.",
          "2": "Weak fit: adjacent field or stage, a stretch to apply.",
          "3": "Plausible fit: eligible startup/AI program, but general.",
          "4": "Good fit: funds AI-native / early-stage software startups at this stage, solo founders welcome.",
          "5": "Direct fit: funds exactly this — an AI product company, this stage, this applicant.",
        },
        weight: 2,
        judge_instructions: "Score how well the program's stated focus and eligibility match a solo-founded, early-stage AI product company (AI-native product, pre-seed/seed, solo founder, shipped product).",
      },
      {
        name: "Deadline urgency",
        scale: { kind: "integer", min: 1, max: 5 },
        definition: {
          "1": "Passed: the stated deadline is in the past.",
          "2": "Distant or open: a deadline more than ~90 days out (apply later).",
          "3": "Rolling / workable: rolling intake, or a deadline ~30–90 days out.",
          "4": "Soon: a deadline within ~10 days — prioritise.",
          "5": "Imminent: a deadline within ~3 days — apply today.",
        },
        weight: 1,
        judge_instructions: "Score from the tracked deadline relative to now: an imminent dated deadline is most urgent for the daily apply-today pick; rolling/open intake is workable but not urgent; a passed deadline is lowest.",
      },
      {
        name: "Application effort",
        scale: { kind: "integer", min: 1, max: 5 },
        definition: {
          "1": "Heavy: multi-round (deck + video + interview), long essays, a referral, or required courses.",
          "2": "Substantial: a pitch deck or a long form plus supporting materials.",
          "3": "Moderate: a standard application form.",
          "4": "Light: a short form, a few fields.",
          "5": "Trivial: a ~2–5 minute application, minimal materials.",
        },
        weight: 1,
        judge_instructions: "Score the ease of applying from the tracked next action / needs. Higher = less effort. A quick form outranks a deck-plus-video-plus-interview process.",
      },
      {
        name: "Terms risk",
        scale: { kind: "integer", min: -3, max: 0 },
        definition: {
          "0": "Clean: equity-free grant or credits, no strings.",
          "-1": "Minor strings: ordinary accelerator equity (~6–8%), a small application fee, or a social-follow requirement.",
          "-2": "Notable strings: larger equity, a token side-letter, exclusivity-if-accepted, or a non-trivial fee.",
          "-3": "Heavy strings (still takeable): significant equity plus fees plus lock-ins stacked together.",
        },
        weight: 1,
        judge_instructions: "A penalty for the risk in the tracked terms, short of a hard gate. Equity-free money is 0; ordinary accelerator equity or a small fee is a minor penalty; stacked strings are a larger penalty. Untakeable terms are a gate, not this dimension.",
      },
    ],
    judge_config: {
      allowed_scorers: [
        { kind: "program", identity: "program:funding-fit-v2" },
        { kind: "human", identity: "joe" },
      ],
      source_blind: false,
    },
    composite_rule: {
      method: "weighted_sum",
      tie_breaks: ["Value offered", "Fit", "Deadline urgency", "Application effort"],
    },
    created_by: "joe",
    created_at: FUNDING_FIT_V2_CREATED_AT,
    supersedes_version: 1,
  };
}

/** The funding corpus metadata both the direct importer and the API ingestion seed/verify. */
export const FUNDING_GROUP = {
  corpusId: FUNDING_CORPUS_ID,
  name: FUNDING_CORPUS_NAME,
  description:
    "Investors and funding opportunities. Item types: program (a grant, fellowship, accelerator or other funding program) and investor.",
  taxonomyId: FUNDING_TAXONOMY_ID,
} as const;
