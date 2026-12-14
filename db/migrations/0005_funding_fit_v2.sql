-- 0005 funding-fit v2: a deterministic, server-side funding-fit scorer that
-- supersedes v1. Same policy id (cr_pol_funding), version 2, supersedes_version
-- 1, so top-n by policy name ranks v2 (as paper-rubric v1->v2 does). v1
-- (seeded by 0002) is left untouched.
--
-- A hard Eligibility gate is evaluated BEFORE the score and carried as a
-- weight-0 dimension (0 = gated, 1 = takeable), so it never distorts the
-- composite but its value and reason stay visible in top-n and explain_score;
-- then Value offered / Fit / Deadline urgency / Application effort / Terms risk.
--
-- This row must match fundingFitV2() in src/funding/funding-fit.ts; the funding
-- acceptance test checks the two agree. Changing a weight or definition is a new
-- Policy version that is replayed, never an edit of this row.

INSERT INTO policies (id, version, name, corpus_id, dimensions, judge_config, composite_rule,
                      created_by, created_at, supersedes_version)
VALUES (
  'cr_pol_funding', 2, 'funding-fit', 'cr_corpus_funding',
  $json$[
  {
    "name": "Eligibility gate",
    "scale": { "kind": "integer", "min": 0, "max": 1 },
    "definition": {
      "0": "Gated: ineligible or untakeable as tracked for a solo-founded AI product company whose founder has a day job, works in NYC and lives in NJ (the reason names the rule and quotes the tracked phrase).",
      "1": "No eligibility gate: takeable as tracked."
    },
    "weight": 0,
    "judge_instructions": "A hard eligibility gate evaluated BEFORE the score. 0 when the program's tracked terms make it untakeable for the founder context (full-time-on-startup, residency/relocation away from NY metro, non-US geography, demographic lock-out, domain/exclusivity lock-in, or untakeable equity/fee terms); 1 otherwise. US-based requirements and in-person-in-NYC are takeable; ordinary accelerator equity or small fees do not gate. Weight 0: it does not change the composite, but the gate and its reason stay visible."
  },
  {
    "name": "Value offered",
    "scale": { "kind": "integer", "min": 1, "max": 5 },
    "definition": {
      "1": "Negligible: perks only or a token amount relative to the effort.",
      "2": "Low: small credits (under ~$10K) or a small cash prize (under ~$5K).",
      "3": "Moderate: meaningful credits (~$10K–$100K) or a small cash grant / non-cash access (mentorship, investor intros).",
      "4": "High: substantial cash/grant (~$25K–$250K), large credits (~$100K+), or equity-free money with real access.",
      "5": "Exceptional: a large investment/check or grant (~$250K+), or value that changes what the work can do."
    },
    "weight": 2,
    "judge_instructions": "Score from the amount and kind of what the program offers (cash, grant, investment/SAFE, credits, access) relative to the effort of applying."
  },
  {
    "name": "Fit",
    "scale": { "kind": "integer", "min": 1, "max": 5 },
    "definition": {
      "1": "No fit: does not fund work like a solo-founded AI product company.",
      "2": "Weak fit: adjacent field or stage, a stretch to apply.",
      "3": "Plausible fit: eligible startup/AI program, but general.",
      "4": "Good fit: funds AI-native / early-stage software startups at this stage, solo founders welcome.",
      "5": "Direct fit: funds exactly this — an AI product company, this stage, this applicant."
    },
    "weight": 2,
    "judge_instructions": "Score how well the program's stated focus and eligibility match a solo-founded, early-stage AI product company (AI-native product, pre-seed/seed, solo founder, shipped product)."
  },
  {
    "name": "Deadline urgency",
    "scale": { "kind": "integer", "min": 1, "max": 5 },
    "definition": {
      "1": "Passed: the stated deadline is in the past.",
      "2": "Distant or open: a deadline more than ~90 days out (apply later).",
      "3": "Rolling / workable: rolling intake, or a deadline ~30–90 days out.",
      "4": "Soon: a deadline within ~10 days — prioritise.",
      "5": "Imminent: a deadline within ~3 days — apply today."
    },
    "weight": 1,
    "judge_instructions": "Score from the tracked deadline relative to now: an imminent dated deadline is most urgent for the daily apply-today pick; rolling/open intake is workable but not urgent; a passed deadline is lowest."
  },
  {
    "name": "Application effort",
    "scale": { "kind": "integer", "min": 1, "max": 5 },
    "definition": {
      "1": "Heavy: multi-round (deck + video + interview), long essays, a referral, or required courses.",
      "2": "Substantial: a pitch deck or a long form plus supporting materials.",
      "3": "Moderate: a standard application form.",
      "4": "Light: a short form, a few fields.",
      "5": "Trivial: a ~2–5 minute application, minimal materials."
    },
    "weight": 1,
    "judge_instructions": "Score the ease of applying from the tracked next action / needs. Higher = less effort. A quick form outranks a deck-plus-video-plus-interview process."
  },
  {
    "name": "Terms risk",
    "scale": { "kind": "integer", "min": -3, "max": 0 },
    "definition": {
      "0": "Clean: equity-free grant or credits, no strings.",
      "-1": "Minor strings: ordinary accelerator equity (~6–8%), a small application fee, or a social-follow requirement.",
      "-2": "Notable strings: larger equity, a token side-letter, exclusivity-if-accepted, or a non-trivial fee.",
      "-3": "Heavy strings (still takeable): significant equity plus fees plus lock-ins stacked together."
    },
    "weight": 1,
    "judge_instructions": "A penalty for the risk in the tracked terms, short of a hard gate. Equity-free money is 0; ordinary accelerator equity or a small fee is a minor penalty; stacked strings are a larger penalty. Untakeable terms are a gate, not this dimension."
  }
]$json$::jsonb,
  $json${
    "allowed_scorers": [
      { "kind": "program", "identity": "program:funding-fit-v2" },
      { "kind": "human", "identity": "joe" }
    ],
    "source_blind": false
  }$json$::jsonb,
  $json${
    "method": "weighted_sum",
    "tie_breaks": ["Value offered", "Fit", "Deadline urgency", "Application effort"]
  }$json$::jsonb,
  'joe', '2026-12-14T00:00:00Z', 1
);

INSERT INTO schema_migrations (version, name) VALUES (5, 'funding_fit_v2');
