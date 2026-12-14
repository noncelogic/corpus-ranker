// Submit the daily research-paper corpus to Corpus Ranker over the authenticated
// ingest_paper REST API, making the Ranker the operational tracking and score
// authority for papers (DEVOPS: papers Corpus Ranker cutover). This is the durable
// client Juno's jump-box cron runs as `juno` against the ClusterIP API; the weekly
// JSONL stays raw capture/evidence + a registry watermark only.
//
// For each record it:
//   - verifies the checksummed bundle (fails closed on a hash mismatch),
//   - classifies a preprint vs a publication transition (published:true + supersedes
//     + a vN version + a journal_ref — the same trigger the importer uses),
//   - reads the item's live v2 state through explain_score and attaches a v2
//     program:paper-judge score (the one checked-in deterministic rubric core,
//     src/judge/paper-judge.ts) ONLY when the item has no live v2 score, so a
//     re-score run (2026-12-13) is never duplicated and a retry is a no-op,
//   - submits through ingest_paper in batches of at most 100 papers,
//   - fails closed on any hash, auth, network, or non-2xx API error and never
//     prints a key,
//   - emits one machine-readable JSON line per record and a final counts line.
//
// A `--read` mode is the consolidation read path: for arbitrary arXiv ids it
// computes the deterministic item id and reads explain_score, emitting the v1 and
// v2 composites/dimensions as JSON lines (no new endpoint — explain covers it).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { judgePaper, PAPER_JUDGE_IDENTITY } from "../judge/paper-judge.ts";
import { composite, type DimensionScore, type Policy, type Scorer } from "../kernel/index.ts";
import { normalizeArxivId, shortId } from "./jsonl-importer.ts";
import { PAPER_RUBRIC_ID, paperRubricV2 } from "./paper-rubric.ts";

const PAPER_RUBRIC_V2 = 2;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_BATCH = 100;
const VERSION = /^v[1-9][0-9]*$/;

export interface SubmitConfig {
  apiUrl: string;
  apiKey: string;
  corpusId: string;
  /** Directory holding the weekly JSONL files and registry.json. */
  bundleDir: string;
  /** Weekly JSONL file names, relative to bundleDir. */
  files: string[];
  /** Every v2 score this run records uses this timestamp (the score-event idempotency key). */
  scoredAt: string;
  dryRun: boolean;
  batchSize: number;
}

