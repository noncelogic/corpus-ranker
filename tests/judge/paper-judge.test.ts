// paper-judge v2 emits the four v2 dimensions with evidence, and a 5 is rare.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadContracts, schemaUri } from "../../src/contracts/index.ts";
import { judgePaper, paperJudgePrompt, PAPER_JUDGE_IDENTITY } from "../../src/judge/paper-judge.ts";
import { composite } from "../../src/kernel/index.ts";
import { paperRubricV1, paperRubricV2 } from "../../src/import/paper-rubric.ts";
import type { JudgePaper } from "../../src/judge/paper-judge.ts";
import { examplePolicy } from "../kernel/fixtures.ts";

const contracts = loadContracts();
const policy = paperRubricV2({ corpusId: "cr_corpus_papers01", createdBy: "joe", createdAt: "2026-11-08T08:00:00Z" });

const paper = (partial: JudgePaper): JudgePaper => partial;

test("the prompt is the v2 policy anchors and asks for evidence", () => {
  const prompt = paperJudgePrompt(policy);
  for (const dimension of policy.dimensions) {
    assert.ok(prompt.includes(dimension.name), dimension.name);
    assert.ok(prompt.includes(dimension.definition["5"]), `${dimension.name} level 5`);
    assert.ok(prompt.includes(dimension.judge_instructions));
  }
  assert.match(prompt, /evidence/i);
  assert.match(prompt, /A 5 is rare/);
  assert.match(prompt, /agent harnesses/);
  assert.match(prompt, /not source-blind/);
});

test("v2 scores spread, cite evidence, and do not give every paper a 5", () => {
  const samples: JudgePaper[] = [
    paper({
      item_id: "cr_item_mkt",
      title: "Platform overview",
      abstract: "Request a demo. Our platform enables enterprise AI.",
      authors: [],
      venue: "Vendor blog",
      original_id: "cr_orig_mkt1",
    }),
    paper({
      item_id: "cr_item_ctx",
      title: "Context Management for Long-Horizon Agents",
      abstract: "Proposes a hierarchical memory for agent context.",
      authors: ["A. Author"],
      venue: "arXiv",
      original_id: "cr_orig_ctx1",
    }),
    paper({
      item_id: "cr_item_tool",
      title: "Tool use for web agents",
      abstract: "We propose a tool-use method.",
      authors: ["B. Author"],
      venue: "arXiv",
      original_id: "cr_orig_tool1",
    }),
    paper({
      item_id: "cr_item_hi",
      title: "Agent harnesses for tool use and agent evaluation",
      abstract:
        "We propose the first method for agent harnesses, tool use, and agent evaluation. " +
        "The evaluation includes an ablation against a baseline and we release code at github.com/example/harness. " +
        "x".repeat(420),
      authors: ["DeepMind"],
      venue: "NeurIPS",
      original_id: "cr_orig_hi1",
    }),
  ];
  const judged = samples.map((sample) => judgePaper(policy, sample));
  const composites = judged.map((row) => composite(policy, row.dimension_scores));
  const value = (index: number, name: string) => judged[index]!.dimension_scores.find((d) => d.dimension === name)!.value;

  assert.deepEqual(judged[0]!.dimension_scores.map((d) => d.value), [1, 1, 1, 1]);
  assert.equal(composites[0], 14);
  assert.equal(value(1, "Focus fit"), 4);
  assert.ok(value(1, "Focus fit") < 5);
  assert.equal(value(1, "Rigor"), 1);
  assert.equal(value(3, "Focus fit"), 5);
  assert.equal(value(3, "Rigor"), 5);
  assert.equal(value(3, "Source credibility"), 5);
  assert.ok(composites[0]! < composites[1]! && composites[1]! < composites[3]!);
  assert.ok(new Set(composites).size >= 3);
  assert.equal(judged.filter((row) => row.dimension_scores.every((d) => d.value === 5)).length, 1);

  for (const row of judged) {
    assert.equal(row.scorer.identity, PAPER_JUDGE_IDENTITY);
    assert.equal(row.dimension_scores.length, 4);
    for (const dimension of row.dimension_scores) {
      assert.ok(dimension.reason.length > 0);
      assert.equal(dimension.evidence.length, 1);
      assert.match(dimension.evidence[0]!.id, /^cr_orig_/);
      assert.ok(dimension.evidence[0]!.span);
    }
    const event = {
      id: "cr_score_judge01",
      item_id: "cr_item_mkt",
      policy_id: policy.id,
      policy_version: policy.version,
      dimension_scores: row.dimension_scores,
      scorer: row.scorer,
      scored_at: "2026-12-13T00:00:00Z",
      source_blind: false,
      retracted_at: null,
      retracted_by: null,
      retraction_reason: null,
    };
    assert.deepEqual(contracts.registry.validate(event, schemaUri("score-event.schema.json")), []);
  }
});

test("paper-rubric v1 is unchanged and v2 does not replace its dimensions", () => {
  const v1 = paperRubricV1({ corpusId: "cr_corpus_papers01", createdBy: "joe", createdAt: "2026-11-07T08:00:00Z" });
  assert.equal(v1.version, 1);
  assert.equal(v1.supersedes_version, null);
  assert.deepEqual(v1.dimensions.map((d) => d.name), ["Relevance", "Technical Merit"]);
  assert.equal(v1.composite_rule.recency, undefined);
  assert.equal(v1.composite_rule.subject, undefined);
  assert.deepEqual(v1.composite_rule.tie_breaks, ["Relevance", "Technical Merit"]);
  assert.ok(v1.judge_config.allowed_scorers.some((s) => s.identity === PAPER_JUDGE_IDENTITY));
  assert.equal(policy.version, 2);
  assert.equal(policy.supersedes_version, 1);
  assert.deepEqual(policy.dimensions.map((d) => [d.name, d.weight]), [
    ["Focus fit", 5],
    ["Rigor", 4],
    ["Novelty", 3],
    ["Source credibility", 2],
  ]);
  assert.deepEqual(policy.composite_rule.tie_breaks, ["Rigor", "recency"]);
  assert.equal(policy.composite_rule.recency?.half_life_days, 180);
  assert.equal(policy.composite_rule.subject?.mode, "boost");
  assert.ok(policy.judge_config.allowed_scorers.some((s) => s.identity === PAPER_JUDGE_IDENTITY));
  for (const dimension of policy.dimensions) {
    assert.deepEqual(Object.keys(dimension.definition).sort(), ["1", "2", "3", "4", "5"]);
    assert.match(dimension.definition["5"], /Rare/);
  }
  assert.deepEqual(contracts.registry.validate(v1, schemaUri("policy.schema.json")), []);
  assert.deepEqual(contracts.registry.validate(policy, schemaUri("policy.schema.json")), []);
  assert.deepEqual(examplePolicy(2), policy);
  assert.deepEqual(examplePolicy(1).dimensions.map((d) => d.name), ["Relevance", "Technical Merit"]);
});
