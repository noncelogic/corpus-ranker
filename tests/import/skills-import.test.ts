// CRANK-382 acceptance: the skills-flywheel bundle importer loads skill
// candidates and GTM explainers into the ranker's two corpora over the real
// replica (Postgres + MinIO), is idempotent on re-run, and the ranked read
// path (POST /v1/top-n) returns the items in policy order with per-dimension
// values and the cited evidence.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pgClient } from "../../src/db/client.ts";
import { s3ObjectStore } from "../../src/storage/object-store.ts";
import { topN } from "../../src/api/top-n.ts";
import { importSkillsBundle } from "../../src/import/skills-import.ts";
import { SKILLS_CORPUS_ID, GTM_CORPUS_ID } from "../../src/import/skills-policy.ts";
import { freshDatabase } from "../schema/fresh-db.ts";

function stageBundle(skills: object[], explainers: object[]): string {
  const dir = mkdtempSync(join(tmpdir(), "skills-bundle-"));
  const manifest = JSON.stringify({ bundle_schema: "skills-flywheel-export/v1", counts: { skill_records: skills.length, explainers: explainers.length } }) + "\n";
  const skillsJsonl = skills.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const explJsonl = explainers.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const files: [string, string][] = [["manifest.json", manifest], ["skill-candidates.jsonl", skillsJsonl], ["explainers.jsonl", explJsonl]];
  for (const [name, content] of files) writeFileSync(join(dir, name), content);
  const sums = files.map(([name, content]) => `${createHash("sha256").update(content).digest("hex")}  ${name}`).join("\n") + "\n";
  writeFileSync(join(dir, "SHA256SUMS"), sums);
  return dir;
}

const OBS = "2026-12-11T00:00:00Z";

test("the bundle importer ingests, dedupes, is idempotent, and the top-N read path ranks by policy", { timeout: 600_000 }, async (t) => {
  const db = await freshDatabase(t, { minio: true });
  const client = pgClient(db.databaseUrl());
  t.after(() => client.end());
  const store = s3ObjectStore({ endpoint: db.minioEndpoint!, bucket: "ranker-originals", accessKeyId: "ranker", secretAccessKey: "ranker-local-only" });

  const skills = [
    // A gap-filling promote candidate.
    { record_kind: "x_candidate", identity_key: "https://github.com/cf/audit", title: "Cloudflare security audit skill", intake_source: "x_bookmarks", status: "candidate", domain: "agent-ops", url: "https://github.com/cf/audit", x: { likes: 4034, author: "1", post_created_at: "2026-10-19T00:00:00Z", x_url: "https://x.com/i/status/1" }, curation: { verdict: "promote", fills_gap: "security-audit" }, observed_at: OBS },
    // An unvetted but viral tracker repo.
    { record_kind: "tracker_repo", identity_key: "https://github.com/leon/taste", title: "leon/taste", intake_source: "tracker_scan", status: "seen", url: "https://github.com/leon/taste", github: { found: true, stars: 128141, forks: 10, license: "MIT", archived: false, pushed_at: "2026-12-10T00:00:00Z", is_fork: false }, observed_at: OBS },
    // A dead repo (evidence, not omitted).
    { record_kind: "tracker_repo", identity_key: "https://github.com/gone/x", title: "gone/x", intake_source: "tracker_scan", status: "seen", url: "https://github.com/gone/x", github: { found: false }, observed_at: OBS },
    // A false positive.
    { record_kind: "x_candidate", identity_key: "https://x.com/i/status/9", title: "a people-search product launch", intake_source: "x_bookmarks", status: "candidate", domain: "agent-ops", x: { likes: 4270, author: "2", post_created_at: "2026-10-26T00:00:00Z", x_url: "https://x.com/i/status/9" }, curation: { verdict: "false_positive", non_skill: true }, observed_at: OBS },
  ];
  const explainers = [
    { identity_key: "explainer:buffett", title: "Warren Buffett decision making", source: "r/coolguides", technique: "nine-question decision process", observations: [{ date: "2026-12-09", upvotes: "1.6K" }], excluded: false, observed_at: OBS },
    { identity_key: "explainer:herbs", title: "flavoring with fresh herbs", source: "r/coolguides", technique: "mostly reference; excluded", observations: [{ date: "2026-12-08", upvotes: "1.1K" }], excluded: true, observed_at: OBS },
  ];
  const dir = stageBundle(skills, explainers);

  const r1 = await importSkillsBundle(dir, client, store);
  assert.equal(r1.skills.itemsCreated, 4);
  assert.equal(r1.skills.scores, 4);
  assert.equal(r1.explainers.itemsCreated, 2);
  assert.deepEqual(r1.errors, []);

  const counts = async () => ({
    items: Number((await client.query<{ n: string }>("select count(*) n from items"))[0]!.n),
    scores: Number((await client.query<{ n: string }>("select count(*) n from score_events"))[0]!.n),
    originals: Number((await client.query<{ n: string }>("select count(*) n from originals"))[0]!.n),
  });
  const after1 = await counts();
  assert.deepEqual(after1, { items: 6, scores: 6, originals: 6 });

  // Idempotent: re-importing the same bundle adds nothing.
  const r2 = await importSkillsBundle(dir, client, store);
  assert.deepEqual(await counts(), after1);
  assert.equal(r2.skills.scores, 4); // reports what it would write; the DB on-conflict keeps one.

  // The object store holds the captured bytes (originals are durable).
  const [anyOriginal] = await client.query<{ content_hash: string }>("select content_hash from originals limit 1");
  assert.ok(await store.get(anyOriginal!.content_hash), "captured bytes are retrievable");

  // Ranked read path: skills top-N in policy order.
  const res = await topN(JSON.stringify({ corpus_id: SKILLS_CORPUS_ID, policy_name: "skills-fit", query: { subject: "all" }, n: 10 }), { db: client, now: () => new Date() });
  assert.equal(res.status, 200);
  const body = res.body as { policy_id: string; policy_version: number; entries: { item_id: string; rank: number; title: string; composite: number; dimension_values: Record<string, number> }[] };
  assert.equal(body.policy_id, "cr_pol_skills");
  assert.equal(body.policy_version, 1);
  // The gap-filling promote candidate ranks first; the dead repo sinks lowest;
  // the false positive ranks below the genuine (if unvetted) repo.
  assert.match(body.entries[0]!.title, /security audit/i);
  assert.match(body.entries.at(-1)!.title, /gone\/x/);
  const rankOf = (re: RegExp) => body.entries.find((e) => re.test(e.title))!.rank;
  assert.ok(rankOf(/people-search/i) > rankOf(/leon\/taste/), "the false positive ranks below the genuine repo");
  // Each entry carries its per-dimension values (explainability).
  assert.deepEqual(Object.keys(body.entries[0]!.dimension_values).sort(), ["Artefact quality & traction", "Freshness & maintenance", "Gap fit", "Provenance", "Safety-validity flag"]);
  assert.equal(body.entries[0]!.dimension_values["Gap fit"], 5);

  // GTM explainers: the decision model outranks the excluded reference image.
  const g = await topN(JSON.stringify({ corpus_id: GTM_CORPUS_ID, policy_name: "gtm-relevance", query: { subject: "all" }, n: 10 }), { db: client, now: () => new Date() });
  const gb = g.body as { entries: { title: string }[] };
  assert.match(gb.entries[0]!.title, /Buffett/);
  assert.match(gb.entries.at(-1)!.title, /herbs/);
});