export interface SubmitDeps {
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

export interface SubmitCounts {
  records: number;
  created: number;
  updated: number;
  unchanged: number;
  rejected: number;
  scored: number;
  transitions: number;
  errors: number;
}

interface PaperRecord {
  arxiv_id: string;
  title: string;
  authors?: unknown;
  abstract?: unknown;
  sources?: unknown;
  published?: unknown;
  supersedes?: unknown;
  version?: unknown;
  journal_ref?: unknown;
}

interface IngestScore {
  policy_id: string;
  policy_version: number;
  dimension_scores: DimensionScore[];
  scorer: Scorer;
  source_blind: boolean;
  scored_at: string;
}

interface IngestPaper {
  arxiv_id: string;
  title: string;
  authors?: string[];
  abstract?: string;
  venue?: string;
  source: { source_kind: "feed"; source: string };
  // Present only for a publication transition; the server creates/matches the
  // publication_version item and leaves the preprint row as it is.
  publication?: { version: string; journal_ref: string; supersedes: string };
  score?: IngestScore;
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** The deterministic item id for a record, matching the importer and ingest_paper. */
export function itemIdFor(corpusId: string, arxivId: string, transition: { version: string } | null): string {
  return transition
    ? shortId("cr_item_", corpusId, arxivId, "publication", transition.version)
    : shortId("cr_item_", corpusId, arxivId);
}

/** Whether a record is a valid publication transition (the importer's trigger). */
function transitionOf(rec: PaperRecord, arxivId: string): { version: string; journal_ref: string; supersedes: string } | null {
  if (rec.published !== true || typeof rec.supersedes !== "string") return null;
  const version = typeof rec.version === "string" && VERSION.test(rec.version) ? rec.version : null;
  const journalRef = typeof rec.journal_ref === "string" ? rec.journal_ref.trim() : "";
  if (!version || journalRef === "" || normalizeArxivId(rec.supersedes) !== arxivId) return null;
  return { version, journal_ref: rec.journal_ref as string, supersedes: rec.supersedes };
}

/** The v2 score for a paper, from the one deterministic rubric core. */
function scoreFor(policy: Policy, itemId: string, rec: PaperRecord, venue: string | undefined, scoredAt: string): IngestScore {
  const judged = judgePaper(policy, {
    item_id: itemId,
    title: rec.title,
    summary: null,
    abstract: typeof rec.abstract === "string" ? rec.abstract : null,
    categories: [],
    venue: venue ?? null,
    authors: strings(rec.authors),
    original_id: null,
  });
  return {
    policy_id: PAPER_RUBRIC_ID,
    policy_version: PAPER_RUBRIC_V2,
    dimension_scores: judged.dimension_scores,
    scorer: judged.scorer,
    source_blind: false,
    scored_at: scoredAt,
  };
}

function poster(apiUrl: string, apiKey: string, doFetch: typeof fetch) {
  const base = apiUrl.replace(/\/+$/, "");
  return async (method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; body: unknown }> => {
    try {
      const res = await doFetch(`${base}${path}`, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await res.text();
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        // A non-JSON answer is reported by its status alone; contents are never logged.
      }
      return { status: res.status, body: parsed };
    } catch {
      return { status: 0, body: null }; // network error or timeout
    }
  };
}

/** True when the item already has a live (not retracted) v2 program:paper-judge score. */
function hasLiveV2(explain: { status: number; body: unknown }): boolean {
  if (explain.status !== 200) return false;
  const events = (explain.body as { score_events?: unknown[] }).score_events ?? [];
  const retracted = new Set(
    ((explain.body as { evidence_state?: { id: string; state: string }[] }).evidence_state ?? [])
      .filter((e) => e.state === "retracted")
      .map((e) => e.id),
  );
  return events.some((e) => {
    const ev = e as { id: string; policy_version: number; scorer?: { identity?: string }; retracted_at?: string | null };
    return ev.policy_version === PAPER_RUBRIC_V2 && ev.scorer?.identity === PAPER_JUDGE_IDENTITY && !ev.retracted_at && !retracted.has(ev.id);
  });
}

/** Verify the bundle's SHA-256 against the declared digest. Fails closed. */
export function verifyBundle(tarPath: string, expectedSha256: string): void {
  const hash = createHash("sha256").update(readFileSync(tarPath)).digest("hex");
  if (hash !== expectedSha256.toLowerCase()) {
    throw new Error("bundle sha256 mismatch: refusing to submit");
  }
}

/** Run the daily submission. Resolves with the counts; errors > 0 or a thrown error means the run failed. */
export async function runDailyPaperSubmit(config: SubmitConfig, deps: SubmitDeps = {}): Promise<SubmitCounts> {
  const doFetch = deps.fetch ?? fetch;
  const log = deps.log ?? ((line: string) => process.stdout.write(line + "\n"));
  const call = poster(config.apiUrl, config.apiKey, doFetch);
  const policy = paperRubricV2({ corpusId: config.corpusId, createdBy: "agent:research-aggregation", createdAt: config.scoredAt });
  const counts: SubmitCounts = { records: 0, created: 0, updated: 0, unchanged: 0, rejected: 0, scored: 0, transitions: 0, errors: 0 };

  type Prepared = { arxivId: string; itemId: string; isTransition: boolean; paper: IngestPaper };
  const prepared: Prepared[] = [];

  for (const file of config.files) {
    const raw = readFileSync(join(config.bundleDir, file), "utf8");
    for (const line of raw.split("\n")) {
      if (line.trim() === "") continue;
      counts.records++;
      let rec: PaperRecord;
      try {
        rec = JSON.parse(line) as PaperRecord;
      } catch {
        counts.errors++;
        log(JSON.stringify({ event: "record", step: "parse", error: "invalid JSON" }));
        continue;
      }
      const arxivId = typeof rec.arxiv_id === "string" ? normalizeArxivId(rec.arxiv_id) : undefined;
      if (arxivId === undefined || typeof rec.title !== "string" || rec.title.trim() === "") {
        counts.errors++;
        log(JSON.stringify({ event: "record", step: "validate", arxiv_id: rec.arxiv_id ?? null, error: "missing arxiv_id or title" }));
        continue;
      }
      const transition = transitionOf(rec, arxivId);
      const itemId = itemIdFor(config.corpusId, arxivId, transition);
      const venue = transition ? transition.journal_ref : undefined;

      // Decide whether this item needs a v2 score: only when it has none live.
      const explain = await call("GET", `/v1/items/${itemId}/explain?policy_id=${PAPER_RUBRIC_ID}`);
      if (explain.status !== 200 && explain.status !== 404) {
        counts.errors++;
        log(JSON.stringify({ event: "record", step: "explain", arxiv_id: arxivId, status: explain.status }));
        continue; // fail closed: do not submit when the read path is unhealthy
      }
      const needsScore = !hasLiveV2(explain);

      const paper: IngestPaper = {
        arxiv_id: arxivId,
        title: rec.title.trim(),
        source: { source_kind: "feed", source: strings(rec.sources).join(",") || "research-report-aggregation" },
      };
      const authors = strings(rec.authors);
      if (authors.length > 0) paper.authors = authors;
      if (typeof rec.abstract === "string" && rec.abstract !== "") paper.abstract = rec.abstract;
      if (venue !== undefined && venue !== "") paper.venue = venue;
      if (transition) paper.publication = transition;
      if (needsScore) paper.score = scoreFor(policy, itemId, rec, venue, config.scoredAt);

      prepared.push({ arxivId, itemId, isTransition: transition !== null, paper });
    }
  }

  if (config.dryRun) {
    const toScore = prepared.filter((p) => p.paper.score);
    log(
      JSON.stringify({
        event: "dry_run",
        records: counts.records,
        to_submit: prepared.length,
        to_score: toScore.length,
        transitions: prepared.filter((p) => p.isTransition).length,
        projected_composite_sample: toScore.slice(0, 5).map((p) => ({
          arxiv_id: p.arxivId,
          composite: Number(composite(policy, p.paper.score!.dimension_scores).toFixed(4)),
        })),
      }),
    );
    return counts;
  }

  // Submit in batches of at most MAX_BATCH. A batch keeps its prepared order so
  // each result maps back to its record.
  const size = Math.min(Math.max(1, config.batchSize), MAX_BATCH);
  for (let i = 0; i < prepared.length; i += size) {
    const batch = prepared.slice(i, i + size);
    const res = await call("POST", `/v1/corpora/${encodeURIComponent(config.corpusId)}/papers`, { papers: batch.map((p) => p.paper) });
    if (res.status !== 200) {
      // Fail closed: the whole run stops so the registry watermark is never advanced past unsubmitted records.
      log(JSON.stringify({ event: "batch", step: "ingest", status: res.status, size: batch.length }));
      throw new Error(`ingest_paper returned ${res.status}; stopping (watermark must not advance)`);
    }
    const results = (res.body as { results: { arxiv_id: string; outcome: string; item_id: string | null; score_event_id: string | null; error: { error: string } | null }[] }).results;
    for (let j = 0; j < results.length; j++) {
      const r = results[j]!;
      const p = batch[j]!;
      if (r.outcome === "created") counts.created++;
      else if (r.outcome === "updated") counts.updated++;
      else if (r.outcome === "unchanged") counts.unchanged++;
      else if (r.outcome === "rejected") counts.rejected++;
      if (r.score_event_id) counts.scored++;
      if (p.isTransition && (r.outcome === "created" || r.outcome === "updated")) counts.transitions++;
      log(
        JSON.stringify({
          event: "record",
          arxiv_id: r.arxiv_id,
          item_id: r.item_id,
          outcome: r.outcome,
          transition: p.isTransition,
          score_event_id: r.score_event_id,
          error: r.error ? r.error.error : null,
        }),
      );
    }
  }

  log(JSON.stringify({ event: "counts", ...counts }));
  return counts;
}

/** Consolidation read: emit v1 and v2 composites/dimensions for arbitrary arXiv ids. */
export async function runConsolidationRead(
  config: Pick<SubmitConfig, "apiUrl" | "apiKey" | "corpusId">,
  arxivIds: string[],
  deps: SubmitDeps = {},
): Promise<void> {
  const doFetch = deps.fetch ?? fetch;
  const log = deps.log ?? ((line: string) => process.stdout.write(line + "\n"));
  const call = poster(config.apiUrl, config.apiKey, doFetch);
  const policy = paperRubricV2({ corpusId: config.corpusId, createdBy: "read", createdAt: "2026-01-01T00:00:00.000Z" });
  for (const raw of arxivIds) {
    const arxivId = normalizeArxivId(raw);
    if (arxivId === undefined) {
      log(JSON.stringify({ event: "read", arxiv_id: raw, error: "invalid arxiv_id" }));
      continue;
    }
    const itemId = itemIdFor(config.corpusId, arxivId, null);
    const explain = await call("GET", `/v1/items/${itemId}/explain?policy_id=${PAPER_RUBRIC_ID}`);
    if (explain.status === 404) {
      log(JSON.stringify({ event: "read", arxiv_id: arxivId, item_id: itemId, present: false }));
      continue;
    }
    if (explain.status !== 200) {
      log(JSON.stringify({ event: "read", arxiv_id: arxivId, item_id: itemId, status: explain.status, error: "read failed" }));
      continue;
    }
    const events = ((explain.body as { score_events?: { policy_version: number; dimension_scores: DimensionScore[] }[] }).score_events ?? []);
    const byVersion: Record<number, { dimensions: Record<string, number>; composite: number | null }> = {};
    for (const e of events) {
      const dims = Object.fromEntries(e.dimension_scores.map((d) => [d.dimension, d.value]));
      byVersion[e.policy_version] = {
        dimensions: dims,
        composite: e.policy_version === PAPER_RUBRIC_V2 ? Number(composite(policy, e.dimension_scores).toFixed(4)) : null,
      };
    }
    log(JSON.stringify({ event: "read", arxiv_id: arxivId, item_id: itemId, present: true, versions: byVersion }));
  }
}

function requiredEnv(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is required`);
  return v;
}

const WEEKLY_DEFAULT = Array.from({ length: 10 }, (_, i) => `corpus/papers-2026-W${41 + i}.jsonl`);

async function runFromEnv(): Promise<void> {
  const mode = process.argv[2] ?? "submit";
  const apiUrl = requiredEnv("RANKER_API_URL");
  const apiKey = requiredEnv("RANKER_API_KEY");
  const corpusId = process.env.RANKER_CORPUS_ID?.trim() || "cr_corpus_papers";
  if (mode === "read") {
    const ids = (process.env.RANKER_READ_IDS?.trim() || process.argv.slice(3).join(",")).split(/[,\s]+/).filter(Boolean);
    await runConsolidationRead({ apiUrl, apiKey, corpusId }, ids);
    return;
  }
  const bundleDir = requiredEnv("RANKER_BUNDLE_DIR");
  const tarPath = process.env.RANKER_BUNDLE_TAR?.trim();
  const sha = process.env.RANKER_BUNDLE_SHA256?.trim();
  if (tarPath && sha) verifyBundle(tarPath, sha);
  else if (tarPath || sha) throw new Error("RANKER_BUNDLE_TAR and RANKER_BUNDLE_SHA256 must be given together");
  const filesEnv = process.env.RANKER_BUNDLE_FILES?.trim();
  const files = filesEnv ? filesEnv.split(/[,\s]+/).filter(Boolean) : WEEKLY_DEFAULT;
  const counts = await runDailyPaperSubmit(
    {
      apiUrl,
      apiKey,
      corpusId,
      bundleDir,
      files,
      scoredAt: process.env.RANKER_SUBMIT_SCORED_AT?.trim() || new Date().toISOString().slice(0, 10) + "T00:00:00.000Z",
      dryRun: /^(1|true|yes)$/i.test(process.env.RANKER_SUBMIT_DRY_RUN?.trim() ?? ""),
      batchSize: Number(process.env.RANKER_SUBMIT_BATCH?.trim() || "100"),
    },
    {},
  );
  if (counts.errors > 0 || counts.rejected > 0) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runFromEnv().catch((err: unknown) => {
    console.error((err as Error).message);
    process.exit(1);
  });
}
