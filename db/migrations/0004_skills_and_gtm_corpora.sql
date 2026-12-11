-- 0004 skills + GTM corpora: the skills-flywheel corpora (CRANK-382), proving
-- the model carries intake material beyond papers and funding.
--
-- Seeds two corpora and one Policy version each, in the same pattern as
-- 0002_funding_corpus:
--   skills (cr_corpus_skills)        item types: skill
--     Policy skills-fit v1 (cr_pol_skills): Gap fit / Artefact quality &
--     traction / Freshness & maintenance / Provenance / Safety-validity flag.
--     Scored by the deterministic intake scorer program:skills-intake-v1 (and
--     Joe), each dimension carrying the evidence it rests on.
--   gtm-explainers (cr_corpus_gtm)   item types: explainer
--     Policy gtm-relevance v1 (cr_pol_gtm): GTM relevance / Explanatory
--     technique / Audience signal / Freshness. Ranked by relevance to
--     NonceLogic social GTM and explanatory technique, not popularity.
--
-- These rows must match skillsFitV1() and gtmRelevanceV1() in
-- src/import/skills-policy.ts; tests/schema/skills-gtm-corpora.test.ts checks
-- it. Changing a weight or definition is a new Policy version that is replayed,
-- never an edit of this row (SPEC A2.6).

INSERT INTO corpora (id, name, description, taxonomy_id, status)
VALUES (
  'cr_corpus_skills',
  'skills',
  'Agent skills, playbooks and toolkits surfaced by the skills flywheel (X bookmarks + tracker scan), ranked for NonceLogic use. Item type: skill.',
  'cr_tax_skills1',
  'active'
);

INSERT INTO corpora (id, name, description, taxonomy_id, status)
VALUES (
  'cr_corpus_gtm',
  'gtm-explainers',
  'Explainer craft (how to make explainers: ByteByteGo-style diagram/process standard) surfaced by the tracker scan, ranked by relevance to NonceLogic social GTM. Item type: explainer.',
  'cr_tax_gtm1',
  'active'
);

INSERT INTO policies (id, version, name, corpus_id, dimensions, judge_config, composite_rule,
                      created_by, created_at, supersedes_version)
VALUES (
  'cr_pol_skills', 1, 'skills-fit', 'cr_corpus_skills',
  $json$[
  {
    "name": "Gap fit",
    "scale": { "kind": "integer", "min": 0, "max": 5 },
    "definition": {
      "0": "No fit: not a skill NonceLogic can use, or a false positive.",
      "1": "Weak fit: a skill in a live-work domain but no clear need and unvetted (tracker-seen only).",
      "2": "Plausible fit: a genuine skill in a live-work domain (GTM/SEO, design-UX, agent-ops) or a variant of one already on hand.",
      "3": "Good fit: addresses live work and overlaps an on-hand capability only partially.",
      "4": "Strong fit: a promote-to-verification candidate or an owner/Juno-endorsed skill tied to live work.",
      "5": "Direct fit: fills a named open gap in the on-hand catalogue (security-audit, eval-design discipline)."
    },
    "weight": 3,
    "judge_instructions": "Score Gap fit against NonceLogic's on-hand catalogue and its named gaps (no security-audit, no eval-design discipline) and live work (GTM/SEO, design-UX, agent-ops), reusing any existing curation verdict for the candidate. Tracker-seen-only repos are not vetted candidates."
  },
  {
    "name": "Artefact quality & traction",
    "scale": { "kind": "integer", "min": 0, "max": 5 },
    "definition": {
      "0": "No artefact or no evidence: a claim, a dead link, or no retrievable skill.",
      "1": "Thin: an artefact exists but little independent signal.",
      "2": "Some traction: modest stars/installs/engagement, or an authoritative article.",
      "3": "Good traction: solid independent signal (stars, installs, upvotes, engagement).",
      "4": "Strong traction: high independent signal from a credible source.",
      "5": "Exceptional traction: very high independent signal with a real, licensed artefact."
    },
    "weight": 2,
    "judge_instructions": "Score from the evidenced artefact and external traction the intake collects (skills.sh installs, GitHub stars/forks, Reddit upvotes, X engagement). Engagement is known noisy and log-scaled; prefer durable signals (stars, installs) over one viral post."
  },
  {
    "name": "Freshness & maintenance",
    "scale": { "kind": "integer", "min": 0, "max": 5 },
    "definition": {
      "0": "Dead or unknown: archived, disabled, missing, or no activity signal.",
      "1": "Stale: last activity over a year ago.",
      "2": "Ageing: last activity within a year.",
      "3": "Maintained: last activity within ~90 days.",
      "4": "Active: last activity within ~30 days.",
      "5": "Very active: last activity within ~7 days."
    },
    "weight": 1,
    "judge_instructions": "Score from the repo's pushed/updated time (observation time recorded) or the post/article date. An archived, disabled or missing repo is 0."
  },
  {
    "name": "Provenance",
    "scale": { "kind": "integer", "min": 0, "max": 5 },
    "definition": {
      "0": "Unknown: anonymous or unretrievable origin.",
      "1": "Name only: a repo name seen with no record, or a dead link.",
      "2": "Seen: surfaced by a tracker with an owner but no licence.",
      "3": "Sourced: a tracker repo with a clear owner and licence, or a Reddit candidate with an artefact.",
      "4": "Named candidate: an X-bookmark candidate with a known author and clear artefact.",
      "5": "Trusted: owner-sent or a named candidate from a trusted source with a clear licence."
    },
    "weight": 1,
    "judge_instructions": "Score from which intake surfaced it and when, its author/owner, and licence clarity. A named curation candidate outranks a tracker-seen-only repo; tracker-seen is not a vetted candidate."
  },
  {
    "name": "Safety-validity flag",
    "scale": { "kind": "integer", "min": -4, "max": 0 },
    "definition": {
      "0": "Clean: a genuine, retrievable skill with no flag.",
      "-1": "Minor flag: a fork or copy of another listing.",
      "-2": "Flag: a duplicate/mirror of a canonical skill, or a repo that cannot be verified (missing/dead).",
      "-3": "Strong flag: not a skill (product launch, release notes, benchmark, news) — classifier false positive.",
      "-4": "Severe flag: unsafe-looking or clearly out of scope."
    },
    "weight": 1,
    "judge_instructions": "A penalty for dead, duplicate/mirror, non-skill (product/news/release-notes/benchmark) or unsafe-looking material. Reuse the curation false-positive verdicts. Never a reason to silently omit; the record is kept with the flag."
  }
]$json$,
  $json${
  "allowed_scorers": [
    { "kind": "program", "identity": "program:skills-intake-v1" },
    { "kind": "human", "identity": "joe" }
  ],
  "source_blind": false
}$json$,
  $json${
  "method": "weighted_sum",
  "tie_breaks": ["Gap fit", "Artefact quality & traction", "Freshness & maintenance", "Provenance"]
}$json$,
  'joe', '2026-12-11T00:00:00Z', NULL
);

