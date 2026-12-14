// Authenticated funding-program ingestion over the REST contract
// (contracts/openapi.json, operationId ingest_program): the recurring path that
// turns the funding tracker's checksummed export into Corpus Ranker
// Items/Originals/Scores through the API, as the API key's principal. It is the
// API-only funding equivalent of ingest_skills (src/api/ingest-skills.ts) and
// the replacement for the direct-DB tracker importer (src/import/funding-import
// + tracker-importer), which stays as historical backfill/recovery only.
//
// It reuses the shared preparation (`prepare`) and write core (`writeGroups`)
// from src/import/skills-import.ts and the deterministic funding-fit v2 scorer
// (src/funding/funding-score.ts) — no duplicated scoring, no parallel store.
// Each program becomes a content-addressed Original (hash of its canonical
// JSON, so a retry writes nothing), an Item deduplicated on its program URL
// identity, and one append-only Score event under funding-fit v2. The item
// identity matches the existing tracker-importer scheme (id over
// ["program", url], identity_keys {url}), so ingesting the export scores the
// programs already imported rather than creating parallel items. recorded_by on
// every Original is the authenticated principal, never a client field. The
// response is machine-readable counts and per-record rejections — placeholder,
// header and non-URL rows are reported, not silently dropped — with no record
// contents and no key.
import { loadContracts, openapiUri, schemaUri, type SchemaRegistry } from "../contracts/index.ts";
import type { Db } from "../db/client.ts";
import {
  FUNDING_GROUP,
  FUNDING_SCORER,
  fundingFitV2,
} from "../funding/funding-fit.ts";
import { readProgram, scoreProgram, type FundingProgramRecord } from "../funding/funding-score.ts";
import { prepare, writeGroups } from "../import/skills-import.ts";
import type { ObjectStore } from "../storage/object-store.ts";
import type { ApiResponse } from "./capture.ts";

export const fundingFitPolicy = fundingFitV2();

export interface IngestProgramsDeps {
  /** The ranker database, as the app role. One transaction for the batch. */
  db: Db;
  now: () => Date;
  /** Content-addressed store the record bytes are written to. */
  store: ObjectStore;
}

/** Machine-readable outcome of one ingestion batch. Never carries record contents or a key. */
export interface IngestProgramsResponse {
  corpus_id: string;
  policy_id: string;
  policy_version: number;
  /** The authenticated principal the Originals are recorded under (the API key's owner). */
  principal: string;
  records: number;
  accepted: number;
  duplicates: number;
  rejected: { record_index: number; message: string }[];
  items_created: number;
  originals_created: number;
  scores_created: number;
}

const AGENT = /^[a-z][a-z0-9._-]*(:[a-z0-9][a-z0-9._-]*)?$/;
const error = (status: number, code: string, message: string): ApiResponse => ({ status, body: { error: code, message } });

let registry: SchemaRegistry | undefined;
function contractErrors(value: unknown, uri: string): string[] {
  registry ??= loadContracts().registry;
  return registry.validate(value, uri).map((e) => `${e.instancePath || "/"} ${e.message}`);
}

/** Stable JSON for the record bytes, so an identity-equal record hashes the same every time. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

// The funding item identity: id over ["program", url] and identity_keys {url},
// matching the tracker-importer scheme so API ingestion dedupes onto existing
// program rows instead of creating parallel items.
const FUNDING_ITEM_ID_PARTS = (corpusId: string, identityKey: string): string[] => [corpusId, "program", identityKey];
const FUNDING_IDENTITY_KEYS = (identityKey: string): Record<string, string> => ({ url: identityKey });

const INGEST_PROGRAMS_REQUEST = () => `${openapiUri()}#/components/schemas/IngestProgramsRequest`;

/** Handle POST /v1/corpora/{corpus_id}/programs. `principal` is the API key's owner. */
export async function ingestPrograms(corpusId: string, rawBody: string, principal: string, deps: IngestProgramsDeps): Promise<ApiResponse> {
  if (!AGENT.test(principal) || principal.length > 200) {
    return error(500, "invalid_principal", `authenticated principal ${principal} is not an agent identity`);
  }
  const badPath = contractErrors(corpusId, schemaUri("common.schema.json") + "#/$defs/corpus_id");
  if (badPath.length > 0) return error(400, "invalid_corpus_id", `corpus_id ${badPath.join("; ")}`);
  // Bound to the funding corpus so a program can only ever be written there.
  if (corpusId !== FUNDING_GROUP.corpusId) {
    return error(400, "corpus_mismatch", `ingest_program writes only ${FUNDING_GROUP.corpusId}, not ${corpusId}`);
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch (e) {
    return error(400, "invalid_json", `request body is not JSON: ${(e as Error).message}`);
  }
  const problems = contractErrors(body, INGEST_PROGRAMS_REQUEST());
  if (problems.length > 0) return error(400, "invalid_request", problems.join("; "));
  const records = (body as { programs: Record<string, unknown>[] }).programs;

  registry ??= loadContracts().registry;
  const now = deps.now().getTime();
  // One JSONL line per record, canonicalised so the content hash (and therefore
  // every derived id) is stable across retries regardless of client key order.
  const bytes = Buffer.from(records.map((r) => canonicalJson(r)).join("\n") + "\n");
  const prepared = prepare(
    "api:ingest_program",
    bytes,
    corpusId,
    fundingFitPolicy,
    FUNDING_SCORER.identity,
    "program",
    (rec, evidence, n) => scoreProgram(rec as unknown as FundingProgramRecord, evidence, n),
    readProgram,
    registry,
    now,
    { recordedBy: principal, sourceKind: "api", source: "api:ingest_program" },
    FUNDING_ITEM_ID_PARTS,
    FUNDING_IDENTITY_KEYS,
  );

  const written = await writeGroups([{ ...FUNDING_GROUP, policy: fundingFitPolicy, prepared: prepared.prepared }], deps.db, deps.store);

  const response: IngestProgramsResponse = {
    corpus_id: corpusId,
    policy_id: fundingFitPolicy.id,
    policy_version: fundingFitPolicy.version,
    principal,
    records: prepared.counts.records,
    accepted: prepared.counts.records - prepared.counts.rejected,
    duplicates: prepared.counts.duplicates,
    rejected: prepared.errors.map((e) => ({ record_index: e.line - 1, message: e.message })),
    items_created: written.itemsInserted,
    originals_created: written.originalsInserted,
    scores_created: written.scoresInserted,
  };
  return { status: 200, body: response };
}
