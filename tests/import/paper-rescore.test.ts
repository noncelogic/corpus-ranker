// The rescore job publishes paper-rubric v2 without touching v1, posts scores
// through the API, skips work already scored at the same scored_at, and can
// resume after a failed item.
import { after, before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { paperRubricV1 } from "../../src/import/paper-rubric.ts";
import { runPaperRescore, type RescoreCursor } from "../../src/import/paper-rescore.ts";
import { createServer, loadConfig } from "../../src/server.ts";
import { pgClient, type Db } from "../../src/db/client.ts";
import { freshDatabase, type FreshDb } from "../schema/fresh-db.ts";
import { removePsqlFromPath } from "../db/no-psql.ts";

const CORPUS = "cr_corpus_papers";
const NOW = "2026-12-13T00:00:00.000Z";
const SCORED_AT = "2026-12-01T00:00:00Z";
const KEY = "rescore-test-key-local-only";
const SERVICE = { user: "ranker_svc", password: "svc-local-only" };

let db: FreshDb;
let app: Db;
let base: string;
const cleanups: (() => unknown)[] = [];
after(async () => {
  for (const fn of cleanups.reverse()) await fn();
});

const q = (v: unknown) => `'${(typeof v === "string" ? v : JSON.stringify(v)).replace(/'/g, "''")}'`;

before(async () => {
  db = await freshDatabase({ after: (fn: () => unknown) => void cleanups.push(fn) } as unknown as TestContext);
  const v1 = paperRubricV1({ corpusId: CORPUS, createdBy: "joe", createdAt: "2026-11-07T08:00:00Z" });
  db.psql(`
    insert into corpora (id, name, description, taxonomy_id, status)
      values ('${CORPUS}', 'papers', 'Applied AI research papers', 'cr_tax_papers1', 'active');
    insert into policies (id, version, name, corpus_id, dimensions, judge_config, composite_rule, created_by, created_at, supersedes_version)
      values (${q(v1.id)}, 1, ${q(v1.name)}, ${q(CORPUS)}, ${q(v1.dimensions)}, ${q(v1.judge_config)},
              ${q(v1.composite_rule)}, ${q(v1.created_by)}, ${q(v1.created_at)}, null);
    insert into items (id, corpus_id, item_type, title, canonical_fields, status) values
      ('cr_item_a', '${CORPUS}', 'paper', 'Platform overview', ${q({ abstract: "Request a demo. Our platform enables enterprise AI.", venue: "Vendor blog" })}, 'active'),
      ('cr_item_b', '${CORPUS}', 'paper', 'Context Management for Long-Horizon Agents', ${q({ abstract: "Proposes a hierarchical memory for agent context.", authors: ["A. Author"], venue: "arXiv" })}, 'active'),
      ('cr_item_c', '${CORPUS}', 'paper', 'Tool use for web agents', ${q({ abstract: "We propose a tool-use method.", authors: ["B. Author"], venue: "arXiv" })}, 'active');
    insert into score_events (id, item_id, policy_id, policy_version, dimension_scores, scorer, scored_at, source_blind)
      values ('cr_score_v1a', 'cr_item_a', 'cr_pol_paper', 1,
              ${q([{ dimension: "Relevance", value: 5, reason: "saturated", evidence: [] }, { dimension: "Technical Merit", value: 5, reason: "saturated", evidence: [] }])},
              '{"identity":"joe"}', '2026-10-01T00:00:00Z', false);
  `);
  db.psql(`CREATE ROLE ${SERVICE.user} LOGIN PASSWORD '${SERVICE.password}' IN ROLE ranker_app`);
  removePsqlFromPath();
  app = pgClient(db.databaseUrl(SERVICE));
  cleanups.push(() => app.end());
  const server = createServer(
    { ...loadConfig({ RANKER_DATABASE_URL: db.databaseUrl(SERVICE) }), apiKeys: new Map([["joe", KEY]]) },
    { now: () => new Date(NOW) },
  );
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  cleanups.push(() => new Promise((ok) => server.close(ok)));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, { timeout: 600_000 });

const v1Text = () => db.psql("select dimensions::text || judge_config::text || composite_rule::text from policies where id = 'cr_pol_paper' and version = 1");

function postScore(body: unknown): Promise<{ status: number; body: unknown }> {
  return fetch(`${base}/v1/scores`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
    body: JSON.stringify(body),
  }).then(async (res) => ({ status: res.status, body: await res.json() }));
}

test("dry-run prints a spread and writes nothing; the live run is idempotent and resumable", { timeout: 60_000 }, async () => {
  const before = v1Text();
  const logs: string[] = [];
  const dry = await runPaperRescore(
    { corpusId: CORPUS, dryRun: true, batchSize: 25, sampleSize: 40 },
    { db: app, now: () => new Date(NOW), log: (line) => logs.push(line) },
  );
  assert.equal(dry.posted, 0);
  assert.equal(dry.sample, 3);
  assert.match(dry.distribution, /wrote=0/);
  assert.match(dry.distribution, /Focus fit {2}1:1/);
  assert.doesNotMatch(dry.distribution, /Focus fit {2}1:0 2:0 3:0 4:0 5:3/);
  assert.equal(db.psql("select count(*) from policies where id = 'cr_pol_paper' and version = 2"), "0");
  assert.equal(v1Text(), before);

  const held: { cursor: RescoreCursor | null } = { cursor: null };
  let attempts = 0;
  await assert.rejects(
    () => runPaperRescore(
      { corpusId: CORPUS, dryRun: false, batchSize: 1, sampleSize: 40, scoredAt: SCORED_AT },
      {
        db: app,
        now: () => new Date(NOW),
        log: () => {},
        readCursor: async () => held.cursor,
        writeCursor: async (next) => { held.cursor = next; },
        postScore: async (body) => {
          attempts += 1;
          if (attempts === 2) throw new Error("stop after the first score");
          return postScore(body);
        },
      },
    ),
    /stop after the first score/,
  );
  assert.equal(held.cursor?.scored_at, SCORED_AT);
  assert.equal(held.cursor?.after_id, "cr_item_a");
  assert.equal(db.psql("select count(*) from score_events where policy_version = 2"), "1");
  assert.equal(v1Text(), before);

  const resumed = await runPaperRescore(
    { corpusId: CORPUS, dryRun: false, batchSize: 1, sampleSize: 40, scoredAt: SCORED_AT },
    {
      db: app,
      now: () => new Date(NOW),
      log: () => {},
      readCursor: async () => held.cursor,
      writeCursor: async (next) => { held.cursor = next; },
      postScore,
    },
  );
  assert.equal(resumed.posted, 2);
  assert.equal(resumed.skipped, 0);
  assert.equal(db.psql("select count(*) from score_events where policy_version = 2"), "3");
  assert.equal(v1Text(), before);

  const again = await runPaperRescore(
    { corpusId: CORPUS, dryRun: false, batchSize: 10, sampleSize: 40, scoredAt: SCORED_AT },
    { db: app, now: () => new Date(NOW), log: () => {}, postScore },
  );
  assert.equal(again.posted, 0);
  assert.equal(again.skipped, 3);
  assert.equal(db.psql("select count(*) from score_events where policy_version = 2"), "3");

  const top = await fetch(`${base}/v1/top-n`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ corpus_id: CORPUS, policy_name: "paper-rubric", query: { subject: "context management" }, n: 10 }),
  });
  assert.equal(top.status, 200);
  const body = (await top.json()) as { policy_version: number; entries: { dimension_values: Record<string, number> }[] };
  assert.equal(body.policy_version, 2);
  assert.equal(body.entries.length, 3);
  for (const entry of body.entries) {
    assert.equal(entry.dimension_values.Relevance, undefined);
    assert.equal(typeof entry.dimension_values["Focus fit"], "number");
  }
  const composites = new Set(body.entries.map((entry) => JSON.stringify(entry.dimension_values)));
  assert.ok(composites.size >= 2, "v2 dimension values are not one saturated tuple");
});
