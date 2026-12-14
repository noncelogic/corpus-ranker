// ingest_paper: an authenticated caller creates or updates paper Items.
// Identity matches the JSONL importer (normalised arXiv id, same item id).
// The Original records the API key's principal. A paper with no score is
// stored unscored and does not appear in top-n; a score the policy allows is
// appended, and an identical score is not appended twice. A rejected score
// writes nothing for that paper.
import { after, before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { loadContracts, openapiUri } from "../../src/contracts/index.ts";
import { shortId } from "../../src/import/jsonl-importer.ts";
import { paperRubricV1 } from "../../src/import/paper-rubric.ts";
import { createServer, loadConfig } from "../../src/server.ts";
import { freshDatabase, type FreshDb } from "../schema/fresh-db.ts";
import { removePsqlFromPath } from "../db/no-psql.ts";

const CORPUS = "cr_corpus_papers01";
const OTHER = "cr_corpus_other01";
const SERVICE = { user: "ranker_svc", password: "svc-local-only" };
const JUNO = "juno-ingest-test-key";
const HARNESS = "harness-ingest-test-key";
const NOW = "2026-11-16T09:00:00.000Z";
const contracts = loadContracts();
const RESPONSE = `${openapiUri()}#/components/schemas/IngestPapersResponse`;
const ERROR = `${openapiUri()}#/components/schemas/Error`;

let db: FreshDb;
let base: string;
const cleanups: (() => unknown)[] = [];
after(async () => {
  for (const fn of cleanups.reverse()) await fn();
});

const q = (v: unknown) => `'${(typeof v === "string" ? v : JSON.stringify(v)).replace(/'/g, "''")}'`;

before(
  async () => {
    db = await freshDatabase({ after: (fn: () => unknown) => void cleanups.push(fn) } as unknown as TestContext, { minio: true });
    const paper = paperRubricV1({ corpusId: CORPUS, createdBy: "joe", createdAt: "2026-11-01T00:00:00.000Z" });
    const other = {
      ...paperRubricV1({ corpusId: OTHER, createdBy: "joe", createdAt: "2026-11-01T00:00:00.000Z" }),
      id: "cr_pol_other",
      name: "other-rubric",
      corpus_id: OTHER,
    };
    const insertPolicy = (p: typeof paper) =>
      `insert into policies (id, version, name, corpus_id, dimensions, judge_config, composite_rule, created_by)
         values (${q(p.id)}, ${p.version}, ${q(p.name)}, ${q(p.corpus_id)}, ${q(p.dimensions)}, ${q(p.judge_config)},
                 ${q(p.composite_rule)}, ${q(p.created_by)});`;
    db.psql(`
      insert into corpora (id, name, description, taxonomy_id, status) values
        ('${CORPUS}', 'papers', 'AI papers', 'cr_tax_papers1', 'active'),
        ('${OTHER}', 'other', 'Not papers', 'cr_tax_other1', 'active');
      ${insertPolicy(paper)}
      ${insertPolicy(other)}
    `);
    db.psql(`CREATE ROLE ${SERVICE.user} LOGIN PASSWORD '${SERVICE.password}' IN ROLE ranker_app`);
    removePsqlFromPath();
    const config = {
      ...loadConfig({ RANKER_S3_ENDPOINT: db.minioEndpoint, RANKER_DATABASE_URL: db.databaseUrl(SERVICE) }),
      apiKeys: new Map([["juno", JUNO], ["harness", HARNESS]]),
    };
    const server = createServer(config, { now: () => new Date(NOW) });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    cleanups.push(() => new Promise((ok) => server.close(ok)));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  },
  { timeout: 600_000 },
);

function paper(over: Record<string, unknown> = {}) {
  return {
    arxiv_id: "2611.01234",
    title: "Context Management for Long-Horizon Agents",
    authors: ["A. Author", "B. Author"],
    abstract: "Proposes a hierarchical memory for agent context.",
    venue: "arXiv",
    published: "2026-11-03",
    categories: ["cs.AI"],
    url: "https://arxiv.org/abs/2611.01234",
    doi: "10.48550/arXiv.2611.01234",
    source: { source_kind: "api", source: "agent:research-digest" },
    ...over,
  };
}

function score(over: Record<string, unknown> = {}) {
  return {
    policy_id: "cr_pol_paper",
    policy_version: 1,
    dimension_scores: [
      { dimension: "Relevance", value: 5, reason: "Directly on agent context.", evidence: [] },
      { dimension: "Technical Merit", value: 4, reason: "Careful ablations.", evidence: [] },
    ],
    scorer: { identity: "program:paper-judge", model: "claude-opus-5-5" },
    source_blind: false,
    scored_at: "2026-11-15T00:00:00.000Z",
    ...over,
  };
}

async function ingest(body: unknown, corpus = CORPUS, key = JUNO): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/v1/corpora/${corpus}/papers`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const itemsFor = (arxiv: string) => db.psql(`select count(*) from items where identity_keys->>'arxiv_id' = '${arxiv}'`);

test("a paper is created under the importer's item id and recorded as the caller's principal", async () => {
  const arxiv = "2611.01234";
  const res = await ingest({ papers: [paper({ score: score() })] });
  assert.equal(res.status, 200);
  assert.deepEqual(contracts.registry.validate(res.body, RESPONSE), []);
  const [row] = res.body.results;
  const itemId = shortId("cr_item_", CORPUS, arxiv);
  assert.equal(row.outcome, "created");
  assert.equal(row.arxiv_id, arxiv);
  assert.equal(row.item_id, itemId);
  assert.equal(row.submitted_by, "juno");
  assert.equal(row.original_created, true);
  assert.equal(typeof row.score_event_id, "string");
  assert.equal(row.error, null);

  const stored = db.psql(
    `select title || '|' || (identity_keys->>'arxiv_id') || '|' || (identity_keys->>'doi') || '|' || (canonical_fields->>'venue')
       from items where id = '${itemId}'`,
  );
  assert.equal(stored, "Context Management for Long-Horizon Agents|2611.01234|10.48550/arXiv.2611.01234|arXiv");
  const recordedBy = db.psql(`select source->>'recorded_by' || '|' || (raw_metadata->>'submitted_by') from originals where id = '${row.original_id}'`);
  assert.equal(recordedBy, "juno|juno");
  const evidence = db.psql(`select dimension_scores->0->'evidence'->0->>'id' from score_events where id = '${row.score_event_id}'`);
  assert.equal(evidence, row.original_id, "empty evidence is the stored Original");

  // The same submission again, even with a version suffix or an arXiv URL, is the same Item and the same score.
  const again = await ingest({ papers: [paper({ arxiv_id: "https://arxiv.org/abs/2611.01234v2", score: score() })] });
  assert.equal(again.status, 200);
  assert.equal(again.body.results[0].outcome, "unchanged");
  assert.equal(again.body.results[0].item_id, itemId);
  assert.equal(again.body.results[0].original_created, false);
  assert.equal(again.body.results[0].score_event_id, row.score_event_id);
  assert.equal(itemsFor(arxiv), "1");
  assert.equal(db.psql(`select count(*) from score_events where item_id = '${itemId}'`), "1");

  // A different principal's submission is a new Original on the same Item.
  const harness = await ingest({ papers: [paper()] }, CORPUS, HARNESS);
  assert.equal(harness.body.results[0].outcome, "updated");
  assert.equal(harness.body.results[0].item_id, itemId);
  assert.equal(harness.body.results[0].submitted_by, "harness");
  assert.equal(harness.body.results[0].original_created, true);
  assert.equal(db.psql(`select source->>'recorded_by' from originals where id = '${harness.body.results[0].original_id}'`), "harness");
  assert.equal(db.psql(`select count(*) from item_originals where item_id = '${itemId}'`), "2");

  // A new title updates the Item and keeps the id.
  const retitled = await ingest({ papers: [paper({ title: "Context Management, revised" })] });
  assert.equal(retitled.body.results[0].outcome, "updated");
  assert.equal(retitled.body.results[0].item_id, itemId);
  assert.equal(db.psql(`select title from items where id = '${itemId}'`), "Context Management, revised");
});

test("an unscored paper stays out of top-n, and a later allowed score is what ranks", async () => {
  const unscored = "2611.22222";
  const scored = "2611.33333";
  const batch = await ingest({
    papers: [
      paper({ arxiv_id: unscored, title: "Unscored survey", url: `https://arxiv.org/abs/${unscored}`, doi: undefined }),
      paper({
        arxiv_id: scored,
        title: "Scored paper",
        url: `https://arxiv.org/abs/${scored}`,
        score: score({ scored_at: "2026-11-10T00:00:00.000Z" }),
      }),
    ],
  });
  assert.equal(batch.status, 200);
  assert.deepEqual(batch.body.results.map((r: { outcome: string; score_event_id: string | null }) => [r.outcome, r.score_event_id !== null]), [
    ["created", false],
    ["created", true],
  ]);

  const top = await fetch(`${base}/v1/top-n`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${JUNO}` },
    body: JSON.stringify({ corpus_id: CORPUS, policy_name: "paper-rubric", query: { subject: "agents" }, n: 10 }),
  });
  assert.equal(top.status, 200);
  const view = (await top.json()) as { entries: { item_id: string; composite: number }[] };
  const unscoredId = shortId("cr_item_", CORPUS, unscored);
  const scoredId = shortId("cr_item_", CORPUS, scored);
  assert.equal(view.entries.some((e) => e.item_id === unscoredId), false);
  const hit = view.entries.find((e) => e.item_id === scoredId);
  assert.ok(hit, "the scored paper is ranked");
  assert.equal(hit.composite, 9);

  // A different score appends. Top-n uses the later one. The unscored paper still does not appear.
  const revised = await ingest({
    papers: [paper({
      arxiv_id: scored,
      title: "Scored paper",
      url: `https://arxiv.org/abs/${scored}`,
      score: score({
        scored_at: "2026-11-16T00:00:00.000Z",
        dimension_scores: [
          { dimension: "Relevance", value: 5, reason: "Still on point.", evidence: [] },
          { dimension: "Technical Merit", value: 5, reason: "Now excellent.", evidence: [] },
        ],
      }),
    })],
  });
  assert.equal(revised.body.results[0].outcome, "updated");
  assert.notEqual(revised.body.results[0].score_event_id, batch.body.results[1].score_event_id);
  assert.equal(db.psql(`select count(*) from score_events where item_id = '${scoredId}'`), "2");

  const again = await fetch(`${base}/v1/top-n`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${JUNO}` },
    body: JSON.stringify({ corpus_id: CORPUS, policy_name: "paper-rubric", query: { subject: "agents" }, n: 10 }),
  });
  const view2 = (await again.json()) as { entries: { item_id: string; composite: number }[] };
  assert.equal(view2.entries.find((e) => e.item_id === scoredId)?.composite, 10);
  assert.equal(view2.entries.some((e) => e.item_id === unscoredId), false);
});

test("a rejected score, a bad arXiv id, or an inactive item writes nothing for that paper", async () => {
  const before = db.psql("select count(*) from items");
  const denied = await ingest({
    papers: [paper({
      arxiv_id: "2611.44444",
      title: "Denied score",
      url: "https://arxiv.org/abs/2611.44444",
      score: score({ scorer: { identity: "agent:not-a-judge" } }),
    })],
  });
  assert.equal(denied.status, 200);
  assert.equal(denied.body.results[0].outcome, "rejected");
  assert.equal(denied.body.results[0].error.error, "scorer_not_allowed");
  assert.equal(itemsFor("2611.44444"), "0");

  const future = await ingest({
    papers: [paper({
      arxiv_id: "2611.44445",
      title: "Future score",
      url: "https://arxiv.org/abs/2611.44445",
      score: score({ scored_at: "2026-12-01T00:00:00.000Z" }),
    })],
  });
  assert.equal(future.body.results[0].outcome, "rejected");
  assert.equal(future.body.results[0].error.error, "invalid_request");
  assert.equal(itemsFor("2611.44445"), "0");

  const mismatch = await ingest({
    papers: [paper({
      arxiv_id: "2611.44446",
      title: "Wrong corpus policy",
      url: "https://arxiv.org/abs/2611.44446",
      score: score({ policy_id: "cr_pol_other" }),
    })],
  });
  assert.equal(mismatch.body.results[0].error.error, "corpus_mismatch");
  assert.equal(itemsFor("2611.44446"), "0");

  // The same caller can store the paper unscored after dropping the score.
  const stored = await ingest({ papers: [paper({ arxiv_id: "2611.44444", title: "Denied score", url: "https://arxiv.org/abs/2611.44444" })] });
  assert.equal(stored.body.results[0].outcome, "created");
  assert.equal(stored.body.results[0].score_event_id, null);

  db.psql(`insert into items (id, corpus_id, item_type, title, canonical_fields, identity_keys, status)
    values ('cr_item_tombstone01', '${CORPUS}', 'paper', 'Gone', '{}', '{"arxiv_id":"2611.66666","url":"https://arxiv.org/abs/2611.66666"}', 'tombstoned')`);
  const dead = await ingest({ papers: [paper({ arxiv_id: "2611.66666", title: "Gone again", url: "https://arxiv.org/abs/2611.66666" })] });
  assert.equal(dead.body.results[0].outcome, "rejected");
  assert.equal(dead.body.results[0].error.error, "item_not_active");
  assert.equal(dead.body.results[0].item_id, "cr_item_tombstone01");
  assert.equal(db.psql("select title from items where id = 'cr_item_tombstone01'"), "Gone");

  const batch = await ingest({
    papers: [
      paper({ arxiv_id: "not-an-id", title: "Nope" }),
      paper({ arxiv_id: "2611.44447", title: "Fine", url: "https://arxiv.org/abs/2611.44447" }),
    ],
  });
  assert.equal(batch.status, 200);
  assert.equal(batch.body.results[0].outcome, "rejected");
  assert.equal(batch.body.results[0].error.error, "invalid_arxiv_id");
  assert.equal(batch.body.results[1].outcome, "created");
  assert.equal(itemsFor("2611.44447"), "1");
  assert.notEqual(db.psql("select count(*) from items"), before);
});

test("an existing url identity key and a publication-version row are matched the way the importer matches them", async () => {
  db.psql(`insert into items (id, corpus_id, item_type, title, canonical_fields, identity_keys, status) values
    ('cr_item_urlonly01', '${CORPUS}', 'paper', 'Stub', '{}', '{"url":"https://arxiv.org/abs/2611.55555"}', 'active'),
    ('cr_item_published1', '${CORPUS}', 'paper', 'Published', '{}',
     '{"arxiv_id":"2611.77777","publication_version":"v1","url":"https://arxiv.org/abs/2611.77777v1"}', 'active')`);

  const stub = await ingest({ papers: [paper({ arxiv_id: "2611.55555", title: "Stub filled in", url: "https://arxiv.org/abs/2611.55555" })] });
  assert.equal(stub.body.results[0].outcome, "updated");
  assert.equal(stub.body.results[0].item_id, "cr_item_urlonly01");
  assert.equal(db.psql("select identity_keys->>'arxiv_id' from items where id = 'cr_item_urlonly01'"), "2611.55555");

  const preprint = await ingest({ papers: [paper({ arxiv_id: "2611.77777", title: "Preprint", url: "https://arxiv.org/abs/2611.77777" })] });
  assert.equal(preprint.body.results[0].outcome, "created");
  assert.equal(preprint.body.results[0].item_id, shortId("cr_item_", CORPUS, "2611.77777"));
  assert.notEqual(preprint.body.results[0].item_id, "cr_item_published1");
  assert.equal(db.psql("select title from items where id = 'cr_item_published1'"), "Published");
});

test("a request without a key, a bad body, or an unknown corpus is refused before any item is written", async () => {
  const before = db.psql("select count(*) from items");
  const anon = await fetch(`${base}/v1/corpora/${CORPUS}/papers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ papers: [paper({ arxiv_id: "2611.88888", title: "Should not land" })] }),
  });
  assert.equal(anon.status, 401);
  assert.deepEqual(contracts.registry.validate(await anon.json(), ERROR), []);

  for (const [name, body] of [
    ["not json", "{"],
    ["empty batch", { papers: [] }],
    ["client-supplied principal", { papers: [paper()], submitted_by: "joe" }],
    ["blank-looking extra field", { papers: [{ ...paper(), captured_by: "joe" }] }],
  ] as const) {
    const res = await ingest(body);
    assert.equal(res.status, 400, name);
    assert.deepEqual(contracts.registry.validate(res.body, ERROR), [], name);
  }
  const missing = await ingest({ papers: [paper()] }, "cr_corpus_missing1");
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, "corpus_not_found");
  assert.equal(db.psql("select count(*) from items"), before);
});

