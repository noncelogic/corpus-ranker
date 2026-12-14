// Durable funding-tracker ingestion + apply-ready read client (cutover
// 2026-12-14): the recurring API-only path Juno's scheduler runs. No staged
// PVC, no import Job, no direct database or MinIO access.
//
// INGEST (default): verifies the bundle's SHA256SUMS first (fail closed on any
// mismatch), reads the API key from the environment (never printed, never
// logged, never an argv), ingests the program records over POST
// /v1/corpora/{funding}/programs as the key's principal, and reads
// get_corpus_status before and after so the run is verifiable without psql.
//
// APPLY-READY READ (--apply-ready N --export <tracker-export.json>): reads
// get_top_n for funding-fit (v2) and joins it to the tracker export — the
// system of record for Status — by the deterministic program item id. It drops
// (a) programs whose Eligibility-gate dimension is 0 (gated) and (b) programs
// whose tracker Status is closed/submitted/skipped/expired/etc., and returns the
// top N remaining by composite. This is the exact consumer contract the funding
// desk and applications agent use; ranker top-n holds the score, the Sheet
// holds Status, and the join is proven here.
//
// Any hash, auth (401) or API (non-2xx) error aborts with a non-zero exit and a
// message that names the failure but no secret. On success the only thing
// printed is machine-readable JSON.
//
// Usage:
//   RANKER_API_URL=http://127.0.0.1:18080 RANKER_API_KEY=<juno key> \
//     node devops/funding/ingest-client.ts <bundle-dir> [--dry-run]
//   RANKER_API_URL=... RANKER_API_KEY=<read key> \
//     node devops/funding/ingest-client.ts --apply-ready 3 --export <tracker-export.json>
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { shortId } from "../../src/import/jsonl-importer.ts";
import { normalizeProgramUrl } from "../../src/import/tracker-importer.ts";
import { FUNDING_CORPUS_ID, FUNDING_FIT_NAME } from "../../src/funding/funding-fit.ts";

const FUNDING_CORPUS = process.env.RANKER_FUNDING_CORPUS ?? FUNDING_CORPUS_ID;
const PROGRAMS_FILE = "programs.jsonl";
const SUMS_FILE = "SHA256SUMS";
const BUNDLE_FILES = ["manifest.json", PROGRAMS_FILE];

// A program whose tracker Status starts with any of these is not apply-ready
// (closed, in-flight, decided-against, or ineligible). The Sheet is the system
// of record for Status; this is the client-side filter contract. An empty
// Status is treated as not actionable.
const CLOSED_STATUS_PREFIXES = [
  "done", "applied", "submitted", "approved", "accepted", "in — member", "in — program",
  "skipped", "parked", "dropped", "passed", "withdrawn", "rejected", "closed", "expired",
  "not started", "not submitted", "not invited", "not selected", "lapsed", "duplicate", "in review",
];

class IngestError extends Error {}

/** Verify SHA256SUMS over the bundle's files; throw (fail closed) on any mismatch or missing entry. */
export function verifyBundle(dir: string): void {
  const sums = readFileSync(join(dir, SUMS_FILE), "utf8");
  const expected = new Map<string, string>();
  for (const line of sums.split("\n")) {
    const m = /^([a-f0-9]{64})\s+(.+)$/.exec(line.trim());
    if (m) expected.set(m[2]!, m[1]!);
  }
  for (const file of BUNDLE_FILES) {
    const want = expected.get(file);
    if (!want) throw new IngestError(`${SUMS_FILE} has no entry for ${file}`);
    const got = createHash("sha256").update(readFileSync(join(dir, file))).digest("hex");
    if (got !== want) throw new IngestError(`${file} sha256 ${got} does not match ${SUMS_FILE} ${want}`);
  }
}

function readJsonl(path: string): Record<string, unknown>[] {
  return readFileSync(path, "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Record<string, unknown>);
}

interface ClientConfig {
  apiUrl: string;
  apiKey: string;
}

function config(): ClientConfig {
  const apiUrl = process.env.RANKER_API_URL;
  const apiKey = process.env.RANKER_API_KEY;
  if (!apiUrl) throw new IngestError("RANKER_API_URL is required (the in-cluster ranker-api base URL or a port-forward)");
  if (!apiKey) throw new IngestError("RANKER_API_KEY is required (the ranker API key for the principal)");
  return { apiUrl: apiUrl.replace(/\/+$/, ""), apiKey };
}

async function call(cfg: ClientConfig, method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${cfg.apiUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${cfg.apiKey}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text };
  }
  if (res.status === 401) throw new IngestError(`${method} ${path}: unauthenticated (401) — the API key is missing or not accepted`);
  if (res.status < 200 || res.status >= 300) {
    const code = (parsed as { error?: string })?.error ?? res.status;
    throw new IngestError(`${method} ${path}: ${res.status} ${code}`);
  }
  return parsed;
}

