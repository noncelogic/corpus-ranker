// CR explain_score acceptance: an authenticated GET of one item's explanation
// under a policy returns every contributing Score event (per-dimension reason and
// cited evidence) in the contract's shape, the live/tombstoned/retracted state of
// everything cited, and the item's own canonical_fields and identity_keys
// (provenance for a downstream catalog), read from the database. An unknown item
// is the contract's not-found error; a request without a valid API key is refused.
import { after, before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { loadContracts, openapiUri } from "../../src/contracts/index.ts";
import type { Policy } from "../../src/kernel/index.ts";
import { paperRubricV1 } from "../../src/import/paper-rubric.ts";
import { createServer, loadConfig } from "../../src/server.ts";
import { freshDatabase, type FreshDb } from "../schema/fresh-db.ts";
import { removePsqlFromPath } from "../db/no-psql.ts";

const CORPUS = "cr_corpus_sktest01";
const POLICY_ID = "cr_pol_skillsx";
const ITEM = "cr_item_x1";
const SERVICE = { user: "ranker_svc", password: "svc-local-only" };
const KEY = "harness-key-local-only";
const contracts = loadContracts();
const EXPLANATION = `${openapiUri()}#/components/schemas/Explanation`;
const ERROR = `${openapiUri()}#/components/schemas/Error`;

const canonical = {
  record_kind: "x_candidate",
  intake_source: "x_bookmarks",
  status: "candidate",
  domain: "agent-ops",
  skill_type: "skill",
  url: "https://github.com/cloudflare/security-audit-skill",
  github: { found: true, stars: 1200, license: "MIT", archived: false },
  curation: { verdict: "promote", fills_gap: "security-audit", endorsement: null, non_skill: false, note: "pass-1 promote" },
  duplicate_of: null,
  provenance: { source: "x_bookmarks", observed_at: "2026-11-20T00:00:00.000Z" },
};
const identityKeys = { x_url: "https://x.com/i/status/2112125353594401162" };

// A score citing a live Original, a tombstoned Original, and a retracted Score —
// the three evidence states the resolver must distinguish.
const liveScore = [
  { dimension: "Gap fit", value: 5, reason: "Fills the security-audit gap.", evidence: [{ id: "cr_orig_live" }, { id: "cr_score_x1r" }] },
  { dimension: "Provenance", value: 4, reason: "Named X-bookmark candidate (MIT).", evidence: [{ id: "cr_orig_dead" }] },
];
const retractedScore = [{ dimension: "Gap fit", value: 1, reason: "superseded guess", evidence: [] }];

let db: FreshDb;
let base: string;
const cleanups: (() => unknown)[] = [];
after(async () => {
  for (const fn of cleanups.reverse()) await fn();
});

const q = (v: unknown) => `'${(typeof v === "string" ? v : JSON.stringify(v)).replace(/'/g, "''")}'`;
const insertPolicy = (p: Policy) =>
  `insert into policies (id, version, name, corpus_id, dimensions, judge_config, composite_rule, created_by, supersedes_version)
     values (${q(p.id)}, ${p.version}, ${q(p.name)}, ${q(p.corpus_id)}, ${q(p.dimensions)}, ${q(p.judge_config)},
             ${q(p.composite_rule)}, ${q(p.created_by)}, ${p.supersedes_version ?? "null"});`;
const original = (id: string, hash: string, tombstone: string | null) =>
  `insert into originals (id, corpus_id, content_hash, media_type, byte_size, storage_uri, source, tombstoned_at, tombstone_reason)
     values (${q(id)}, ${q(CORPUS)}, ${q(hash)}, 'application/jsonl', 10, ${q(`s3://ranker-originals/${id}`)},
             '{"source_kind":"api","source":"test","recorded_by":"agent:test","at":"2026-11-20T00:00:00Z","hash":"${hash}"}',
             ${tombstone ? "now()" : "null"}, ${tombstone ? q(tombstone) : "null"});`;
const scoreRow = (id: string, dims: unknown, scoredAt: string) =>
  `insert into score_events (id, item_id, policy_id, policy_version, dimension_scores, scorer, scored_at, source_blind)
     values (${q(id)}, ${q(ITEM)}, ${q(POLICY_ID)}, 1, ${q(dims)}, '{"identity":"program:skills-intake-v1"}', ${q(scoredAt)}, false);`;

const policy: Policy = { ...paperRubricV1({ corpusId: CORPUS, createdBy: "joe", createdAt: "2026-11-01T00:00:00.000Z" }), id: POLICY_ID, name: "skills-fit" };

before(
  async () => {
    db = await freshDatabase({ after: (fn: () => unknown) => void cleanups.push(fn) } as unknown as TestContext);
    db.psql(`
      insert into corpora (id, name, description, taxonomy_id, status)
        values ('${CORPUS}', 'skills-explain-test', 'Skill candidates', 'cr_tax_sktest1', 'active');
      ${insertPolicy(policy)}
      insert into items (id, corpus_id, item_type, title, summary, canonical_fields, identity_keys, status)
        values ('${ITEM}', '${CORPUS}', 'skill', 'Cloudflare security audit skill', null, ${q(canonical)}, ${q(identityKeys)}, 'active');
      ${original("cr_orig_live", "a".repeat(64), null)}
      ${original("cr_orig_dead", "b".repeat(64), "test: dead link")}
      insert into item_originals (item_id, original_id) values ('${ITEM}', 'cr_orig_live'), ('${ITEM}', 'cr_orig_dead');
      ${scoreRow("cr_score_x1", liveScore, "2026-11-20T00:00:00Z")}
      ${scoreRow("cr_score_x1r", retractedScore, "2026-11-21T00:00:00Z")}
      insert into score_retractions (score_event_id, retracted_by, retraction_reason)
        values ('cr_score_x1r', 'joe', 'test: superseded by a better score');
    `);
    db.psql(`CREATE ROLE ${SERVICE.user} LOGIN PASSWORD '${SERVICE.password}' IN ROLE ranker_app`);
    removePsqlFromPath();
    const config = { ...loadConfig({ RANKER_DATABASE_URL: db.databaseUrl(SERVICE) }), apiKeys: new Map([["harness", KEY]]) };
    const server = createServer(config);
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    cleanups.push(() => new Promise((ok) => server.close(ok)));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  },
  { timeout: 600_000 },
);

function explain(itemId: string, policyId: string | null, headers: Record<string, string> = { authorization: `Bearer ${KEY}` }) {
  const query = policyId === null ? "" : `?policy_id=${encodeURIComponent(policyId)}`;
  return fetch(`${base}/v1/items/${itemId}/explain${query}`, { headers });
}

test("returns the item's score events, evidence state and provenance in the contract shape", async () => {
  const res = await explain(ITEM, POLICY_ID);
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.deepEqual(contracts.registry.validate(body, EXPLANATION), [], "valid against the frozen Explanation schema");

  assert.equal(body.item_id, ITEM);
  assert.equal(body.item_status, "active");
  assert.equal(body.policy_id, POLICY_ID);

  // Provenance: the item's own stored canonical_fields and identity_keys, so a
  // catalog reads url/github/curation/intake_source over this one read contract.
  assert.deepEqual(body.item.canonical_fields, canonical);
  assert.deepEqual(body.item.identity_keys, identityKeys);
  assert.equal(body.item.title, "Cloudflare security audit skill");
  assert.equal(body.item.summary, null);

  // Both score events for the item under the policy, oldest first; the second is retracted.
  assert.equal(body.score_events.length, 2);
  assert.deepEqual(body.score_events.map((e: any) => e.id), ["cr_score_x1", "cr_score_x1r"]);
  const live = body.score_events[0];
  assert.equal(live.retracted_at, null);
  assert.equal(live.dimension_scores.find((d: any) => d.dimension === "Gap fit").reason, "Fills the security-audit gap.");
  assert.equal(body.score_events[1].retracted_at !== null, true);
  assert.equal(body.score_events[1].retracted_by, "joe");

  // Evidence state: live Original, tombstoned Original, retracted Score, sorted by id.
  assert.deepEqual(body.evidence_state, [
    { id: "cr_orig_dead", state: "tombstoned" },
    { id: "cr_orig_live", state: "live" },
    { id: "cr_score_x1r", state: "retracted" },
  ]);
});

test("refuses an unknown item with the contract's not-found error, and a malformed request with 400", async () => {
  const missing = await explain("cr_item_nosuch", POLICY_ID);
  assert.equal(missing.status, 404);
  const body = (await missing.json()) as { error: string };
  assert.deepEqual(contracts.registry.validate(body, ERROR), []);
  assert.equal(body.error, "item_not_found");

  for (const [name, item, policyId] of [
    ["malformed item id", "not-an-item", POLICY_ID],
    ["missing policy_id", ITEM, null],
    ["malformed policy_id", ITEM, "not-a-policy"],
  ] as const) {
    const res = await explain(item, policyId);
    assert.equal(res.status, 400, name);
    assert.deepEqual(contracts.registry.validate(await res.json(), ERROR), [], name);
  }
});

test("refuses a request without a valid API key", async () => {
  for (const [name, headers] of [
    ["no key", {}],
    ["wrong key", { authorization: "Bearer not-the-key" }],
    ["key without the bearer scheme", { authorization: KEY }],
  ] as const) {
    const res = await explain(ITEM, POLICY_ID, headers);
    assert.equal(res.status, 401, name);
    assert.deepEqual(contracts.registry.validate(await res.json(), ERROR), [], name);
  }
});
