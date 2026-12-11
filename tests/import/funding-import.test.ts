// CRANK-382 acceptance: the grants-tracker direct-DB import runner loads one
// staged grants-tracker CSV export into the ranker's funding corpus over the
// real replica (Postgres + MinIO), deduplicates programs on their URL, uploads
// each row's exact bytes as a content-addressed Original, writes no scores (the
// tracker carries no intake score), and is idempotent on re-run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pgClient } from "../../src/db/client.ts";
import { s3ObjectStore } from "../../src/storage/object-store.ts";
import { FUNDING_CORPUS_ID } from "../../src/funding/funding-fit.ts";
import { GRANTS_FILE, importFundingTracker } from "../../src/import/funding-import.ts";
import { freshDatabase } from "../schema/fresh-db.ts";

// Juno's live tracker header set; the dedup URL is the Apply link. The last two
// rows prove the runner's behaviour: a duplicate program URL (same program,
// trailing slash and case aside) adds a second Original to one Item, and a
// prose Apply link ("to be confirmed") is reported and skipped.
const CSV = [
  "Program,What it offers,Eligibility,Needs shipped product?,Deadline,Status,Next action,Apply link,Last updated,Notes",
  "Example Open Research Grant,Up to $50k,Independent researchers,No,2026-12-15,Researching,Draft the concept note,https://grants.example.org/open-research,2026-11-02,Fits the memory work",
  "Synthetic Fellowship,Stipend,Early-career,No,,Shortlisted,Prepare references,https://fellowship.example.net/apply,2026-11-03,Rolling intake",
  "Example Open Research Grant (2027 call),Up to $60k,Independent researchers,No,2027-02-01,Applying,Submit,https://Grants.Example.org/open-research/,2026-11-12,Same program as the 2026 row",
  "Unverified Lead,Unknown,Unknown,Unknown,,Researching,Find the program page,to be confirmed,2026-11-05,No URL yet",
  "",
].join("\n");

function stageExport(): string {
  const dir = mkdtempSync(join(tmpdir(), "funding-export-"));
  writeFileSync(join(dir, GRANTS_FILE), CSV);
  const sums = `${createHash("sha256").update(CSV).digest("hex")}  ${GRANTS_FILE}\n`;
  writeFileSync(join(dir, "SHA256SUMS"), sums);
  return dir;
}

test("the funding runner ingests, dedupes on URL, uploads originals, writes no scores, and is idempotent", { timeout: 600_000 }, async (t) => {
  const db = await freshDatabase(t, { minio: true });
  const client = pgClient(db.databaseUrl());
  t.after(() => client.end());
  const store = s3ObjectStore({ endpoint: db.minioEndpoint!, bucket: "ranker-originals", accessKeyId: "ranker", secretAccessKey: "ranker-local-only" });

  const dir = stageExport();
  const r1 = await importFundingTracker(dir, client, store);
  // Four data rows: two distinct programs (one seen twice), one skipped prose URL.
  assert.deepEqual(r1.counts, { records: 4, itemsCreated: 2, originalsCreated: 3, duplicates: 1, errors: 1 });
  assert.deepEqual(r1.errors, [{ file: GRANTS_FILE, line: 5, message: "row has an unreadable program URL: to be confirmed" }]);

  const counts = async () => ({
    items: Number((await client.query<{ n: string }>("select count(*) n from items"))[0]!.n),
    originals: Number((await client.query<{ n: string }>("select count(*) n from originals"))[0]!.n),
    scores: Number((await client.query<{ n: string }>("select count(*) n from score_events"))[0]!.n),
    itemOriginals: Number((await client.query<{ n: string }>("select count(*) n from item_originals"))[0]!.n),
  });
  // Two programs, three originals, and NO scores (funding has no intake score).
  assert.deepEqual(await counts(), { items: 2, originals: 3, scores: 0, itemOriginals: 3 });

  // Both items live in the funding corpus as `program` items.
  const items = await client.query<{ item_type: string; corpus_id: string }>("select item_type, corpus_id from items");
  assert.ok(items.every((i) => i.item_type === "program" && i.corpus_id === FUNDING_CORPUS_ID));

  // The duplicate program URL is one Item resting on two Originals.
  const [grant] = await client.query<{ id: string; n: string }>(
    "select i.id, count(io.*) n from items i join item_originals io on io.item_id = i.id where i.title = $1 group by i.id",
    ["Example Open Research Grant"],
  );
  assert.equal(grant!.n, "2", "the 2026 and 2027 rows rest on one program Item");

  // The object store holds the captured bytes (originals are durable).
  const [anyOriginal] = await client.query<{ content_hash: string }>("select content_hash from originals limit 1");
  assert.ok(await store.get(anyOriginal!.content_hash), "captured bytes are retrievable");

  // Idempotent: re-importing the same export adds nothing.
  const before = await counts();
  const r2 = await importFundingTracker(dir, client, store);
  assert.deepEqual(r2.counts, r1.counts, "reports what it would write; the DB on-conflict keeps one of each");
  assert.deepEqual(await counts(), before);
});
