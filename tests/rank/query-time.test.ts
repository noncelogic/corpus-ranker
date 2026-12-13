// Query-time subject and recency. v1 records the subject and does not apply it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { paperRubricV1, paperRubricV2 } from "../../src/import/paper-rubric.ts";
import type { ScoreEvent } from "../../src/kernel/index.ts";
import { rankScores, type RankItemFacts } from "../../src/rank/ranked-view.ts";

const NOW = "2026-12-13T00:00:00.000Z";
const CORPUS = "cr_corpus_papers01";
const v2 = paperRubricV2({ corpusId: CORPUS, createdBy: "joe", createdAt: "2026-11-08T08:00:00Z" });

function event(id: string, item: string, scores: [string, number][], scoredAt = NOW): ScoreEvent {
  return {
    id,
    item_id: item,
    policy_id: v2.id,
    policy_version: v2.version,
    dimension_scores: scores.map(([dimension, value]) => ({ dimension, value, reason: "r", evidence: [] })),
    scorer: { identity: "joe" },
    scored_at: scoredAt,
    source_blind: false,
    retracted_at: null,
    retracted_by: null,
    retraction_reason: null,
  };
}

const ALL3: [string, number][] = [
  ["Focus fit", 3],
  ["Rigor", 3],
  ["Novelty", 3],
  ["Source credibility", 3],
];

test("recency decay at query time ranks a newer paper above an older paper with the same score", () => {
  const olderAt = new Date(Date.parse(NOW) - 180 * 86_400_000).toISOString();
  const facts = new Map<string, RankItemFacts>([
    ["cr_item_new", { published: NOW, subject_text: "context management for agents" }],
    ["cr_item_old", { published: olderAt, subject_text: "context management for agents" }],
  ]);
  const ranked = rankScores(
    v2,
    [event("cr_score_old", "cr_item_old", ALL3), event("cr_score_new", "cr_item_new", ALL3)],
    () => true,
    { corpus_id: CORPUS, query: { subject: "unrelated subject xyz" }, now: NOW, itemFacts: (id) => facts.get(id) },
  );
  // Raw composite is 42. No subject match, so no bonus. The older paper is one half-life down.
  assert.deepEqual(ranked.map((row) => [row.item_id, row.composite]), [
    ["cr_item_new", 42],
    ["cr_item_old", 21],
  ]);
});

test("subject boost lifts a matching paper and subject filter drops the rest", () => {
  const lowMatch: [string, number][] = [
    ["Focus fit", 4],
    ["Rigor", 1],
    ["Novelty", 1],
    ["Source credibility", 1],
  ];
  const highMiss: [string, number][] = [
    ["Focus fit", 1],
    ["Rigor", 5],
    ["Novelty", 1],
    ["Source credibility", 1],
  ];
  const facts = new Map<string, RankItemFacts>([
    ["cr_item_fit", { published: NOW, subject_text: "context management and memory" }],
    ["cr_item_miss", { published: NOW, subject_text: "satellite imagery" }],
  ]);
  const scores = [
    event("cr_score_fit", "cr_item_fit", lowMatch),
    event("cr_score_miss", "cr_item_miss", highMiss),
  ];
  const boosted = rankScores(v2, scores, () => true, {
    corpus_id: CORPUS,
    query: { subject: "context management" },
    now: NOW,
    itemFacts: (id) => facts.get(id),
  });
  // 29 + bonus 8 = 37, ahead of the unmatched 30. Decay is 1 because both are published now.
  assert.deepEqual(boosted.map((row) => [row.item_id, row.composite]), [
    ["cr_item_fit", 37],
    ["cr_item_miss", 30],
  ]);

  const filtering = {
    ...v2,
    composite_rule: { ...v2.composite_rule, subject: { mode: "filter" as const } },
  };
  const filtered = rankScores(filtering, scores, () => true, {
    corpus_id: CORPUS,
    query: { subject: "context management" },
    now: NOW,
    itemFacts: (id) => facts.get(id),
  });
  assert.deepEqual(filtered.map((row) => row.item_id), ["cr_item_fit"]);
});

test("equal composites break on rigor, then on recency", () => {
  // Rigor's weight is zero here so it breaks ties without changing the composite.
  const policy = {
    ...v2,
    dimensions: v2.dimensions.map((d) => ({ ...d, weight: d.name === "Rigor" ? 0 : d.weight })),
    composite_rule: { method: "weighted_sum" as const, tie_breaks: ["Rigor", "recency"] },
  };
  const dims: [string, number][] = [
    ["Focus fit", 3],
    ["Rigor", 3],
    ["Novelty", 3],
    ["Source credibility", 3],
  ];
  const newer = "2026-12-01T00:00:00.000Z";
  const older = "2026-06-01T00:00:00.000Z";
  const facts = new Map<string, RankItemFacts>([
    ["cr_item_new", { published: newer }],
    ["cr_item_old", { published: older }],
    ["cr_item_rigor", { published: older }],
  ]);
  const ranked = rankScores(
    policy,
    [
      event("cr_score_old", "cr_item_old", dims, older),
      event("cr_score_new", "cr_item_new", dims, newer),
      event("cr_score_rigor", "cr_item_rigor", dims.map(([name, value]) => [name, name === "Rigor" ? 5 : value])),
    ],
    () => true,
    { corpus_id: CORPUS, now: NOW, itemFacts: (id) => facts.get(id) },
  );
  assert.deepEqual(ranked.map((row) => row.item_id), ["cr_item_rigor", "cr_item_new", "cr_item_old"]);
  assert.equal(ranked[0]!.composite, ranked[1]!.composite);
  assert.equal(ranked[1]!.composite, ranked[2]!.composite);
});

test("paper-rubric v1 does not apply the subject or decay", () => {
  const v1 = paperRubricV1({ corpusId: CORPUS, createdBy: "joe", createdAt: "2026-11-07T08:00:00Z" });
  const dims = (rel: number, merit: number): ScoreEvent["dimension_scores"] => [
    { dimension: "Relevance", value: rel, reason: "r", evidence: [] },
    { dimension: "Technical Merit", value: merit, reason: "r", evidence: [] },
  ];
  const score = (id: string, item: string, rel: number, merit: number): ScoreEvent => ({
    id,
    item_id: item,
    policy_id: v1.id,
    policy_version: 1,
    dimension_scores: dims(rel, merit),
    scorer: { identity: "joe" },
    scored_at: "2020-01-01T00:00:00Z",
    source_blind: false,
    retracted_at: null,
    retracted_by: null,
    retraction_reason: null,
  });
  const facts = new Map<string, RankItemFacts>([
    ["cr_item_low", { published: NOW, subject_text: "context management" }],
    ["cr_item_high", { published: "2020-01-01T00:00:00Z", subject_text: "unrelated" }],
  ]);
  const ranked = rankScores(
    v1,
    [score("cr_score_low", "cr_item_low", 1, 1), score("cr_score_high", "cr_item_high", 5, 5)],
    () => true,
    { corpus_id: CORPUS, query: { subject: "context management" }, now: NOW, itemFacts: (id) => facts.get(id) },
  );
  assert.deepEqual(ranked.map((row) => [row.item_id, row.composite]), [
    ["cr_item_high", 10],
    ["cr_item_low", 2],
  ]);
});
