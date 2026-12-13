// Retract and tombstone are append-only. top-n ignores retracted scores and
// tombstoned items, and a paper-rubric query ranks only the latest version.
import { after, before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { loadContracts, schemaUri } from "../../src/contracts/index.ts";
import { paperRubricV1, paperRubricV2 } from "../../src/import/paper-rubric.ts";
import { createServer, loadConfig } from "../../src/server.ts";
import type { ObjectStore } from "../../src/storage/object-store.ts";
import { freshDatabase, type FreshDb } from "../schema/fresh-db.ts";
import { removePsqlFromPath } from "../db/no-psql.ts";

const CORPUS = "cr_corpus_v2demo";
const NOW = "2026-12-13T00:00:00.000Z";
const OLDER = new Date(Date.parse(NOW) - 180 * 86_400_000).toISOString();
const KEY = "retract-test-key-local-only";
const SERVICE = { user: "ranker_svc", password: "svc-local-only" };
const HASH_A = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const HASH_B = "60303ae22b998861bce3b28f33eec1be758a213c86c93c076dbe9f558c11c752";
const contracts = loadContracts();
const SCORE = schemaUri("score-event.schema.json");
const TOMB = schemaUri("tombstone.schema.json");

let db: FreshDb;
let base: string;
const objects = new Map<string, Buffer>();
const store: ObjectStore = {
  put: async (key, bytes) => void objects.set(key, Buffer.from(bytes)),
  get: async (key) => objects.get(key) ?? null,
  delete: async (key) => void objects.delete(key),
  uri: (key) => `s3://ranker-originals/${key}`,
  ping: async () => {},
};
const cleanups: (() => unknown)[] = [];
after(async () => {
  for (const fn of cleanups.reverse()) await fn();
});

const q = (v: unknown) => `'${(typeof v === "string" ? v : JSON.stringify(v)).replace(/'/g, "''")}'`;
const provenance = (hash: string) => ({
  source_kind: "upload",
  source: "paper-rescore-test",
  recorded_by: "joe",
  at: "2026-11-01T00:00:00Z",
  hash,
});
const dims = (version: 1 | 2) =>
  version === 1
    ? [
        { dimension: "Relevance", value: 5, reason: "r", evidence: [] },
        { dimension: "Technical Merit", value: 5, reason: "r", evidence: [] },
      ]
    : [
        { dimension: "Focus fit", value: 3, reason: "r", evidence: [] },
        { dimension: "Rigor", value: 3, reason: "r", evidence: [] },
        { dimension: "Novelty", value: 3, reason: "r", evidence: [] },
        { dimension: "Source credibility", value: 3, reason: "r", evidence: [] },
      ];

before(async () => {
  db = await freshDatabase({ after: (fn: () => unknown) => void cleanups.push(fn) } as unknown as TestContext);
  const v1 = paperRubricV1({ corpusId: CORPUS, createdBy: "joe", createdAt: "2026-11-07T08:00:00Z" });
  const v2 = paperRubricV2({ corpusId: CORPUS, createdBy: "joe", createdAt: "2026-11-08T08:00:00Z" });
  const insertPolicy = (p: typeof v1) =>
    `insert into policies (id, version, name, corpus_id, dimensions, judge_config, composite_rule, created_by, created_at, supersedes_version)
     values (${q(p.id)}, ${p.version}, ${q(p.name)}, ${q(p.corpus_id)}, ${q(p.dimensions)}, ${q(p.judge_config)},
             ${q(p.composite_rule)}, ${q(p.created_by)}, ${q(p.created_at)}, ${p.supersedes_version ?? "null"});`;
  objects.set(HASH_A, Buffer.from("test"));
  objects.set(HASH_B, Buffer.from("other"));
  db.psql(`
    insert into corpora (id, name, description, taxonomy_id, status)
      values ('${CORPUS}', 'v2demo', 'v2 demo', 'cr_tax_v2demo', 'active');
    ${insertPolicy(v1)}
    ${insertPolicy(v2)}
    insert into originals (id, corpus_id, content_hash, media_type, byte_size, storage_uri, source) values
      ('cr_orig_gone01', '${CORPUS}', '${HASH_A}', 'text/plain', 4, 's3://ranker-originals/${HASH_A}', ${q(provenance(HASH_A))}),
      ('cr_orig_link01', '${CORPUS}', '${HASH_B}', 'text/plain', 5, 's3://ranker-originals/${HASH_B}', ${q(provenance(HASH_B))});
    insert into items (id, corpus_id, item_type, title, canonical_fields, status, created_at, updated_at) values
      ('cr_item_new', '${CORPUS}', 'paper', 'Context management for agents', ${q({ published: NOW })}, 'active', '${NOW}', '${NOW}'),
      ('cr_item_old', '${CORPUS}', 'paper', 'Context management for agents', ${q({ published: OLDER })}, 'active', '${NOW}', '${NOW}'),
      ('cr_item_v1only', '${CORPUS}', 'paper', 'Old rubric only', '{}', 'active', '${NOW}', '${NOW}'),
      ('cr_item_retract', '${CORPUS}', 'paper', 'Will retract', '{}', 'active', '${NOW}', '${NOW}'),
      ('cr_item_gone', '${CORPUS}', 'paper', 'Will tombstone', '{}', 'active', '${NOW}', '${NOW}'),
      ('cr_item_orig', '${CORPUS}', 'paper', 'Original target', '{}', 'active', '${NOW}', '${NOW}'),
      ('cr_item_row', '${CORPUS}', 'paper', 'Tombstone row only', '{}', 'active', '${NOW}', '${NOW}');
    insert into item_originals (item_id, original_id) values
      ('cr_item_gone', 'cr_orig_gone01'),
      ('cr_item_orig', 'cr_orig_link01');
  `);
  const score = (id: string, item: string, version: 1 | 2) =>
    `insert into score_events (id, item_id, policy_id, policy_version, dimension_scores, scorer, scored_at, source_blind)
     values ('${id}', '${item}', 'cr_pol_paper', ${version}, ${q(dims(version))}, '{"identity":"joe"}', '${NOW}', false);`;
  db.psql(`
    ${score("cr_score_new", "cr_item_new", 2)}
    ${score("cr_score_old", "cr_item_old", 2)}
    ${score("cr_score_v1", "cr_item_v1only", 1)}
    ${score("cr_score_retract", "cr_item_retract", 2)}
    ${score("cr_score_gone", "cr_item_gone", 2)}
    ${score("cr_score_orig", "cr_item_orig", 2)}
    ${score("cr_score_row", "cr_item_row", 2)}
    insert into tombstones (id, target_id, reason, actor, tombstoned_item_ids)
      values ('cr_tomb_rowonly', 'cr_item_row', 'forgotten without a status flip', 'joe', '{cr_item_row}');
  `);
  db.psql(`CREATE ROLE ${SERVICE.user} LOGIN PASSWORD '${SERVICE.password}' IN ROLE ranker_app`);
  removePsqlFromPath();
  const server = createServer(
    { ...loadConfig({ RANKER_DATABASE_URL: db.databaseUrl(SERVICE) }), apiKeys: new Map([["joe", KEY]]) },
    { now: () => new Date(NOW), store },
  );
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  cleanups.push(() => new Promise((ok) => server.close(ok)));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, { timeout: 600_000 });

function authed(path: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
    body: JSON.stringify(body),
  });
}

