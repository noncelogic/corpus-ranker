// ingest_program acceptance: the recurring API-only funding tracker path. An
// authenticated caller ingests funding program records; each Original records
// the API key's principal (never a request field); items dedupe on the program
// URL identity and match the existing tracker-importer scheme; a retry of the
// same records is a no-op; placeholder / non-URL rows are reported while the
// rest land; the deterministic funding-fit v2 scores (with the hard eligibility
// gate evaluated first) are what rank in top-n; and a program can only be
// written into the funding corpus.
import { after, before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { loadContracts, openapiUri } from "../../src/contracts/index.ts";
import { shortId } from "../../src/import/jsonl-importer.ts";
import { FUNDING_CORPUS_ID } from "../../src/funding/funding-fit.ts";
import { SKILLS_CORPUS_ID } from "../../src/import/skills-policy.ts";
import { createServer, loadConfig, type UsageRecord } from "../../src/server.ts";
import { freshDatabase, type FreshDb } from "../schema/fresh-db.ts";
import { removePsqlFromPath } from "../db/no-psql.ts";

const SERVICE = { user: "ranker_svc", password: "svc-local-only" };
const JUNO = "juno-funding-test-key";
const HARNESS = "harness-funding-test-key";
const NOW = "2026-12-14T09:00:00.000Z";
const OBS = "2026-12-14T00:00:00Z";
const contracts = loadContracts();
const INGEST_RESPONSE = `${openapiUri()}#/components/schemas/IngestProgramsResponse`;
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
    // The funding corpus (0002) and funding-fit v1/v2 policies (0002/0005) are
    // seeded by migrations; the handler only verifies and reuses them.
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

function program(over: Record<string, unknown> = {}) {
  return {
    program: "Example AI Startup Grant",
    apply_link: "https://example.org/apply",
    offers: "$25,000 equity-free grant plus mentorship",
    eligibility: "Early-stage AI startups; solo founders welcome",
    needs_shipped: "No",
    deadline: "2026-12-20",
    status: "Candidate - from daily funding desk",
    next_action: "2-minute application form",
    last_updated: "2026-12-14",
    notes: "Verified on official site",
    observed_at: OBS,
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
const ingest = (body: unknown, corpus = FUNDING_CORPUS_ID, key: string | null = JUNO) => post(`/v1/corpora/${corpus}/programs`, body, key);
const topN = () => post(`/v1/top-n`, { corpus_id: FUNDING_CORPUS_ID, policy_name: "funding-fit", query: { subject: "all" }, n: 200 }, HARNESS);
const itemIdOf = (url: string) => shortId("cr_item_", FUNDING_CORPUS_ID, "program", url);

test("a program is created, recorded as the caller's principal, scored by funding-fit v2, and matches the tracker-importer identity", async () => {
  const res = await ingest({ programs: [program()] });
  assert.equal(res.status, 200);
  assert.deepEqual(contracts.registry.validate(res.body, INGEST_RESPONSE), [], "response matches the contract");
  assert.equal(res.body.corpus_id, FUNDING_CORPUS_ID);
  assert.equal(res.body.policy_id, "cr_pol_funding");
  assert.equal(res.body.policy_version, 2);
  assert.equal(res.body.principal, "juno");
  assert.deepEqual(
    [res.body.records, res.body.accepted, res.body.items_created, res.body.originals_created, res.body.scores_created, res.body.rejected.length],
    [1, 1, 1, 1, 1, 0],
  );

  const itemId = itemIdOf("https://example.org/apply");
  // Identity matches the existing tracker-importer scheme: id over ["program", url], identity_keys {url}.
  assert.equal(db.psql(`select item_type from items where id = '${itemId}'`), "program");
  assert.equal(db.psql(`select identity_keys->>'url' from items where id = '${itemId}'`), "https://example.org/apply");
  // recorded_by is the API key's principal, never the record body.
  assert.equal(db.psql(`select source->>'recorded_by' from originals where corpus_id = '${FUNDING_CORPUS_ID}'`), "juno");

  // The deterministic funding-fit v2 scores (with the gate at 1 = takeable) rank in top-n.
  const top = await topN();
  const hit = (top.body.entries as any[]).find((e) => e.item_id === itemId);
  assert.ok(hit, "the ingested program is ranked");
  assert.deepEqual(hit.dimension_values, {
    "Eligibility gate": 1,
    "Value offered": 4,
    "Fit": 5,
    "Deadline urgency": 4,
    "Application effort": 5,
    "Terms risk": 0,
  });
  assert.equal(hit.composite, 27); // 0*1 + 2*4 + 2*5 + 1*4 + 1*5 + 1*0
});

test("the same records ingested again are a no-op (idempotent)", async () => {
  const s0 = (await get(`/v1/corpora/${FUNDING_CORPUS_ID}`)).body;
  const again = await ingest({ programs: [program()] });
  assert.deepEqual([again.body.items_created, again.body.originals_created, again.body.scores_created], [0, 0, 0], "a retry writes nothing");
  const s1 = (await get(`/v1/corpora/${FUNDING_CORPUS_ID}`)).body;
  assert.deepEqual([s1.item_count, s1.original_count, s1.score_event_count], [s0.item_count, s0.original_count, s0.score_event_count]);
});

test("records dedupe on the program URL within a batch; a distinct record for a seen program adds evidence only", async () => {
  const before = (await get(`/v1/corpora/${FUNDING_CORPUS_ID}`)).body;
  const res = await ingest({
    programs: [
      program({ apply_link: "https://dup.example/apply", program: "Dup One", notes: "first capture" }),
      program({ apply_link: "https://dup.example/apply", program: "Dup One", notes: "second capture, different bytes" }),
    ],
  });
  assert.equal(res.body.records, 2);
  assert.equal(res.body.duplicates, 1);
  assert.deepEqual([res.body.items_created, res.body.originals_created, res.body.scores_created], [1, 2, 1]);
  const after = (await get(`/v1/corpora/${FUNDING_CORPUS_ID}`)).body;
  assert.equal(after.item_count - before.item_count, 1, "one new item");
  assert.equal(after.original_count - before.original_count, 2, "two new originals (both bytes kept as evidence)");
});

test("placeholder / non-URL rows are reported and skipped; valid rows in the same batch still land", async () => {
  const before = (await get(`/v1/corpora/${FUNDING_CORPUS_ID}`)).body;
  const res = await ingest({
    programs: [
      program({ apply_link: "https://ok.example/apply", program: "OK Program" }),
      program({ apply_link: "", program: "No Link Placeholder" }),
      program({ apply_link: "2026-12-03", program: "Column Misaligned (date in link cell)" }),
      program({ apply_link: "https://noname.example/apply", program: "" }),
    ],
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.accepted, 1);
  assert.equal(res.body.rejected.length, 3);
  assert.deepEqual(res.body.rejected.map((r: any) => r.record_index).sort(), [1, 2, 3]);
  assert.ok(res.body.rejected.some((r: any) => /apply link/.test(r.message)));
  assert.ok(res.body.rejected.some((r: any) => /program name/.test(r.message)));
  const after = (await get(`/v1/corpora/${FUNDING_CORPUS_ID}`)).body;
  assert.equal(after.item_count - before.item_count, 1, "only the valid row created an item");
});

test("the hard eligibility gate fires on untakeable programs (Kreeaa, Antler) and not on takeable ones (.TECH)", async () => {
  const res = await ingest({
    programs: [
      program({ program: "Antler US Residency", apply_link: "https://us.antler.co/", offers: "no fee", deadline: "Rolling", eligibility: "at least one founder needs to be full-time in residency" }),
      program({ program: "Kreeaa Launchpad 2027", apply_link: "https://kreeaa.com/launchpad", offers: "free 12-week hybrid programme, no equity", deadline: "2026-12-15" }),
      program({ program: ".Tech No Excuses Fund", apply_link: "https://noexcuses.tech", offers: "$10,000 grant", deadline: "2026-12-15", eligibility: "product on a .tech domain" }),
    ],
  });
  assert.equal(res.body.accepted, 3);
  const top = await topN();
  const gateOf = (url: string) => {
    const id = itemIdOf(url);
    const hit = (top.body.entries as any[]).find((e) => e.item_id === id);
    assert.ok(hit, `ranked: ${url}`);
    return hit.dimension_values["Eligibility gate"];
  };
  // normalizeProgramUrl adds a trailing slash to a root path.
  assert.equal(gateOf("https://us.antler.co/"), 0, "Antler is gated (full-time in residency)");
  assert.equal(gateOf("https://kreeaa.com/launchpad"), 0, "Kreeaa is gated (full-time 12-week accelerator)");
  assert.equal(gateOf("https://noexcuses.tech/"), 1, ".TECH is NOT gated (.tech domain satisfied by roveapi.tech)");

  // The gate reason is visible via explain_score, naming the rule.
  const explain = await get(`/v1/items/${itemIdOf("https://us.antler.co/")}/explain?policy_id=cr_pol_funding`);
  assert.equal(explain.status, 200);
  const latest = (explain.body.score_events as any[]).at(-1);
  const gateScore = (latest.dimension_scores as any[]).find((d) => d.dimension === "Eligibility gate");
  assert.match(gateScore.reason, /full time on startup/);
});

test("a bare 'Month Day' deadline (no year) scores deadline urgency from the inferred nearest date", async () => {
  const res = await ingest({ programs: [program({ apply_link: "https://bare-deadline.example/apply", program: "Bare Deadline", deadline: "December 20 (official page)" })] });
  assert.equal(res.body.accepted, 1);
  const top = await topN();
  const hit = (top.body.entries as any[]).find((e) => e.item_id === itemIdOf("https://bare-deadline.example/apply"));
  // NOW is 2026-12-14; "December 20" → 2026-12-20 (~6 days) → urgency 4 (within ~10 days).
  assert.equal(hit.dimension_values["Deadline urgency"], 4);
});

test("deterministic scores are stable: the same record scores identically on a second batch", async () => {
  const a = await ingest({ programs: [program({ apply_link: "https://stable.example/apply", program: "Stable" })] });
  const b = await ingest({ programs: [program({ apply_link: "https://stable.example/apply", program: "Stable" })] });
  assert.equal(a.body.scores_created, 1);
  assert.equal(b.body.scores_created, 0, "identical deterministic score → one event, retry is a no-op");
});

test("a program can only be written into the funding corpus; another corpus in the path is a mismatch", async () => {
  const wrong = await ingest({ programs: [program()] }, SKILLS_CORPUS_ID);
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.error, "corpus_mismatch");
  // Nothing leaked into the skills corpus.
  assert.equal(db.psql(`select count(*) from items where corpus_id = '${SKILLS_CORPUS_ID}' and item_type = 'program'`), "0");
});

test("every ingestion and status route requires a key and is accounted to the principal without leaking it", async () => {
  const anon = await ingest({ programs: [program()] }, FUNDING_CORPUS_ID, null);
  assert.equal(anon.status, 401);
  assert.deepEqual(contracts.registry.validate(anon.body, ERROR), []);
  const anonStatus = await get(`/v1/corpora/${FUNDING_CORPUS_ID}`, null);
  assert.equal(anonStatus.status, 401);

  usage.length = 0;
  await ingest({ programs: [program({ apply_link: "https://acct.example/apply" })] });
  await get(`/v1/corpora/${FUNDING_CORPUS_ID}`);
  const seen = usage.map((r) => [r.operation, r.principal]);
  assert.ok(seen.some(([o, p]) => o === "ingest_program" && p === "juno"));
  assert.ok(seen.some(([o, p]) => o === "get_corpus_status" && p === "harness"));
  for (const r of usage) assert.ok(!JSON.stringify(r).includes(JUNO) && !JSON.stringify(r).includes(HARNESS), "no key in usage record");
});

test("status reports counts for the funding corpus", async () => {
  const s = await get(`/v1/corpora/${FUNDING_CORPUS_ID}`);
  assert.equal(s.status, 200);
  assert.deepEqual(contracts.registry.validate(s.body, STATUS), []);
  assert.equal(s.body.corpus_id, FUNDING_CORPUS_ID);
  assert.equal(s.body.name, "funding");
  assert.ok(s.body.item_count >= 1 && s.body.original_count >= 1 && s.body.score_event_count >= 1);
});
