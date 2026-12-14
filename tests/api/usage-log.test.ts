// CR usage-accounting acceptance: the server emits one structured usage record
// per handled API request, naming the principal the request's API key resolves
// to, the operation, the method, the status, the time and the wall-clock
// latency — and never a key value or a request body. Every /v1 route requires
// a valid key; a request without one is accounted with a null principal. The
// liveness/readiness probes are not accounted, so kubelet probes do not drown
// the record. These checks reach no database: every request answers from
// validation or authentication before any query, over stub deps.
import { after, test, type TestContext } from "node:test";
import type { AddressInfo } from "node:net";
import { createServer, type UsageRecord } from "../../src/server.ts";
import type { Db } from "../../src/db/client.ts";
import type { ObjectStore } from "../../src/storage/object-store.ts";

const NOW = "2026-12-11T12:00:00.000Z";
const PRINCIPAL = "juno";
const KEY = "juno-usage-test-key-not-a-real-secret";

// Stub deps: no route exercised here reaches the database or the store, but the
// server constructs with them rather than opening a real pool.
const db: Db = {
  query: async () => [],
  transaction: async (fn) => fn({ query: async () => [] }),
  end: async () => {},
};
const store: ObjectStore = {
  put: async () => {},
  get: async () => null,
  delete: async () => {},
  uri: (key) => `s3://unused/${key}`,
  ping: async () => {},
};

const records: UsageRecord[] = [];
const config = {
  host: "127.0.0.1",
  port: 0,
  databaseUrl: "postgres://unused:unused@127.0.0.1:1/unused",
  objectStore: { endpoint: "http://unused", bucket: "b", accessKeyId: "x", secretAccessKey: "y" },
  apiKeys: new Map([[PRINCIPAL, KEY]]),
};
const server = createServer(config, { db, store, now: () => new Date(NOW), usageLog: (r) => records.push(r) });
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => new Promise<void>((resolve) => server.close(() => resolve())));

const authed = { authorization: `Bearer ${KEY}` };

test("liveness and readiness probes are not accounted as API usage", async (t: TestContext) => {
  records.length = 0;
  await fetch(`${base}/healthz`);
  await fetch(`${base}/readyz`);
  t.assert.deepEqual(records, [], "probes emit no usage record");
});

test("a keyed request is accounted to its principal", async (t: TestContext) => {
  records.length = 0;
  const res = await fetch(`${base}/v1/top-n`, { method: "POST", headers: authed, body: "{}" });
  t.assert.equal(res.status, 400); // {} fails the contract before any query
  t.assert.equal(records.length, 1);
  const [rec] = records;
  t.assert.equal(rec!.principal, PRINCIPAL);
  t.assert.equal(rec!.operation, "get_top_n");
  t.assert.equal(rec!.method, "POST");
  t.assert.equal(rec!.status, 400);
  t.assert.equal(rec!.time, NOW);
  t.assert.equal(typeof rec!.latency_ms, "number");
  t.assert.ok(Number.isFinite(rec!.latency_ms) && rec!.latency_ms >= 0);
});

test("an unkeyed /v1 request is refused and accounted with a null principal", async (t: TestContext) => {
  records.length = 0;
  const res = await fetch(`${base}/v1/top-n`, { method: "POST", body: "{}" });
  t.assert.equal(res.status, 401);
  t.assert.equal(records.length, 1);
  t.assert.equal(records[0]!.principal, null);
  t.assert.equal(records[0]!.operation, "get_top_n");
  t.assert.equal(records[0]!.status, 401);
});

test("paper ingest is accounted under ingest_paper and requires a key", async (t: TestContext) => {
  records.length = 0;
  const refused = await fetch(`${base}/v1/corpora/cr_corpus_papers/papers`, { method: "POST", body: "{}" });
  t.assert.equal(refused.status, 401);
  const keyed = await fetch(`${base}/v1/corpora/cr_corpus_papers/papers`, {
    method: "POST",
    headers: authed,
    body: "{}",
  });
  t.assert.equal(keyed.status, 400, "a valid key reaches contract validation");
  t.assert.deepEqual(
    records.map((r) => [r.operation, r.principal, r.status]),
    [
      ["ingest_paper", null, 401],
      ["ingest_paper", PRINCIPAL, 400],
    ],
  );
});

