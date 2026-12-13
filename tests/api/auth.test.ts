// Every /v1 route requires a valid per-principal API key. /healthz and /readyz
// stay open. A missing key is 401 before the handler reads the database; a
// valid key reaches the handler.
import { after, test } from "node:test";
import type { AddressInfo } from "node:net";
import { createServer } from "../../src/server.ts";
import type { Db } from "../../src/db/client.ts";
import type { ObjectStore } from "../../src/storage/object-store.ts";

const KEY = "auth-test-key-not-a-real-secret";
const queries: string[] = [];
const db: Db = {
  query: async (text: string) => {
    queries.push(text);
    return [];
  },
  transaction: async (fn) => fn({ query: async (text: string) => {
    queries.push(text);
    return [];
  } }),
  end: async () => {},
};
const store: ObjectStore = {
  put: async () => {},
  get: async () => null,
  delete: async () => {},
  uri: (key) => `s3://unused/${key}`,
  ping: async () => {},
};
const server = createServer(
  {
    host: "127.0.0.1",
    port: 0,
    databaseUrl: "postgres://unused:unused@127.0.0.1:1/unused",
    objectStore: { endpoint: "http://unused", bucket: "b", accessKeyId: "x", secretAccessKey: "y" },
    apiKeys: new Map([["juno", KEY]]),
  },
  { db, store, now: () => new Date("2026-12-13T00:00:00.000Z") },
);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => new Promise<void>((resolve) => server.close(() => resolve())));

const authed = { authorization: `Bearer ${KEY}` };

// Implemented /v1 routes. Bodies are deliberately invalid so a valid key stops
// at contract validation (400) or at an empty read (404), never at 401.
const routes: { name: string; method: string; path: string; body?: string; authedStatus: number }[] = [
  { name: "capture", method: "POST", path: "/v1/corpora/cr_corpus_papers/originals", body: "{}", authedStatus: 400 },
  { name: "ingest_paper", method: "POST", path: "/v1/corpora/cr_corpus_papers/papers", body: "{}", authedStatus: 400 },
  { name: "score", method: "POST", path: "/v1/scores", body: "{}", authedStatus: 400 },
  { name: "retract_score", method: "POST", path: "/v1/scores/cr_score_missing/retract", body: "{}", authedStatus: 400 },
  { name: "tombstone", method: "POST", path: "/v1/tombstones", body: "{}", authedStatus: 400 },
  { name: "get_top_n", method: "POST", path: "/v1/top-n", body: "{}", authedStatus: 400 },
  { name: "get_policy", method: "GET", path: "/v1/policies/cr_pol_paper/versions/1", authedStatus: 404 },
  { name: "explain_score", method: "GET", path: "/v1/items/cr_item_missing/explain?policy_id=cr_pol_paper", authedStatus: 404 },
  { name: "unmatched", method: "POST", path: "/v1/no-such", body: "{}", authedStatus: 404 },
];

test("a missing or wrong key is 401 on every /v1 route and does not touch the database", async (t) => {
  for (const route of routes) {
    for (const [name, headers] of [
      ["no key", undefined],
      ["wrong key", { authorization: "Bearer not-the-key" }],
      ["bare key", { authorization: KEY }],
    ] as const) {
      queries.length = 0;
      const res = await fetch(`${base}${route.path}`, { method: route.method, headers, body: route.body });
      t.assert.equal(res.status, 401, `${route.name} ${name}`);
      const body = (await res.json()) as { error: string; message: string };
      t.assert.equal(body.error, "unauthenticated", `${route.name} ${name}`);
      t.assert.equal(JSON.stringify(body).includes(KEY), false, "the refusal does not echo a key");
      t.assert.deepEqual(queries, [], `${route.name} ${name} does not query`);
    }
  }
});

test("a valid key reaches the handler", async (t) => {
  for (const route of routes) {
    const res = await fetch(`${base}${route.path}`, {
      method: route.method,
      headers: { ...authed, "content-type": "application/json" },
      body: route.body,
    });
    t.assert.equal(res.status, route.authedStatus, route.name);
  }
});

test("health and readiness probes stay open without a key", async (t) => {
  const live = await fetch(`${base}/healthz`);
  t.assert.equal(live.status, 200);
  const ready = await fetch(`${base}/readyz`);
  t.assert.equal(ready.status, 200);
  t.assert.equal(((await ready.json()) as { status: string }).status, "ready");
});