/** Ingest the bundle in `dir`. Returns machine-readable counts; throws (fail closed) on any error. */
export async function runIngest(dir: string, dryRun: boolean): Promise<unknown> {
  verifyBundle(dir);
  const cfg = config();
  const programs = readJsonl(join(dir, PROGRAMS_FILE));
  const statusBefore = await call(cfg, "GET", `/v1/corpora/${FUNDING_CORPUS}`);
  let result: unknown = { skipped: "dry-run" };
  if (!dryRun) {
    result = programs.length > 0
      ? await call(cfg, "POST", `/v1/corpora/${FUNDING_CORPUS}/programs`, { programs })
      : { skipped: "no program records in bundle" };
  }
  const statusAfter = await call(cfg, "GET", `/v1/corpora/${FUNDING_CORPUS}`);
  return { dry_run: dryRun, funding_corpus: FUNDING_CORPUS, status_before: statusBefore, result, status_after: statusAfter };
}

const programItemId = (url: string) => shortId("cr_item_", FUNDING_CORPUS, "program", url);

function statusClosed(status: string): boolean {
  const s = status.trim().toLowerCase();
  if (s === "") return true;
  return CLOSED_STATUS_PREFIXES.some((p) => s.startsWith(p));
}

/**
 * Read the top apply-ready programs: get_top_n joined to the tracker export's
 * Status, dropping gated programs and closed/decided statuses. `exportPath` is
 * the same Sheet export the bundle was built from (the Status system of record).
 */
export async function runApplyReady(n: number, exportPath: string, order: "composite" | "urgency" = "composite"): Promise<unknown> {
  const cfg = config();
  const exportJson = JSON.parse(readFileSync(exportPath, "utf8")) as { values: string[][] };
  const header = exportJson.values[0]!;
  const ci = (label: string) => header.indexOf(label);
  const [pi, ai, si] = [ci("Program"), ci("Apply link"), ci("Status")];
  // Map the deterministic program item id -> tracker Status/Program/link.
  const byItem = new Map<string, { program: string; apply_link: string; status: string }>();
  for (const row of exportJson.values.slice(1)) {
    const link = (row[ai] ?? "").trim();
    const url = normalizeProgramUrl(link);
    if (!url) continue;
    byItem.set(programItemId(url), { program: (row[pi] ?? "").trim(), apply_link: url, status: (row[si] ?? "").trim() });
  }

  const top = await call(cfg, "POST", `/v1/top-n`, { corpus_id: FUNDING_CORPUS, policy_name: FUNDING_FIT_NAME, query: { subject: "all" }, n: 1000 });
  const applyReady: unknown[] = [];
  for (const e of (top.entries as any[])) {
    const gate = e.dimension_values?.["Eligibility gate"];
    const tracked = byItem.get(e.item_id);
    if (gate === 0) continue; // gated out
    if (!tracked) continue; // not in the current tracker export
    if (statusClosed(tracked.status)) continue; // closed/decided per the Sheet
    applyReady.push({
      item_id: e.item_id,
      program: tracked.program,
      apply_link: tracked.apply_link,
      status: tracked.status,
      composite: e.composite,
      dimension_values: e.dimension_values,
    });
  }
  // top-n is already ranked by composite. For the daily apply-TODAY pick, order
  // by Deadline urgency first (nearest deadline wins), breaking ties by
  // composite — so a program closing imminently is not buried under high-value
  // rolling-intake funds. The default keeps composite order (packet-quality).
  if (order === "urgency") {
    applyReady.sort((a: any, b: any) => (b.dimension_values?.["Deadline urgency"] ?? 0) - (a.dimension_values?.["Deadline urgency"] ?? 0) || b.composite - a.composite);
  }
  return { funding_corpus: FUNDING_CORPUS, policy: FUNDING_FIT_NAME, order, considered: (top.entries as any[]).length, apply_ready: applyReady.slice(0, n), apply_ready_total: applyReady.length };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const main = async () => {
    if (args.includes("--apply-ready")) {
      const n = Number(args[args.indexOf("--apply-ready") + 1] ?? "3");
      const exportIdx = args.indexOf("--export");
      if (exportIdx < 0) throw new IngestError("--apply-ready requires --export <tracker-export.json> (the Status system of record)");
      const orderIdx = args.indexOf("--order");
      const order = orderIdx >= 0 && args[orderIdx + 1] === "urgency" ? "urgency" : "composite";
      return runApplyReady(Number.isFinite(n) ? n : 3, args[exportIdx + 1]!, order);
    }
    const dryRun = args.includes("--dry-run");
    const dir = args.find((a) => !a.startsWith("--"));
    if (!dir) throw new IngestError("usage: ingest-client.ts <bundle-dir> [--dry-run] | --apply-ready <N> --export <tracker-export.json>");
    return runIngest(dir, dryRun);
  };
  main()
    .then((result) => console.log(JSON.stringify(result)))
    .catch((err: unknown) => {
      console.error(`funding ingest/read failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