test("a publication transition creates a separate publication_version item, scored, and leaves the preprint alone", async () => {
  const arxiv = "2611.90001";
  const preId = shortId("cr_item_", CORPUS, arxiv);
  const pre = await ingest({ papers: [paper({ arxiv_id: arxiv, title: "Preprint v", url: `https://arxiv.org/abs/${arxiv}`, doi: undefined, score: score() })] });
  assert.equal(pre.body.results[0].outcome, "created");
  assert.equal(pre.body.results[0].item_id, preId);

  const pubId = shortId("cr_item_", CORPUS, arxiv, "publication", "v1");
  const transition = { arxiv_id: arxiv, title: "Published version", url: undefined, doi: undefined, venue: "NeurIPS 2026",
    publication: { version: "v1", journal_ref: "NeurIPS 2026", supersedes: arxiv }, score: score() } as const;
  const trans = await ingest({ papers: [paper(transition)] });
  assert.equal(trans.status, 200);
  assert.deepEqual(contracts.registry.validate(trans.body, RESPONSE), []);
  const t = trans.body.results[0];
  assert.equal(t.outcome, "created");
  assert.equal(t.item_id, pubId);
  assert.notEqual(t.item_id, preId);
  assert.equal(typeof t.score_event_id, "string");
  assert.equal(db.psql(`select identity_keys->>'publication_version' from items where id = '${pubId}'`), "v1");
  assert.equal(db.psql(`select identity_keys->>'url' from items where id = '${pubId}'`), `https://arxiv.org/abs/${arxiv}v1`);
  assert.equal(
    db.psql(`select (canonical_fields->>'journal_ref') || '|' || (canonical_fields->>'supersedes') || '|' || (canonical_fields->>'version') from items where id = '${pubId}'`),
    `NeurIPS 2026|${arxiv}|v1`,
  );
  assert.equal(itemsFor(arxiv), "2", "the preprint and the publication version are two distinct items");
  assert.equal(db.psql(`select title from items where id = '${preId}'`), "Preprint v", "the preprint row is untouched");

  // Idempotent: the same transition again is unchanged and appends no second score.
  const again = await ingest({ papers: [paper(transition)] });
  assert.equal(again.body.results[0].outcome, "unchanged");
  assert.equal(again.body.results[0].item_id, pubId);
  assert.equal(again.body.results[0].score_event_id, t.score_event_id);
  assert.equal(db.psql(`select count(*) from score_events where item_id = '${pubId}'`), "1");
});

