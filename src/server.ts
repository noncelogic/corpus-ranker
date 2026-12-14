// Ranker service: an HTTP server exposing liveness (/healthz) and readiness
// (/readyz) endpoints and the REST API
// of the frozen contract (contracts/openapi.json, TECH-STACK §1), as it grows.
// Every /v1 route requires a valid per-principal API key. The probes above
// stay open so a kubelet can call them without one.
import { createServer as createHttpServer, type IncomingMessage, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { authenticate } from "./api/auth.ts";
import { capture, type ApiResponse } from "./api/capture.ts";
import { corpusStatus } from "./api/corpus-status.ts";
import { ingestPapers } from "./api/ingest.ts";
import { ingestExplainers, ingestSkills } from "./api/ingest-skills.ts";
import { ingestPrograms } from "./api/ingest-programs.ts";
import { explainItem } from "./api/item-explain.ts";
import { getPolicy } from "./api/policy-read.ts";
import { DEFAULT_READINESS_TIMEOUT_MS, readiness } from "./api/readiness.ts";
import { retractScore } from "./api/retract.ts";
import { score } from "./api/score.ts";
import { tombstone } from "./api/tombstone.ts";
import { topN } from "./api/top-n.ts";
import { BootConfigError, loadConfig, loadServiceConfig, type RankerConfig, type ServiceConfig } from "./config.ts";
import { pgClient, type Db } from "./db/client.ts";
import { s3ObjectStore, type ObjectStore } from "./storage/object-store.ts";

export { loadConfig, type RankerConfig };

/**
 * One structured usage record, emitted after each handled API request so an
 * operator can account for what is using the service and under which identity.
 * It names the principal (from the request's API key, when the request carries
 * a valid one). A /v1 request without a valid key is refused and accounted
 * with a null principal. It never carries a key value, a request body or any
 * request secret.
 */
export interface UsageRecord {
  /** ISO-8601 time the request was accounted (the server clock). */
  time: string;
  /** The principal whose API key the request carried, or null when it carried none valid. */
  principal: string | null;
  /** The contract operationId the request matched (e.g. get_top_n), or "unmatched". */
  operation: string;
  /** The request method. */
  method: string;
  /** The response status. */
  status: number;
  /** Wall-clock time to handle the request, in milliseconds. */
  latency_ms: number;
}

/** The default usage sink: one JSON object per line on stdout (never a key or body). */
const defaultUsageLog = (record: UsageRecord): void => console.log(JSON.stringify({ event: "api_request", ...record }));

export interface ServerDeps {
  /** The ranker database (default: a pooled in-process client for config.databaseUrl, closed with the server). */
  db?: Db;
  /** Clock (default: system time). */
  now?: () => Date;
  /** Store for captured bytes (default: the S3-compatible store in config.objectStore). */
  store?: ObjectStore;
  /** Bound on each readiness check of GET /readyz (default DEFAULT_READINESS_TIMEOUT_MS). */
  readinessTimeoutMs?: number;
  /** Sink for per-request usage records (default: a JSON line per request on stdout). */
  usageLog?: (record: UsageRecord) => void;
}

const ORIGINALS = /^\/v1\/corpora\/([^/?#]+)\/originals$/;
const PAPERS = /^\/v1\/corpora\/([^/?#]+)\/papers$/;
const SKILLS = /^\/v1\/corpora\/([^/?#]+)\/skills$/;
const EXPLAINERS = /^\/v1\/corpora\/([^/?#]+)\/explainers$/;
const PROGRAMS = /^\/v1\/corpora\/([^/?#]+)\/programs$/;
const CORPUS = /^\/v1\/corpora\/([^/?#]+)$/;
const POLICY_VERSION = /^\/v1\/policies\/([^/?#]+)\/versions\/([^/?#]+)$/;
const ITEM_EXPLAIN = /^\/v1\/items\/([^/?#]+)\/explain$/;
const RETRACT = /^\/v1\/scores\/([^/?#]+)\/retract$/;

/**
 * The contract operationId a (method, path) matches, for the usage record, or
 * null for the liveness/readiness probes (not accounted as API usage, so
 * kubelet probes do not drown the record). An otherwise-unmatched request
 * (a 404) is accounted as "unmatched" — the raw path is never logged.
 */
function operationOf(method: string, path: string): string | null {
  if (method === "GET" && (path === "/healthz" || path === "/readyz")) return null;
  if (method === "POST" && ORIGINALS.test(path)) return "capture";
  if (method === "POST" && PAPERS.test(path)) return "ingest_paper";
  if (method === "POST" && SKILLS.test(path)) return "ingest_skills";
  if (method === "POST" && EXPLAINERS.test(path)) return "ingest_explainers";
  if (method === "POST" && PROGRAMS.test(path)) return "ingest_program";
  if (method === "GET" && CORPUS.test(path)) return "get_corpus_status";
  if (method === "GET" && POLICY_VERSION.test(path)) return "get_policy";
  if (method === "GET" && ITEM_EXPLAIN.test(path)) return "explain_score";
  if (method === "POST" && path === "/v1/scores") return "score";
  if (method === "POST" && RETRACT.test(path)) return "retract_score";
  if (method === "POST" && path === "/v1/tombstones") return "tombstone";
  if (method === "POST" && path === "/v1/top-n") return "get_top_n";
  return "unmatched";
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * The server for `config`. Routes that require an API key (TECH-STACK §9)
 * accept the keys in `config.apiKeys` (as `loadServiceConfig` reads them);
 * without any, those routes refuse every request.
 */
export function createServer(config: RankerConfig & Partial<Pick<ServiceConfig, "apiKeys">>, deps: ServerDeps = {}): Server {
  const owned = deps.db ? undefined : pgClient(config.databaseUrl);
  const db = deps.db ?? owned!;
  const now = deps.now ?? (() => new Date());
  const store = deps.store ?? s3ObjectStore(config.objectStore);
  const apiKeys = config.apiKeys ?? new Map<string, string>();
  const usageLog = deps.usageLog ?? defaultUsageLog;

  const route = async (req: IncomingMessage): Promise<ApiResponse> => {
    const path = new URL(req.url ?? "/", "http://ranker").pathname;
    // Liveness: the process answers. Independent of the database and object store.
    if (req.method === "GET" && path === "/healthz") return { status: 200, body: { status: "ok", service: "ranker" } };
    // Readiness: both the database and the object store answer (src/api/readiness.ts).
    if (req.method === "GET" && path === "/readyz") {
      return readiness({ db, store, timeoutMs: deps.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS });
    }
    // Probes above are the only unauthenticated routes. Drain a refused body
    // so a POST that fails the key check does not sit on the socket.
    let principal: string | undefined;
    if (path.startsWith("/v1/")) {
      const auth = authenticate(req.headers, apiKeys);
      if ("status" in auth) {
        req.resume();
        return auth;
      }
      principal = auth.principal;
    }
    const originals = ORIGINALS.exec(path);
    if (originals && req.method === "POST") {
      let corpusId: string;
      try {
        corpusId = decodeURIComponent(originals[1]!);
      } catch {
        return { status: 400, body: { error: "invalid_corpus_id", message: "corpus_id is not valid percent-encoding" } };
      }
      return capture(corpusId, await readBody(req), { db, now, store });
    }
    const papers = PAPERS.exec(path);
    if (papers && req.method === "POST") {
      let corpusId: string;
      try {
        corpusId = decodeURIComponent(papers[1]!);
      } catch {
        return { status: 400, body: { error: "invalid_corpus_id", message: "corpus_id is not valid percent-encoding" } };
      }
      if (principal === undefined) throw new Error("ingest_paper requires an authenticated principal");
      return ingestPapers(corpusId, await readBody(req), principal, { db, now, store });
    }
    const skills = SKILLS.exec(path);
    if (skills && req.method === "POST") {
      let corpusId: string;
      try {
        corpusId = decodeURIComponent(skills[1]!);
      } catch {
        return { status: 400, body: { error: "invalid_corpus_id", message: "corpus_id is not valid percent-encoding" } };
      }
      if (principal === undefined) throw new Error("ingest_skills requires an authenticated principal");
      return ingestSkills(corpusId, await readBody(req), principal, { db, now, store });
    }
    const explainers = EXPLAINERS.exec(path);
    if (explainers && req.method === "POST") {
      let corpusId: string;
      try {
        corpusId = decodeURIComponent(explainers[1]!);
      } catch {
        return { status: 400, body: { error: "invalid_corpus_id", message: "corpus_id is not valid percent-encoding" } };
      }
      if (principal === undefined) throw new Error("ingest_explainers requires an authenticated principal");
      return ingestExplainers(corpusId, await readBody(req), principal, { db, now, store });
    }
    const programs = PROGRAMS.exec(path);
    if (programs && req.method === "POST") {
      let corpusId: string;
      try {
        corpusId = decodeURIComponent(programs[1]!);
      } catch {
        return { status: 400, body: { error: "invalid_corpus_id", message: "corpus_id is not valid percent-encoding" } };
      }
      if (principal === undefined) throw new Error("ingest_program requires an authenticated principal");
      return ingestPrograms(corpusId, await readBody(req), principal, { db, now, store });
    }
    const corpus = CORPUS.exec(path);
    if (corpus && req.method === "GET") {
      let corpusId: string;
      try {
        corpusId = decodeURIComponent(corpus[1]!);
      } catch {
        return { status: 400, body: { error: "invalid_corpus_id", message: "corpus_id is not valid percent-encoding" } };
      }
      return corpusStatus(corpusId, { db });
    }
    const policyVersion = POLICY_VERSION.exec(path);
    if (policyVersion && req.method === "GET") {
      let policyId: string;
      let version: string;
      try {
        policyId = decodeURIComponent(policyVersion[1]!);
        version = decodeURIComponent(policyVersion[2]!);
      } catch {
        return { status: 400, body: { error: "invalid_request", message: "path is not valid percent-encoding" } };
      }
      return getPolicy(policyId, version, { db });
    }
    const itemExplain = ITEM_EXPLAIN.exec(path);
    if (itemExplain && req.method === "GET") {
      let itemId: string;
      try {
        itemId = decodeURIComponent(itemExplain[1]!);
      } catch {
        return { status: 400, body: { error: "invalid_request", message: "path is not valid percent-encoding" } };
      }
      const policyId = new URL(req.url ?? "/", "http://ranker").searchParams.get("policy_id");
      return explainItem(itemId, policyId, { db });
    }
    if (req.method === "POST" && path === "/v1/scores") return score(await readBody(req), { db, now });
    const retract = RETRACT.exec(path);
    if (retract && req.method === "POST") {
      let scoreEventId: string;
      try {
        scoreEventId = decodeURIComponent(retract[1]!);
      } catch {
        return { status: 400, body: { error: "invalid_request", message: "path is not valid percent-encoding" } };
      }
      if (principal === undefined) throw new Error("retract_score requires an authenticated principal");
      return retractScore(scoreEventId, await readBody(req), principal, { db, now });
    }
    if (req.method === "POST" && path === "/v1/tombstones") {
      if (principal === undefined) throw new Error("tombstone requires an authenticated principal");
      return tombstone(await readBody(req), principal, { db, now, store });
    }
    if (req.method === "POST" && path === "/v1/top-n") return topN(await readBody(req), { db, now });
    return { status: 404, body: { error: "not_found", message: `${req.method} ${path}` } };
  };

  const server = createHttpServer((req, res) => {
    const startedAt = process.hrtime.bigint();
    const method = req.method ?? "";
    const path = new URL(req.url ?? "/", "http://ranker").pathname;
    route(req)
      .catch((err: unknown) => {
        console.error(err);
        return { status: 500, body: { error: "internal", message: "internal error" } };
      })
      .then(({ status, body }) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
        // Account the request. The principal is the API key's owner when the
        // key is valid, and null when /v1 refused the request. A refusal names
        // no key. Probes (operation null) are not accounted.
        const operation = operationOf(method, path);
        if (operation !== null) {
          const auth = authenticate(req.headers, apiKeys);
          usageLog({
            time: now().toISOString(),
            principal: "principal" in auth ? auth.principal : null,
            operation,
            method,
            status,
            latency_ms: Number(process.hrtime.bigint() - startedAt) / 1e6,
          });
        }
      });
  });
  if (owned) server.on("close", () => void owned.end());
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let config: RankerConfig;
  try {
    config = loadServiceConfig();
  } catch (err) {
    if (!(err instanceof BootConfigError)) throw err;
    console.error(err.message);
    process.exit(1);
  }
  const server = createServer(config);
  server.listen(config.port, config.host, () => {
    console.log(`ranker listening on http://${config.host}:${config.port}`);
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => server.close(() => process.exit(0)));
  }
}