test("top-n ranks only v2 scores and skips retracted scores and tombstoned items", { timeout: 60_000 }, async () => {
  const v1Before = db.psql("select dimensions::text from policies where id = 'cr_pol_paper' and version = 1");
  const top = await authed("/v1/top-n", {
    corpus_id: CORPUS,
    policy_name: "paper-rubric",
    query: { subject: "context management" },
    n: 10,
  });
  assert.equal(top.status, 200);
  const body = (await top.json()) as { policy_version: number; view_id: string; entries: { item_id: string; composite: number }[] };
  assert.equal(body.policy_version, 2);
  // v1-only and the tombstone-row item are absent. The two context-management
  // papers take the subject bonus (42 + 8). The newer one does not decay; the
  // older one is one half-life down. The other live v2 papers stay at 42 and
  // tie-break by item id.
  assert.deepEqual(body.entries.map((e) => [e.item_id, e.composite]), [
    ["cr_item_new", 50],
    ["cr_item_gone", 42],
    ["cr_item_orig", 42],
    ["cr_item_retract", 42],
    ["cr_item_old", 25],
  ]);

  const scoresBefore = db.psql("select dimension_scores::text from score_events where id = 'cr_score_retract'");
  const retracted = await authed("/v1/scores/cr_score_retract/retract", {
    reason: "Judge read the wrong PDF.",
    actor: "juno",
  });
  assert.equal(retracted.status, 200);
  const retractedBody = await retracted.json();
  assert.deepEqual(contracts.registry.validate(retractedBody, SCORE), []);
  assert.equal(retractedBody.retracted_by, "joe");
  assert.equal(retractedBody.retraction_reason, "Judge read the wrong PDF.");
  assert.equal(db.psql("select dimension_scores::text from score_events where id = 'cr_score_retract'"), scoresBefore);
  assert.equal(db.psql("select count(*) from score_retractions where score_event_id = 'cr_score_retract'"), "1");
  assert.equal(db.psql(`select stale::text || ' ' || stale_reason from ranked_views where id = '${body.view_id}'`), "true score cr_score_retract retracted");
  const again = await authed("/v1/scores/cr_score_retract/retract", { reason: "again", actor: "joe" });
  assert.equal(again.status, 409);

  const forgotten = await authed("/v1/tombstones", {
    target_id: "cr_item_gone",
    reason: "verified forgetting requested by joe",
    actor: "juno",
  });
  assert.equal(forgotten.status, 201);
  const tomb = await forgotten.json();
  assert.deepEqual(contracts.registry.validate(tomb, TOMB), []);
  assert.equal(tomb.actor, "joe");
  assert.deepEqual(tomb.tombstoned_item_ids, ["cr_item_gone"]);
  assert.deepEqual(tomb.preserved.map((p: { original_id: string; content_hash: string }) => [p.original_id, p.content_hash]), [
    ["cr_orig_gone01", HASH_A],
  ]);
  assert.equal(objects.has(HASH_A), false);
  assert.equal(db.psql("select content_hash from originals where id = 'cr_orig_gone01'"), HASH_A);
  assert.equal(db.psql("select status from items where id = 'cr_item_gone'"), "tombstoned");
  assert.equal(db.psql("select count(*) from tombstones where target_id = 'cr_item_gone'"), "1");

  const original = await authed("/v1/tombstones", {
    target_id: "cr_orig_link01",
    reason: "verified forgetting of the original",
    actor: "joe",
  });
  assert.equal(original.status, 201);
  const originalBody = await original.json();
  assert.equal(originalBody.actor, "joe");
  assert.deepEqual(originalBody.tombstoned_item_ids, ["cr_item_orig"]);
  assert.equal(objects.has(HASH_B), false);
  assert.equal(db.psql("select status from items where id = 'cr_item_orig'"), "tombstoned");
  assert.match(db.psql("select tombstone_reason from originals where id = 'cr_orig_link01'"), /verified forgetting of the original/);

  const afterForget = await authed("/v1/top-n", {
    corpus_id: CORPUS,
    policy_name: "paper-rubric",
    query: { subject: "context management" },
    n: 10,
  });
  const afterBody = (await afterForget.json()) as { policy_version: number; entries: { item_id: string }[] };
  assert.equal(afterBody.policy_version, 2);
  assert.deepEqual(afterBody.entries.map((e) => e.item_id), ["cr_item_new", "cr_item_old"]);
  assert.equal(db.psql("select dimensions::text from policies where id = 'cr_pol_paper' and version = 1"), v1Before);
  assert.equal(db.psql("select count(*) from score_events"), "7");
});

test("retract and tombstone refuse an unknown target and a blank reason", async () => {
  const missingScore = await authed("/v1/scores/cr_score_nosuch1/retract", { reason: "no such score", actor: "joe" });
  assert.equal(missingScore.status, 404);
  const missingTarget = await authed("/v1/tombstones", { target_id: "cr_item_nosuch1", reason: "no such item", actor: "joe" });
  assert.equal(missingTarget.status, 404);
  const blank = await authed("/v1/tombstones", { target_id: "cr_item_new", reason: " ", actor: "joe" });
  assert.equal(blank.status, 400);
  assert.equal(db.psql("select status from items where id = 'cr_item_new'"), "active");
});
