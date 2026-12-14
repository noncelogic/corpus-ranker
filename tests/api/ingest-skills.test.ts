// ingest_skills / ingest_explainers / get_corpus_status acceptance: the
// recurring API-only skills-flywheel path. An authenticated caller ingests
// skill and explainer records; each Original records the API key's principal
// (never a request field); items dedupe on identity key; a retry of the same
// records is a no-op; invalid records are reported while the rest land; the
// deterministic skills-fit / gtm-relevance scores are what rank in top-n; the
// status read reports counts without any direct database access; and an
// explainer can never be written into the skills corpus.
import { after, before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { loadContracts, openapiUri } from "../../src/contracts/index.ts";
import { shortId } from "../../src/import/jsonl-importer.ts";
import { SKILLS_CORPUS_ID, GTM_CORPUS_ID } from "../../src/import/skills-policy.ts";
import { createServer, loadConfig, type UsageRecord } from "../../src/server.ts";
import { freshDatabase, type FreshDb } from "../schema/fresh-db.ts";
import { removePsqlFromPath } from "../db/no-psql.ts";

const SERVICE = { user: "ranker_svc", password: "svc-local-only" };
const JUNO = "juno-skills-test-key";
const HARNESS = "harness-skills-test-key";
const NOW = "2026-12-14T09:00:00.000Z";
const OBS = "2026-12-14T00:00:00Z";
const contracts = loadContracts();
const INGEST_RESPONSE = `${openapiUri()}#/components/schemas/IngestSkillsResponse`;
const STATUS = `${openapiUri()}#/components/schemas/CorpusStatus`;
const ERROR = `${openapiUri()}#/components/schemas/Error`;

let db: FreshDb;
let base: string;
const usage: UsageRecord[] = [];
const cleanups: (() => unknown)[] = [];
after(async () => {
  for (const fn of cleanups.reverse()) await fn();
});

before(
  async () => {
    db = await freshDatabase({ after: (fn: () => unknown) => void cleanups.push(fn) } as unknown as TestContext, { minio: true });
    // The skills/gtm corpora and policies are seeded by migration 0004 in a
    // fresh database; the handler only verifies and reuses them.
    db.psql(`CREATE ROLE ${SERVICE.user} LOGIN PASSWORD '${SERVICE.password}' IN ROLE ranker_app`);
    removePsqlFromPath();
    const config = {
      ...loadConfig({ RANKER_S3_ENDPOINT: db.minioEndpoint, RANKER_DATABASE_URL: db.databaseUrl(SERVICE) }),
      apiKeys: new Map([["juno", JUNO], ["harness", HARNESS]]),
    };
    const server = createServer(config, { now: () => new Date(NOW), usageLog: (r) => usage.push(r) });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    cleanups.push(() => new Promise((ok) => server.close(ok)));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  },
  { timeout: 600_000 },
);

function skill(over: Record<string, unknown> = {}) {
  return {
    record_kind: "tracker_repo",
    identity_key: "https://github.com/acme/skills-kit",
    title: "acme/skills-kit",
    intake_source: "tracker_scan",
    status: "seen",
    domain: null,
    skill_type: null,
    url: "https://github.com/acme/skills-kit",
    x: null,
    github: { found: true, stars: 1200, forks: 40, license: "MIT", archived: false, is_fork: false, pushed_at: "2026-12-10T00:00:00Z" },
    curation: null,
    duplicate_of: null,
    observed_at: OBS,
    ...over,
  };
}

function explainer(over: Record<string, unknown> = {}) {
  return {
    identity_key: "explainer:example-decision",
    title: "Example decision model",
    source: "r/coolguides",
    technique: "nine-question decision process",
    observations: [{ date: "2026-12-13", upvotes: "1.6K" }],
    excluded: false,
    observed_at: "2026-12-13T00:00:00Z",
    ...over,
  };
}

async function post(path: string, body: unknown, key: string | null = JUNO): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await fetch(`${base}${path}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
async function get(path: string, key: string | null = HARNESS): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {};
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await fetch(`${base}${path}`, { headers });
  return { status: res.status, body: await res.json() };
}
const ingestSkills = (body: unknown, corpus = SKILLS_CORPUS_ID, key: string | null = JUNO) => post(`/v1/corpora/${corpus}/skills`, body, key);
const ingestExplainers = (body: unknown, corpus = GTM_CORPUS_ID, key: string | null = JUNO) => post(`/v1/corpora/${corpus}/explainers`, body, key);

test("a skill is created, recorded as the caller's principal, and scored by the deterministic scorer", async () => {
  const res = await ingestSkills({ skills: [skill()] });
  assert.equal(res.status, 200);
  assert.deepEqual(contracts.registry.validate(res.body, INGEST_RESPONSE), [], "response matches the contract");
  assert.equal(res.body.corpus_id, SKILLS_CORPUS_ID);
  assert.equal(res.body.policy_id, "cr_pol_skills");
  assert.equal(res.body.principal, "juno");
  assert.deepEqual(
    [res.body.records, res.body.accepted, res.body.items_created, res.body.originals_created, res.body.scores_created, res.body.rejected.length],
    [1, 1, 1, 1, 1, 0],
  );

  const itemId = shortId("cr_item_", SKILLS_CORPUS_ID, "https://github.com/acme/skills-kit");
  // recorded_by is the API key's principal, never trusted from the record body.
  assert.equal(db.psql(`select source->>'recorded_by' from originals where corpus_id = '${SKILLS_CORPUS_ID}'`), "juno");
  assert.equal(db.psql(`select item_type from items where id = '${itemId}'`), "skill");

  // The deterministic skills-fit scores are what rank in top-n.
  const top = await post(`/v1/top-n`, { corpus_id: SKILLS_CORPUS_ID, policy_name: "skills-fit", query: { subject: "all" }, n: 10 }, HARNESS);
  const hit = (top.body.entries as any[]).find((e) => e.item_id === itemId);
  assert.ok(hit, "the ingested skill is ranked");
  assert.deepEqual(hit.dimension_values, {
    "Gap fit": 1,
    "Artefact quality & traction": 2,
    "Freshness & maintenance": 5,
    "Provenance": 3,
    "Safety-validity flag": 0,
  });
  assert.equal(hit.composite, 15); // 3*1 + 2*2 + 1*5 + 1*3 + 1*0
});

test("the same records ingested again are a no-op (idempotent)", async () => {
  const s0 = (await get(`/v1/corpora/${SKILLS_CORPUS_ID}`)).body;
  const again = await ingestSkills({ skills: [skill()] });
  assert.equal(again.status, 200);
  assert.deepEqual(
    [again.body.items_created, again.body.originals_created, again.body.scores_created],
    [0, 0, 0],
    "a retry writes nothing",
  );
  const s1 = (await get(`/v1/corpora/${SKILLS_CORPUS_ID}`)).body;
  assert.deepEqual(
    [s1.item_count, s1.original_count, s1.score_event_count],
    [s0.item_count, s0.original_count, s0.score_event_count],
    "status counts are unchanged",
  );
});

test("records dedupe on identity key within a batch; a distinct record for a seen item adds evidence only", async () => {
  const before = (await get(`/v1/corpora/${SKILLS_CORPUS_ID}`)).body;
  const res = await ingestSkills({
    skills: [
      skill({ identity_key: "https://github.com/dup/repo", title: "dup/repo", github: { found: true, stars: 10, license: "MIT", pushed_at: "2026-12-01T00:00:00Z", is_fork: false } }),
      // same identity key, different bytes: one item, a second Original as evidence, one canonical score.
      skill({ identity_key: "https://github.com/dup/repo", title: "dup/repo", github: { found: true, stars: 11, license: "MIT", pushed_at: "2026-12-01T00:00:00Z", is_fork: false } }),
    ],
  });
  assert.equal(res.body.records, 2);
  assert.equal(res.body.duplicates, 1);
  assert.deepEqual([res.body.items_created, res.body.originals_created, res.body.scores_created], [1, 2, 1]);
  const after = (await get(`/v1/corpora/${SKILLS_CORPUS_ID}`)).body;
  assert.equal(after.item_count - before.item_count, 1, "one new item");
  assert.equal(after.original_count - before.original_count, 2, "two new originals (both bytes kept as evidence)");
});

test("invalid records are reported and skipped; valid records in the same batch still land", async () => {
  const before = (await get(`/v1/corpora/${SKILLS_CORPUS_ID}`)).body;
  const res = await ingestSkills({
    skills: [
      skill({ identity_key: "https://github.com/ok/one", title: "ok/one" }),
      { record_kind: "product", identity_key: "https://github.com/bad/kind", title: "bad", intake_source: "x", status: "seen", observed_at: OBS },
    ],
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.accepted, 1);
  assert.equal(res.body.rejected.length, 1);
  assert.equal(res.body.rejected[0].record_index, 1);
  assert.match(res.body.rejected[0].message, /record_kind/);
  const after = (await get(`/v1/corpora/${SKILLS_CORPUS_ID}`)).body;
  assert.equal(after.item_count - before.item_count, 1, "only the valid record created an item");
});

test("an explainer is ingested into the gtm corpus with the gtm-relevance score, separate from skills", async () => {
  const res = await ingestExplainers({ explainers: [explainer()] });
  assert.equal(res.status, 200);
  assert.deepEqual(contracts.registry.validate(res.body, INGEST_RESPONSE), []);
  assert.equal(res.body.corpus_id, GTM_CORPUS_ID);
  assert.equal(res.body.policy_id, "cr_pol_gtm");
  assert.deepEqual([res.body.items_created, res.body.scores_created], [1, 1]);

  const itemId = shortId("cr_item_", GTM_CORPUS_ID, "explainer:example-decision");
  const top = await post(`/v1/top-n`, { corpus_id: GTM_CORPUS_ID, policy_name: "gtm-relevance", query: { subject: "all" }, n: 10 }, HARNESS);
  const hit = (top.body.entries as any[]).find((e) => e.item_id === itemId);
  assert.ok(hit, "the explainer is ranked in the gtm corpus");
  assert.deepEqual(hit.dimension_values, { "GTM relevance": 4, "Explanatory technique": 5, "Audience signal": 4, "Freshness": 5 });
  assert.equal(hit.composite, 31); // 3*4 + 2*5 + 1*4 + 1*5

  // The explainer is NOT in the skills corpus.
  const skillsStatus = (await get(`/v1/corpora/${SKILLS_CORPUS_ID}`)).body;
  const explItemInSkills = db.psql(`select count(*) from items where corpus_id = '${SKILLS_CORPUS_ID}' and identity_keys->>'key' = 'explainer:example-decision'`);
  assert.equal(explItemInSkills, "0", "no explainer item leaked into the skills corpus");
  assert.ok(skillsStatus.item_count >= 1);
});

test("an explainer-shaped record cannot land in the skills corpus, and the wrong corpus is a mismatch", async () => {
  // An explainer record has no valid skills record_kind → rejected per record,
  // nothing is written to the skills corpus (no explainer leakage).
  const leak = await ingestSkills({ skills: [explainer({ identity_key: "explainer:leak-attempt" })] });
  assert.equal(leak.status, 200);
  assert.deepEqual([leak.body.accepted, leak.body.items_created, leak.body.scores_created], [0, 0, 0]);
  assert.equal(leak.body.rejected.length, 1);
  assert.match(leak.body.rejected[0].message, /record_kind/);
  assert.equal(db.psql(`select count(*) from items where corpus_id = '${SKILLS_CORPUS_ID}' and identity_keys->>'key' = 'explainer:leak-attempt'`), "0");

  // ingest_skills only writes cr_corpus_skills; the gtm corpus in the path is a mismatch.
  const wrong = await ingestSkills({ skills: [skill()] }, GTM_CORPUS_ID);
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.error, "corpus_mismatch");

  // ingest_explainers only writes cr_corpus_gtm.
  const wrong2 = await ingestExplainers({ explainers: [explainer()] }, SKILLS_CORPUS_ID);
  assert.equal(wrong2.status, 400);
  assert.equal(wrong2.body.error, "corpus_mismatch");
});

test("every ingestion and status route requires a key, and is accounted to the principal", async () => {
  // Unauthenticated refusal, no write.
  const anon = await ingestSkills({ skills: [skill()] }, SKILLS_CORPUS_ID, null);
  assert.equal(anon.status, 401);
  assert.deepEqual(contracts.registry.validate(anon.body, ERROR), []);
  const anonExpl = await ingestExplainers({ explainers: [explainer()] }, GTM_CORPUS_ID, null);
  assert.equal(anonExpl.status, 401);
  const anonStatus = await get(`/v1/corpora/${SKILLS_CORPUS_ID}`, null);
  assert.equal(anonStatus.status, 401);

  // The authenticated principal is recorded; the body never carries a key.
  usage.length = 0;
  await ingestSkills({ skills: [skill()] });
  await ingestExplainers({ explainers: [explainer()] });
  await get(`/v1/corpora/${SKILLS_CORPUS_ID}`);
  const seen = usage.map((r) => [r.operation, r.principal]);
  assert.ok(seen.some(([o, p]) => o === "ingest_skills" && p === "juno"));
  assert.ok(seen.some(([o, p]) => o === "ingest_explainers" && p === "juno"));
  assert.ok(seen.some(([o, p]) => o === "get_corpus_status" && p === "harness"));
  for (const r of usage) assert.ok(!JSON.stringify(r).includes(JUNO) && !JSON.stringify(r).includes(HARNESS), "no key in usage record");
});

test("status reports counts for a known corpus and 404s an unknown one", async () => {
  const s = await get(`/v1/corpora/${SKILLS_CORPUS_ID}`);
  assert.equal(s.status, 200);
  assert.deepEqual(contracts.registry.validate(s.body, STATUS), []);
  assert.equal(s.body.corpus_id, SKILLS_CORPUS_ID);
  assert.equal(s.body.name, "skills");
  assert.ok(s.body.item_count >= 1 && s.body.original_count >= 1 && s.body.score_event_count >= 1);

  const missing = await get(`/v1/corpora/cr_corpus_missing1`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, "corpus_not_found");
});