test("skills/explainer ingestion and corpus status are accounted under their operation ids and require a key", async (t: TestContext) => {
  records.length = 0;
  const skillsRefused = await fetch(`${base}/v1/corpora/cr_corpus_skills/skills`, { method: "POST", body: "{}" });
  const skillsKeyed = await fetch(`${base}/v1/corpora/cr_corpus_skills/skills`, { method: "POST", headers: authed, body: "{}" });
  const explRefused = await fetch(`${base}/v1/corpora/cr_corpus_gtm/explainers`, { method: "POST", body: "{}" });
  const explKeyed = await fetch(`${base}/v1/corpora/cr_corpus_gtm/explainers`, { method: "POST", headers: authed, body: "{}" });
  const statusRefused = await fetch(`${base}/v1/corpora/cr_corpus_skills`);
  const statusKeyed = await fetch(`${base}/v1/corpora/cr_corpus_skills`, { headers: authed });
  t.assert.equal(skillsRefused.status, 401);
  t.assert.equal(skillsKeyed.status, 400, "a valid key reaches contract validation");
  t.assert.equal(explRefused.status, 401);
  t.assert.equal(explKeyed.status, 400);
  t.assert.equal(statusRefused.status, 401);
  t.assert.equal(statusKeyed.status, 404, "a valid key reaches the handler (stub db has no corpus)");
  t.assert.deepEqual(
    records.map((r) => [r.operation, r.principal, r.status]),
    [
      ["ingest_skills", null, 401],
      ["ingest_skills", PRINCIPAL, 400],
      ["ingest_explainers", null, 401],
      ["ingest_explainers", PRINCIPAL, 400],
      ["get_corpus_status", null, 401],
      ["get_corpus_status", PRINCIPAL, 404],
    ],
  );
});

test("the key-required route stays enforced and is still accounted", async (t: TestContext) => {
  records.length = 0;
  const refused = await fetch(`${base}/v1/policies/cr_pol_abc/versions/1`);
  t.assert.equal(refused.status, 401, "no key is still refused");
  const keyed = await fetch(`${base}/v1/policies/cr_pol_abc/versions/1`, { headers: authed });
  t.assert.equal(keyed.status, 404, "a valid key reaches the handler (no such policy)");
  t.assert.equal(records.length, 2);
  t.assert.deepEqual(
    records.map((r) => [r.operation, r.principal, r.status]),
    [
      ["get_policy", null, 401],
      ["get_policy", PRINCIPAL, 404],
    ],
  );
});

test("retract and tombstone are accounted under their contract operation ids", async (t: TestContext) => {
  records.length = 0;
  const retract = await fetch(`${base}/v1/scores/cr_score_missing/retract`, { method: "POST", headers: authed, body: "{}" });
  const forgotten = await fetch(`${base}/v1/tombstones`, { method: "POST", headers: authed, body: "{}" });
  t.assert.equal(retract.status, 400);
  t.assert.equal(forgotten.status, 400);
  t.assert.deepEqual(
    records.map((r) => [r.operation, r.principal, r.status]),
    [
      ["retract_score", PRINCIPAL, 400],
      ["tombstone", PRINCIPAL, 400],
    ],
  );
});

test("no usage record carries the key value or a request body", async (t: TestContext) => {
  records.length = 0;
  await fetch(`${base}/v1/top-n`, { method: "POST", headers: authed, body: '{"secret":"do-not-log"}' });
  await fetch(`${base}/v1/policies/cr_pol_abc/versions/1`, { headers: authed });
  t.assert.ok(records.length > 0);
  for (const rec of records) {
    const serialized = JSON.stringify(rec);
    t.assert.ok(!serialized.includes(KEY), "a usage record never carries a key value");
    t.assert.ok(!serialized.includes("do-not-log"), "a usage record never carries a request body");
  }
});