test("an invalid publication transition writes nothing: bad version is refused, a bad journal_ref or supersedes is rejected per paper", async () => {
  const before = db.psql("select count(*) from items");
  // A version that fails the contract pattern is refused for the whole request.
  const badVersion = await ingest({ papers: [paper({ arxiv_id: "2611.90002", title: "Bad", url: undefined, doi: undefined,
    publication: { version: "1", journal_ref: "J", supersedes: "2611.90002" } })] });
  assert.equal(badVersion.status, 400);
  assert.deepEqual(contracts.registry.validate(badVersion.body, ERROR), []);

  // A whitespace journal_ref or a supersedes that is not this arXiv id is a per-paper rejection.
  for (const [name, pub] of [
    ["blank journal_ref", { version: "v1", journal_ref: "   ", supersedes: "2611.90002" }],
    ["supersedes mismatch", { version: "v1", journal_ref: "NeurIPS 2026", supersedes: "2611.99999" }],
  ] as const) {
    const res = await ingest({ papers: [paper({ arxiv_id: "2611.90002", title: "Bad", url: undefined, doi: undefined, publication: pub })] });
    assert.equal(res.status, 200, name);
    assert.equal(res.body.results[0].outcome, "rejected", name);
    assert.equal(res.body.results[0].error.error, "invalid_publication", name);
  }
  assert.equal(itemsFor("2611.90002"), "0");
  assert.equal(db.psql("select count(*) from items"), before);
});
