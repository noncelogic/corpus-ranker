// Re-score active paper items under paper-rubric v2.
//
// v2 is inserted as a new policy row. v1 is read before and after and must be
// unchanged. Scores are posted to POST /v1/scores, citing version 2. A run is
// idempotent on scored_at: an item that already has a live v2 score from
// program:paper-judge at that timestamp is skipped, so a re-apply resumes.
// Dry-run scores a sample in process and prints the projected distribution.
// It does not insert the policy and does not post.
import { readFile, rename, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { deepEqual } from "../contracts/json-schema.ts";
import type { Queryable } from "../db/client.ts";
import { pgClient } from "../db/client.ts";
import { judgePaper, PAPER_JUDGE_IDENTITY, type JudgePaper } from "../judge/paper-judge.ts";
import { composite, type Policy } from "../kernel/index.ts";
import { PAPER_RUBRIC_ID, PAPER_RUBRIC_NAME, paperRubricV2 } from "./paper-rubric.ts";

export const PAPER_RUBRIC_V2 = 2;
const PUBLISHED_BY = "agent:paper-rescore";
const PUBLISHED_AT = "2026-12-13T00:00:00Z";
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const DIMENSIONS = ["Focus fit", "Rigor", "Novelty", "Source credibility"] as const;

export interface RescoreCursor {
  scored_at: string;
  after_id: string | null;
}

export interface ProjectedScore {
  item_id: string;
  composite: number;
  dimensions: Record<string, number>;
}

export interface RescoreDeps {
  db: Queryable;
  now: () => Date;
  postScore?: (body: unknown) => Promise<{ status: number; body: unknown }>;
  readCursor?: () => Promise<RescoreCursor | null>;
  writeCursor?: (cursor: RescoreCursor) => Promise<void>;
  log?: (line: string) => void;
}

export interface RescoreConfig {
  corpusId: string;
  dryRun: boolean;
  batchSize: number;
  sampleSize: number;
  /** Required for a live run. Every score in the run uses this timestamp, which is the resume key. */
  scoredAt?: string;
}

export interface RescoreReport {
  dry_run: boolean;
  posted: number;
  skipped: number;
  sample: number;
  distribution: string;
}

type PaperRow = {
  id: string;
  title: string;
  summary: string | null;
  canonical_fields: Record<string, unknown>;
  original_id: string | null;
};

interface PolicyRow {
  corpus_id: string;
  name: string;
  dimensions: unknown;
  judge_config: unknown;
  composite_rule: unknown;
  supersedes_version: number | null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function paperOf(row: PaperRow): JudgePaper {
  const fields = row.canonical_fields ?? {};
  return {
    item_id: row.id,
    title: row.title,
    summary: row.summary,
    abstract: typeof fields.abstract === "string" ? fields.abstract : null,
    categories: strings(fields.categories),
    venue: typeof fields.venue === "string" ? fields.venue : null,
    authors: strings(fields.authors),
    original_id: row.original_id,
  };
}

/** One screen of the sample: per-dimension counts and the composite spread. */
export function formatDistribution(corpusId: string, rows: readonly ProjectedScore[]): string {
  const lines = [`paper-rubric v2 dry-run corpus=${corpusId} sample=${rows.length} wrote=0`];
  for (const name of DIMENSIONS) {
    const counts = [0, 0, 0, 0, 0];
    for (const row of rows) {
      const value = row.dimensions[name];
      if (value !== undefined && value >= 1 && value <= 5) counts[value - 1]! += 1;
    }
    lines.push(`${name}  1:${counts[0]} 2:${counts[1]} 3:${counts[2]} 4:${counts[3]} 5:${counts[4]}`);
  }
  const composites = rows.map((row) => row.composite);
  const distinct = new Set(composites).size;
  const min = composites.length === 0 ? 0 : Math.min(...composites);
  const max = composites.length === 0 ? 0 : Math.max(...composites);
  lines.push(`composite min=${min} max=${max} distinct=${distinct}`);
  return lines.join("\n");
}

const RULES = ["dimensions", "judge_config", "composite_rule"] as const;

function sameRules(stored: PolicyRow, policy: Policy): boolean {
  return stored.corpus_id === policy.corpus_id
    && stored.name === policy.name
    && stored.supersedes_version === policy.supersedes_version
    && RULES.every((field) => deepEqual(stored[field], policy[field]));
}

async function readPolicy(db: Queryable, version: number): Promise<PolicyRow | null> {
  const [row] = await db.query<{ policy: PolicyRow | null }>(
    `select (select json_build_object(
        'corpus_id', corpus_id, 'name', name, 'dimensions', dimensions,
        'judge_config', judge_config, 'composite_rule', composite_rule,
        'supersedes_version', supersedes_version)
       from policies where id = $1 and version = $2) as policy`,
    [PAPER_RUBRIC_ID, version],
  );
  return row?.policy ?? null;
}

/** Insert v2 when it is absent. Refuse when the stored v2 is not this rubric. Never write v1. */
export async function publishPaperRubricV2(db: Queryable, corpusId: string): Promise<"created" | "present"> {
  const policy = paperRubricV2({ corpusId, createdBy: PUBLISHED_BY, createdAt: PUBLISHED_AT });
  const before = await readPolicy(db, 1);
  if (!before) throw new Error(`policy ${PAPER_RUBRIC_ID} version 1 is not stored; refusing to publish v2`);
  if (before.corpus_id !== corpusId) {
    throw new Error(`policy ${PAPER_RUBRIC_ID} version 1 belongs to corpus ${before.corpus_id}, not ${corpusId}`);
  }
  const existing = await readPolicy(db, PAPER_RUBRIC_V2);
  if (existing !== null && !sameRules(existing, policy)) {
    throw new Error(`stored ${PAPER_RUBRIC_NAME} v2 does not match the rubric this job scores under; refusing to post scores`);
  }
  if (existing === null) {
    await db.query(
      `insert into policies (id, version, name, corpus_id, dimensions, judge_config, composite_rule, created_by, created_at, supersedes_version)
       values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9::timestamptz, 1)
       on conflict (id, version) do nothing`,
      [
        policy.id,
        policy.version,
        policy.name,
        policy.corpus_id,
        JSON.stringify(policy.dimensions),
        JSON.stringify(policy.judge_config),
        JSON.stringify(policy.composite_rule),
        policy.created_by,
        policy.created_at,
      ],
    );
  }
  const after = await readPolicy(db, 1);
  if (!deepEqual(before, after)) throw new Error("paper-rubric v1 changed while publishing v2");
  const stored = await readPolicy(db, PAPER_RUBRIC_V2);
  if (!stored || !sameRules(stored, policy)) {
    throw new Error(`stored ${PAPER_RUBRIC_NAME} v2 does not match the rubric this job scores under; refusing to post scores`);
  }
  return existing === null ? "created" : "present";
}

async function listPapers(db: Queryable, corpusId: string, afterId: string | null, limit: number): Promise<PaperRow[]> {
  return db.query<PaperRow>(
    `select i.id, i.title, i.summary, i.canonical_fields,
            (select io.original_id from item_originals io where io.item_id = i.id order by io.original_id limit 1) as original_id
       from items i
      where i.corpus_id = $1 and i.item_type = 'paper' and i.status = 'active'
        and not exists (select 1 from tombstones t where t.target_id = i.id or i.id = any (t.tombstoned_item_ids))
        and ($2::text is null or i.id > $2)
      order by i.id
      limit $3`,
    [corpusId, afterId, limit],
  );
}

async function alreadyScored(db: Queryable, itemId: string, scoredAt: string): Promise<boolean> {
  const [row] = await db.query<{ scored: boolean }>(
    `select exists (
       select 1 from score_events s
        where s.item_id = $1 and s.policy_id = $2 and s.policy_version = $3
          and s.scored_at = $4::timestamptz
          and s.scorer->>'identity' = $5
          and not exists (select 1 from score_retractions r where r.score_event_id = s.id)
     ) as scored`,
    [itemId, PAPER_RUBRIC_ID, PAPER_RUBRIC_V2, scoredAt, PAPER_JUDGE_IDENTITY],
  );
  return row?.scored === true;
}

function project(policy: Policy, row: PaperRow): ProjectedScore {
  const judged = judgePaper(policy, paperOf(row));
  return {
    item_id: row.id,
    composite: composite(policy, judged.dimension_scores),
    dimensions: Object.fromEntries(judged.dimension_scores.map((d) => [d.dimension, d.value])),
  };
}

/**
 * Publish v2 (unless this is a dry-run) and score active papers, or print a
 * sample distribution and write nothing.
 */
export async function runPaperRescore(config: RescoreConfig, deps: RescoreDeps): Promise<RescoreReport> {
  const log = deps.log ?? ((line) => console.log(line));
  const policy = paperRubricV2({ corpusId: config.corpusId, createdBy: PUBLISHED_BY, createdAt: PUBLISHED_AT });
  if (config.dryRun) {
    const rows = await listPapers(deps.db, config.corpusId, null, config.sampleSize);
    const projected = rows.map((row) => project(policy, row));
    const distribution = formatDistribution(config.corpusId, projected);
    log(distribution);
    return { dry_run: true, posted: 0, skipped: 0, sample: projected.length, distribution };
  }
  if (config.scoredAt === undefined || !DATE_TIME.test(config.scoredAt) || Number.isNaN(Date.parse(config.scoredAt))) {
    throw new Error("a live rescore requires RANKER_RESCORE_SCORED_AT as an ISO-8601 timestamp");
  }
  if (Date.parse(config.scoredAt) > deps.now().getTime()) {
    throw new Error(`RANKER_RESCORE_SCORED_AT ${config.scoredAt} is in the future`);
  }
  if (deps.postScore === undefined) throw new Error("a live rescore requires a score poster");
  const published = await publishPaperRubricV2(deps.db, config.corpusId);
  log(`paper-rubric v2 ${published}`);

  let cursor = (await deps.readCursor?.()) ?? null;
  if (cursor !== null && cursor.scored_at !== config.scoredAt) cursor = null;
  let afterId = cursor?.after_id ?? null;
  const write = deps.writeCursor ?? (async () => {});
  await write({ scored_at: config.scoredAt, after_id: afterId });

  let posted = 0;
  let skipped = 0;
  for (;;) {
    const rows = await listPapers(deps.db, config.corpusId, afterId, config.batchSize);
    if (rows.length === 0) break;
    for (const row of rows) {
      if (await alreadyScored(deps.db, row.id, config.scoredAt)) {
        skipped += 1;
      } else {
        const judged = judgePaper(policy, paperOf(row));
        const res = await deps.postScore({
          item_id: row.id,
          policy_id: policy.id,
          policy_version: policy.version,
          dimension_scores: judged.dimension_scores,
          scorer: judged.scorer,
          source_blind: false,
          scored_at: config.scoredAt,
        });
        if (res.status !== 201) {
          const code = typeof res.body === "object" && res.body !== null && "error" in res.body ? String((res.body as { error: unknown }).error) : "error";
          throw new Error(`POST /v1/scores for ${row.id} returned ${res.status} ${code}`);
        }
        posted += 1;
      }
      afterId = row.id;
      await write({ scored_at: config.scoredAt, after_id: afterId });
    }
  }
  log(`paper-rubric v2 rescore posted=${posted} skipped=${skipped} scored_at=${config.scoredAt}`);
  return { dry_run: false, posted, skipped, sample: 0, distribution: "" };
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") throw new Error(`${name} is required`);
  return value.trim();
}

function flag(value: string | undefined): boolean {
  return value !== undefined && /^(1|true|yes)$/i.test(value.trim());
}

function positiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${value} is not a positive integer`);
  return parsed;
}

async function readCursorFile(path: string): Promise<RescoreCursor | null> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as RescoreCursor;
    if (typeof parsed?.scored_at !== "string") return null;
    return { scored_at: parsed.scored_at, after_id: typeof parsed.after_id === "string" ? parsed.after_id : null };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

async function writeCursorFile(path: string, cursor: RescoreCursor): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(cursor), "utf8");
  await rename(tmp, path);
}

async function runFromEnv(): Promise<void> {
  const dryRun = flag(process.env.RANKER_RESCORE_DRY_RUN);
  const corpusId = process.env.RANKER_CORPUS_ID?.trim() || "cr_corpus_papers";
  const databaseUrl = requiredEnv("RANKER_DATABASE_URL");
  if (!dryRun) {
    requiredEnv("RANKER_API_URL");
    requiredEnv("RANKER_API_KEY");
    requiredEnv("RANKER_RESCORE_SCORED_AT");
  }
  const db = pgClient(databaseUrl);
  try {
    const report = await runPaperRescore(
      {
        corpusId,
        dryRun,
        batchSize: positiveInt(process.env.RANKER_RESCORE_BATCH, 25),
        sampleSize: positiveInt(process.env.RANKER_RESCORE_SAMPLE, 40),
        scoredAt: process.env.RANKER_RESCORE_SCORED_AT?.trim(),
      },
      {
        db,
        now: () => new Date(),
        postScore: dryRun
          ? undefined
          : async (body) => {
              const api = requiredEnv("RANKER_API_URL").replace(/\/+$/, "");
              const key = requiredEnv("RANKER_API_KEY");
              const res = await fetch(`${api}/v1/scores`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
                body: JSON.stringify(body),
              });
              return { status: res.status, body: await res.json() };
            },
        readCursor: () => readCursorFile(process.env.RANKER_RESCORE_CURSOR?.trim() || "/tmp/paper-rescore-cursor.json"),
        writeCursor: (cursor) => writeCursorFile(process.env.RANKER_RESCORE_CURSOR?.trim() || "/tmp/paper-rescore-cursor.json", cursor),
      },
    );
    if (!report.dry_run) console.log(JSON.stringify({ posted: report.posted, skipped: report.skipped }));
  } finally {
    await db.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runFromEnv().catch((err: unknown) => {
    console.error((err as Error).message);
    process.exit(1);
  });
}
