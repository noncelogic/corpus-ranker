// CR usage-accounting acceptance: the server emits one structured usage record
// per handled API request, naming the principal the request's API key resolves
// to (even on routes that do not require a key, so a keyed caller is always
// attributable), the operation, the method, the status, the time and the
// wall-clock latency — and never a key value or a request body. The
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

test("a keyed request is accounted to its principal even on a route that requires no key", async (t: TestContext) => {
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

test("an unkeyed request is accounted with a null principal", async (t: TestContext) => {
  records.length = 0;
  await fetch(`${base}/v1/top-n`, { method: "POST", body: "{}" });
  t.assert.equal(records.length, 1);
  t.assert.equal(records[0]!.principal, null);
  t.assert.equal(records[0]!.operation, "get_top_n");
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
