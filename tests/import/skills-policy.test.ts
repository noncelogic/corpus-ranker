// CRANK-382 unit: the skills-fit and gtm-relevance policies match the contract,
// and the deterministic intake scorers map a record's evidence to explainable
// dimension scores. Pure functions, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadContracts, schemaUri } from "../../src/contracts/index.ts";
import { composite } from "../../src/kernel/index.ts";
import {
  gtmRelevanceV1,
  parseCount,
  scoreExplainer,
  scoreSkill,
  skillsFitV1,
  type ExplainerRecord,
  type SkillRecord,
} from "../../src/import/skills-policy.ts";

const contracts = loadContracts();
const NOW = Date.parse("2026-12-11T12:00:00Z");
const EV = [{ id: "cr_orig_abc" }];
const opts = { createdBy: "joe", createdAt: "2026-12-11T00:00:00Z" };

const skill = (over: Partial<SkillRecord>): SkillRecord => ({
  record_kind: "tracker_repo",
  identity_key: "https://github.com/o/r",
  title: "o/r",
  intake_source: "tracker_scan",
  status: "seen",
  observed_at: "2026-12-11T00:00:00Z",
  ...over,
});

test("skills-fit v1 and gtm-relevance v1 are valid policies with the declared shape", () => {
  const s = skillsFitV1(opts);
  const g = gtmRelevanceV1(opts);
  assert.deepEqual(contracts.registry.validate(s, schemaUri("policy.schema.json")), []);
  assert.deepEqual(contracts.registry.validate(g, schemaUri("policy.schema.json")), []);
  assert.deepEqual(s.dimensions.map((d) => d.name), ["Gap fit", "Artefact quality & traction", "Freshness & maintenance", "Provenance", "Safety-validity flag"]);
  assert.deepEqual(s.dimensions.map((d) => d.weight), [3, 2, 1, 1, 1]);
  assert.equal(s.composite_rule.method, "weighted_sum");
  assert.deepEqual(g.dimensions.map((d) => d.name), ["GTM relevance", "Explanatory technique", "Audience signal", "Freshness"]);
  assert.deepEqual(g.dimensions.map((d) => d.weight), [3, 2, 1, 1]);
  // The flag dimension can subtract.
  assert.deepEqual(s.dimensions.find((d) => d.name === "Safety-validity flag")!.scale, { kind: "integer", min: -4, max: 0 });
});

test("parseCount reads K/M and punctuated counts", () => {
  assert.equal(parseCount("1.5K"), 1500);
  assert.equal(parseCount("2,000+"), 2000);
  assert.equal(parseCount(838), 838);
  assert.equal(parseCount(null), 0);
  assert.equal(parseCount("none"), 0);
});

test("a gap-filling promote candidate outscores an unvetted tracker repo", () => {
  const policy = skillsFitV1(opts);
  const gapFiller = scoreSkill(skill({
    record_kind: "x_candidate", intake_source: "x_bookmarks", status: "candidate",
    x: { likes: 4034, reposts: 376, replies: 81, author: "1", post_created_at: "2026-10-19T10:15:00Z", x_url: "https://x.com/i/status/1" },
    curation: { verdict: "promote", fills_gap: "security-audit" },
  }), EV, NOW);
  const seenRepo = scoreSkill(skill({
    github: { found: true, stars: 128141, forks: 10, license: "MIT", archived: false, pushed_at: "2026-12-10T00:00:00Z", is_fork: false },
  }), EV, NOW);
  const gapValue = gapFiller.find((d) => d.dimension === "Gap fit")!.value;
  assert.equal(gapValue, 5, "fills a named gap");
  assert.equal(seenRepo.find((d) => d.dimension === "Gap fit")!.value, 1, "tracker-seen is not a vetted candidate");
  assert.ok(composite(policy, gapFiller) > composite(policy, seenRepo), "the gap filler ranks above a viral but unvetted repo");
  // Every dimension carries a non-empty reason (explainability).
  for (const d of [...gapFiller, ...seenRepo]) assert.ok(d.reason.length > 0, `${d.dimension} has a reason`);
});

test("a false positive and a dead repo are flagged and sink", () => {
  const policy = skillsFitV1(opts);
  const falsePositive = scoreSkill(skill({
    record_kind: "x_candidate", intake_source: "x_bookmarks", status: "candidate",
    x: { likes: 4270, author: "1", post_created_at: "2026-10-26T00:00:00Z", x_url: "https://x.com/i/status/2" },
    curation: { verdict: "false_positive", non_skill: true },
  }), EV, NOW);
  assert.equal(falsePositive.find((d) => d.dimension === "Gap fit")!.value, 0);
  assert.equal(falsePositive.find((d) => d.dimension === "Safety-validity flag")!.value, -3);

  const dead = scoreSkill(skill({ github: { found: false } }), EV, NOW);
  assert.equal(dead.find((d) => d.dimension === "Artefact quality & traction")!.value, 0);
  assert.equal(dead.find((d) => d.dimension === "Freshness & maintenance")!.value, 0);
  assert.equal(dead.find((d) => d.dimension === "Safety-validity flag")!.value, -2);

  const mirror = scoreSkill(skill({ github: { found: true, stars: 100, license: "MIT", pushed_at: "2026-12-11T00:00:00Z" }, duplicate_of: "obra/superpowers" }), EV, NOW);
  assert.equal(mirror.find((d) => d.dimension === "Safety-validity flag")!.value, -2);
  // Gap 0 + flag -3 sink it far below a gap-filler (~30), even with viral engagement.
  const gapFiller = scoreSkill(skill({ record_kind: "x_candidate", intake_source: "x_bookmarks", status: "candidate", x: { likes: 4034, author: "1", post_created_at: "2026-10-19T00:00:00Z", x_url: "https://x.com/i/status/1" }, curation: { verdict: "promote", fills_gap: "security-audit" } }), EV, NOW);
  assert.ok(composite(policy, falsePositive) < composite(policy, gapFiller) - 10);
});

test("explainers are ranked by technique and relevance, not popularity", () => {
  const policy = gtmRelevanceV1(opts);
  const base = (over: Partial<ExplainerRecord>): ExplainerRecord => ({
    identity_key: "e", title: "t", source: "r/coolguides", technique: "", observations: [{ date: "2026-12-10", upvotes: 100 }], observed_at: "2026-12-10T00:00:00Z", ...over,
  });
  const decision = scoreExplainer(base({ technique: "nine-question decision process", observations: [{ date: "2026-12-09", upvotes: "1.6K" }] }), EV, NOW);
  const popularChecklist = scoreExplainer(base({ technique: "pre-marriage checklist", observations: [{ date: "2026-12-08", upvotes: "2.8K" }] }), EV, NOW);
  const excluded = scoreExplainer(base({ technique: "mostly reference; excluded as explainer model in a later run", excluded: true, observations: [{ date: "2026-12-08", upvotes: "1.1K" }] }), EV, NOW);
  assert.equal(decision.find((d) => d.dimension === "Explanatory technique")!.value, 5);
  assert.equal(decision.find((d) => d.dimension === "GTM relevance")!.value, 4);
  // The decision model outranks the higher-upvote checklist (popularity is secondary).
  assert.ok(composite(policy, decision) > composite(policy, popularChecklist));
  // The excluded reference image sinks.
  assert.equal(excluded.find((d) => d.dimension === "GTM relevance")!.value, 1);
  assert.ok(composite(policy, excluded) < composite(policy, popularChecklist));
});