INSERT INTO policies (id, version, name, corpus_id, dimensions, judge_config, composite_rule,
                      created_by, created_at, supersedes_version)
VALUES (
  'cr_pol_gtm', 1, 'gtm-relevance', 'cr_corpus_gtm',
  $json$[
  {
    "name": "GTM relevance",
    "scale": { "kind": "integer", "min": 0, "max": 5 },
    "definition": {
      "0": "Off-topic: a reference/data image with no transferable explanatory structure.",
      "1": "Weak: a consumer topic whose structure barely transfers to our product explainers.",
      "2": "Some: a checklist or list structure weakly usable for our content.",
      "3": "Relevant: a process/sequence structure transferable to explaining our products.",
      "4": "Strong: a decision-process, triage or formula structure directly transferable to our product explainers (Corpus Ranker, Loop Closer, Walwarden).",
      "5": "Direct: an explainer technique about our domain usable as-is for social GTM content."
    },
    "weight": 3,
    "judge_instructions": "Score relevance to NonceLogic social GTM: does the explainer technique transfer to explaining our products to a named audience? Topic matters less than transferable structure; r/coolguides finds are rarely about AI, so value the technique."
  },
  {
    "name": "Explanatory technique",
    "scale": { "kind": "integer", "min": 0, "max": 5 },
    "definition": {
      "0": "None: a flat data/reference image, no explanatory structure.",
      "1": "Minimal: a simple labelled reference.",
      "2": "List: an unordered set of items.",
      "3": "Checklist: an ordered set to work through.",
      "4": "Process: a numbered sequence, formula or triage flow (ByteByteGo-style diagrammable).",
      "5": "Decision model: a decision tree or multi-question reasoning process."
    },
    "weight": 2,
    "judge_instructions": "Score the strength and reusability of the explainer craft it demonstrates (the ByteByteGo-style diagram standard Joe set): a decision model or process flow outranks a flat reference."
  },
  {
    "name": "Audience signal",
    "scale": { "kind": "integer", "min": 0, "max": 5 },
    "definition": {
      "0": "No signal.",
      "1": "Low: under ~100 upvotes.",
      "2": "Modest: ~100+ upvotes.",
      "3": "Good: ~500+ upvotes.",
      "4": "High: ~1000+ upvotes.",
      "5": "Very high: ~2000+ upvotes."
    },
    "weight": 1,
    "judge_instructions": "A SECONDARY signal only (weight 1 against relevance weight 3): observed resonance (upvotes). Ranking is by GTM relevance and technique, not popularity."
  },
  {
    "name": "Freshness",
    "scale": { "kind": "integer", "min": 0, "max": 5 },
    "definition": {
      "0": "Unknown: no observation date.",
      "1": "Old: over a year.",
      "2": "Ageing: within a year.",
      "3": "Recent: within ~90 days.",
      "4": "Fresh: within ~30 days.",
      "5": "Current: within ~7 days."
    },
    "weight": 1,
    "judge_instructions": "Score from the latest tracker observation date of the explainer."
  }
]$json$,
  $json${
  "allowed_scorers": [
    { "kind": "program", "identity": "program:gtm-intake-v1" },
    { "kind": "human", "identity": "joe" }
  ],
  "source_blind": false
}$json$,
  $json${
  "method": "weighted_sum",
  "tie_breaks": ["GTM relevance", "Explanatory technique", "Audience signal"]
}$json$,
  'joe', '2026-12-11T00:00:00Z', NULL
);

INSERT INTO schema_migrations (version, name) VALUES (4, 'skills_and_gtm_corpora');
