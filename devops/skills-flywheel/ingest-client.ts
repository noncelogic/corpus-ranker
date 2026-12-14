// Durable skills-flywheel ingestion client (CRANK-382 / cutover 2026-12-14):
// turns a verified checksummed export bundle into authenticated Corpus Ranker
// API calls. This is the recurring daily path Juno's scheduler runs — API-only,
// no staged PVC, no import Job, no direct database or MinIO access.
//
// It verifies the bundle's SHA256SUMS first (fail closed on any mismatch),
// reads the API key from the environment (never printed, never logged, never an
// argv), ingests skill records and explainer records over POST
// /v1/corpora/{corpus}/skills and /explainers as the key's principal, and reads
// get_corpus_status before and after so the run is verifiable without psql. Any
// hash, auth (401) or API (non-2xx) error aborts with a non-zero exit and a
// message that names the failure but no secret. The only thing printed on
// success is a machine-readable JSON result.
//
// Usage:
//   RANKER_API_URL=http://127.0.0.1:18080 RANKER_API_KEY=<juno key> \
//     node devops/skills-flywheel/ingest-client.ts <bundle-dir> [--dry-run]
//
// --dry-run verifies the bundle and reads status but makes no ingest call.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SKILLS_CORPUS = process.env.RANKER_SKILLS_CORPUS ?? "cr_corpus_skills";
const GTM_CORPUS = process.env.RANKER_GTM_CORPUS ?? "cr_corpus_gtm";
const SKILLS_FILE = "skill-candidates.jsonl";
const EXPLAINERS_FILE = "explainers.jsonl";
const SUMS_FILE = "SHA256SUMS";
const BUNDLE_FILES = ["manifest.json", SKILLS_FILE, EXPLAINERS_FILE];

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

/** Parse a JSONL file into records (skips blank lines). */
function readJsonl(dir: string, file: string): Record<string, unknown>[] {
  return readFileSync(join(dir, file), "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

interface ClientConfig {
  apiUrl: string;
  apiKey: string;
}

function config(): ClientConfig {
  const apiUrl = process.env.RANKER_API_URL;
  const apiKey = process.env.RANKER_API_KEY;
  if (!apiUrl) throw new IngestError("RANKER_API_URL is required (the in-cluster ranker-api base URL or a port-forward)");
  if (!apiKey) throw new IngestError("RANKER_API_KEY is required (the ranker API key for the ingesting principal)");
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

export interface IngestRun {
  dry_run: boolean;
  skills_corpus: string;
  gtm_corpus: string;
  status_before: { skills: unknown; gtm: unknown };
  skills: unknown;
  explainers: unknown;
  status_after: { skills: unknown; gtm: unknown };
}

/** Run the ingestion for the bundle in `dir`. Returns machine-readable counts; throws (fail closed) on any error. */
export async function run(dir: string, dryRun: boolean): Promise<IngestRun> {
  verifyBundle(dir);
  const cfg = config();
  const skills = readJsonl(dir, SKILLS_FILE);
  const explainers = readJsonl(dir, EXPLAINERS_FILE);

  const statusBefore = {
    skills: await call(cfg, "GET", `/v1/corpora/${SKILLS_CORPUS}`),
    gtm: await call(cfg, "GET", `/v1/corpora/${GTM_CORPUS}`),
  };

  let skillsResult: unknown = { skipped: "dry-run" };
  let explainersResult: unknown = { skipped: "dry-run" };
  if (!dryRun) {
    if (skills.length > 0) skillsResult = await call(cfg, "POST", `/v1/corpora/${SKILLS_CORPUS}/skills`, { skills });
    else skillsResult = { skipped: "no skill records in bundle" };
    if (explainers.length > 0) explainersResult = await call(cfg, "POST", `/v1/corpora/${GTM_CORPUS}/explainers`, { explainers });
    else explainersResult = { skipped: "no explainer records in bundle" };
  }

  const statusAfter = {
    skills: await call(cfg, "GET", `/v1/corpora/${SKILLS_CORPUS}`),
    gtm: await call(cfg, "GET", `/v1/corpora/${GTM_CORPUS}`),
  };

  return {
    dry_run: dryRun,
    skills_corpus: SKILLS_CORPUS,
    gtm_corpus: GTM_CORPUS,
    status_before: statusBefore,
    skills: skillsResult,
    explainers: explainersResult,
    status_after: statusAfter,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const dir = args.find((a) => !a.startsWith("--"));
  if (!dir) {
    console.error("usage: RANKER_API_URL=... RANKER_API_KEY=... node devops/skills-flywheel/ingest-client.ts <bundle-dir> [--dry-run]");
    process.exit(2);
  }
  run(dir, dryRun)
    .then((result) => console.log(JSON.stringify(result)))
    .catch((err: unknown) => {
      // Fail closed: name the failure, never a secret.
      console.error(`skills-flywheel ingest failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
