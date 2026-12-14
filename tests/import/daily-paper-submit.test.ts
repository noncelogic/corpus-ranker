// The durable daily papers client submits through ingest_paper: it attaches a v2
// score only to items without a live v2 score, declares publication transitions,
// batches, fails closed on a bad bundle hash or an API error, and reports counts.
// The API is a fake fetch, so the unit is the client's decisions, not a live server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { itemIdFor, runDailyPaperSubmit, verifyBundle } from "../../src/import/daily-paper-submit.ts";

const CORPUS = "cr_corpus_papers";
const NEW_PREPRINT = "2612.00001";
const TRANSITION = "2612.00002";
const ALREADY_V2 = "2612.00003";

function bundle(records: unknown[]): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "paper-submit-"));
  mkdirSync(join(dir, "corpus"), { recursive: true });
  const file = "corpus/papers-test.jsonl";
  writeFileSync(join(dir, file), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return { dir, file };
}

const v2Event = {
  id: "cr_score_live_v2",
  policy_version: 2,
  scorer: { identity: "program:paper-judge" },
  retracted_at: null,
  dimension_scores: [{ dimension: "Focus fit", value: 3, evidence: [] }],
};

/** A fake API: explain 404 for the new items, a live v2 for ALREADY_V2; ingest echoes outcomes. */
function fakeApi(): typeof fetch {
  const preId = itemIdFor(CORPUS, NEW_PREPRINT, null);
  const transId = itemIdFor(CORPUS, TRANSITION, { version: "v1" });
  const scoredId = itemIdFor(CORPUS, ALREADY_V2, null);
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (method === "GET" && url.includes("/explain")) {
      if (url.includes(scoredId)) {
        return new Response(JSON.stringify({ item_status: "active", score_events: [v2Event], evidence_state: [] }), { status: 200 });
      }
      if (url.includes(preId) || url.includes(transId)) return new Response(JSON.stringify({ error: "item_not_found" }), { status: 404 });
      return new Response(JSON.stringify({ error: "item_not_found" }), { status: 404 });
    }
    if (method === "POST" && url.includes("/papers")) {
      const body = JSON.parse(String(init?.body)) as { papers: { arxiv_id: string; publication?: unknown; score?: unknown }[] };
      const results = body.papers.map((p) => ({
        arxiv_id: p.arxiv_id,
        outcome: p.arxiv_id === ALREADY_V2 ? "unchanged" : "created",
        item_id: itemIdFor(CORPUS, p.arxiv_id, p.publication ? { version: "v1" } : null),
        original_id: "cr_orig_x",
        original_created: p.arxiv_id !== ALREADY_V2,
        submitted_by: "juno",
        score_event_id: p.score ? "cr_score_new" : null,
        error: null,
      }));
      return new Response(JSON.stringify({ results }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: "unexpected" }), { status: 500 });
  }) as unknown as typeof fetch;
}

const config = (dir: string, file: string) => ({
  apiUrl: "http://ranker.test",
  apiKey: "test-key",
  corpusId: CORPUS,
  bundleDir: dir,
  files: [file],
  scoredAt: "2026-12-14T00:00:00.000Z",
  dryRun: false,
  batchSize: 100,
});

test("the client scores only unscored items, declares transitions, and reports counts", async () => {
  const { dir, file } = bundle([
    { arxiv_id: NEW_PREPRINT, title: "New preprint", authors: ["A"], abstract: "agent harness memory management experiment ablation baseline", sources: ["arxiv-listing"], published: false },
    { arxiv_id: TRANSITION, title: "Published version", authors: ["B"], abstract: "tool use agents", sources: ["arxiv-listing"], published: true, version: "v1", journal_ref: "NeurIPS 2026", supersedes: TRANSITION },
    { arxiv_id: ALREADY_V2, title: "Already scored", authors: ["C"], abstract: "context window", sources: ["hf-papers"], published: false },
  ]);
  try {
    const lines: string[] = [];
    const counts = await runDailyPaperSubmit(config(dir, file), { fetch: fakeApi(), log: (l) => lines.push(l) });
    assert.equal(counts.records, 3);
    assert.equal(counts.created, 2);
    assert.equal(counts.unchanged, 1);
    assert.equal(counts.scored, 2, "only the two unscored items get a v2 score");
    assert.equal(counts.transitions, 1);
    assert.equal(counts.rejected, 0);
    assert.equal(counts.errors, 0);
    const final = JSON.parse(lines.at(-1)!);
    assert.equal(final.event, "counts");
    assert.equal(final.created, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the client fails closed when the ingest API errors (watermark must not advance)", async () => {
  const { dir, file } = bundle([{ arxiv_id: NEW_PREPRINT, title: "New preprint", sources: ["arxiv-listing"], published: false }]);
  const failing: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if ((init?.method ?? "GET") === "GET" && url.includes("/explain")) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify({ error: "internal" }), { status: 500 });
  }) as unknown as typeof fetch;
  try {
    await assert.rejects(runDailyPaperSubmit(config(dir, file), { fetch: failing, log: () => {} }), /ingest_paper returned 500/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verifyBundle fails closed on a hash mismatch", () => {
  const { dir } = bundle([{ arxiv_id: NEW_PREPRINT, title: "x", published: false }]);
  const tar = join(dir, "corpus", "papers-test.jsonl"); // any file as a stand-in artifact
  try {
    assert.throws(() => verifyBundle(tar, "0".repeat(64)), /sha256 mismatch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
