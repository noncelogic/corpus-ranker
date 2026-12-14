// Authenticated skills-flywheel ingestion over the REST contract
// (contracts/openapi.json, operationIds ingest_skills / ingest_explainers): the
// recurring daily path that turns Juno's checksummed export bundle into Corpus
// Ranker Items/Originals/Scores through the API, as the API key's principal.
//
// This is the API-only replacement for the direct-DB bundle importer
// (src/import/skills-import.ts), which is now historical backfill/recovery only.
// Both share the same preparation (`prepare`, the deterministic skills-fit /
// gtm-relevance scorers in src/import/skills-policy.ts) and the same write core
// (`writeGroups`): there is no duplicated scoring logic and no parallel store.
//
// Each record becomes a content-addressed Original (hash of its canonical JSON,
// so a retry of the same records writes nothing), an Item deduplicated on its
// identity key, and one append-only Score event under the corpus's policy.
// recorded_by on every Original is the authenticated principal, never a field
// the client sends. Skills and explainers are separated by route and by their
// canonical corpus: ingest_skills only writes cr_corpus_skills, ingest_explainers
// only cr_corpus_gtm, so an explainer can never leak into the skills corpus. The
// response is machine-readable counts and per-record rejections — no record
// contents, no key.
import { loadContracts, openapiUri, schemaUri, type SchemaRegistry } from "../contracts/index.ts";
import type { Db } from "../db/client.ts";
import type { DimensionScore, Policy } from "../kernel/index.ts";
import type { ObjectStore } from "../storage/object-store.ts";
import {
  GTM_GROUP,
  gtmRelevancePolicy,
  prepare,
  readExplainer,
  readSkill,
  skillsFitPolicy,
  SKILLS_GROUP,
  writeGroups,
  type WriteGroup,
} from "../import/skills-import.ts";
import {
  GTM_SCORER,
  scoreExplainer,
  scoreSkill,
  SKILLS_SCORER,
  type ExplainerRecord,
  type SkillRecord,
} from "../import/skills-policy.ts";
import type { ApiResponse } from "./capture.ts";

export interface IngestSkillsDeps {
  /** The ranker database, as the app role. One transaction for the batch. */
  db: Db;
  now: () => Date;
  /** Content-addressed store the record bytes are written to. */
  store: ObjectStore;
}

/** Machine-readable outcome of one ingestion batch. Never carries record contents or a key. */
export interface IngestSkillsResponse {
  corpus_id: string;
  policy_id: string;
  policy_version: number;
  /** The authenticated principal the Originals are recorded under (the API key's owner). */
  principal: string;
  /** Non-empty records submitted. */
  records: number;
  /** Records that passed validation and scoring. */
  accepted: number;
  /** Records that duplicated an identity key already in the batch (one canonical score kept). */
  duplicates: number;
  /** Rejected records, by position, with the reason. */
  rejected: { record_index: number; message: string }[];
  /** Rows this batch actually inserted (all zero on an idempotent retry). */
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

interface IngestKind {
  op: "ingest_skills" | "ingest_explainers";
  group: Omit<WriteGroup, "policy" | "prepared">;
  policy: Policy;
  scorerIdentity: string;
  itemType: string;
  /** The request-body array field holding the records. */
  field: "skills" | "explainers";
  /** The openapi request schema. */
  requestSchema: () => string;
  readRecord: typeof readSkill;
  score: (rec: SkillRecord | ExplainerRecord, evidence: DimensionScore["evidence"], now: number) => DimensionScore[];
}

const SKILLS_KIND: IngestKind = {
  op: "ingest_skills",
  group: SKILLS_GROUP,
  policy: skillsFitPolicy,
  scorerIdentity: SKILLS_SCORER.identity,
  itemType: "skill",
  field: "skills",
  requestSchema: () => `${openapiUri()}#/components/schemas/IngestSkillsRequest`,
  readRecord: readSkill,
  score: (rec, evidence, now) => scoreSkill(rec as SkillRecord, evidence, now),
};

const EXPLAINERS_KIND: IngestKind = {
  op: "ingest_explainers",
  group: GTM_GROUP,
  policy: gtmRelevancePolicy,
  scorerIdentity: GTM_SCORER.identity,
  itemType: "explainer",
  field: "explainers",
  requestSchema: () => `${openapiUri()}#/components/schemas/IngestExplainersRequest`,
  readRecord: readExplainer,
  score: (rec, evidence, now) => scoreExplainer(rec as ExplainerRecord, evidence, now),
};

async function ingest(kind: IngestKind, corpusId: string, rawBody: string, principal: string, deps: IngestSkillsDeps): Promise<ApiResponse> {
  if (!AGENT.test(principal) || principal.length > 200) {
    return error(500, "invalid_principal", `authenticated principal ${principal} is not an agent identity`);
  }
  const badPath = contractErrors(corpusId, schemaUri("common.schema.json") + "#/$defs/corpus_id");
  if (badPath.length > 0) return error(400, "invalid_corpus_id", `corpus_id ${badPath.join("; ")}`);
  // The record type is bound to the route and to its canonical corpus, so an
  // explainer can never be written into the skills corpus (or vice versa).
  if (corpusId !== kind.group.corpusId) {
    return error(400, "corpus_mismatch", `${kind.op} writes only ${kind.group.corpusId}, not ${corpusId}`);
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch (e) {
    return error(400, "invalid_json", `request body is not JSON: ${(e as Error).message}`);
  }
  const problems = contractErrors(body, kind.requestSchema());
  if (problems.length > 0) return error(400, "invalid_request", problems.join("; "));
  const records = (body as Record<string, Record<string, unknown>[]>)[kind.field]!;

  registry ??= loadContracts().registry;
  const now = deps.now().getTime();
  // One JSONL line per record, canonicalised so the content hash (and therefore
  // every derived id) is stable across retries regardless of client key order.
  const bytes = Buffer.from(records.map((r) => canonicalJson(r)).join("\n") + "\n");
  const prepared = prepare(
    `api:${kind.op}`,
    bytes,
    corpusId,
    kind.policy,
    kind.scorerIdentity,
    kind.itemType,
    kind.score,
    kind.readRecord,
    registry,
    now,
    { recordedBy: principal, sourceKind: "api", source: `api:${kind.op}` },
  );

  const written = await writeGroups([{ ...kind.group, policy: kind.policy, prepared: prepared.prepared }], deps.db, deps.store);

  const response: IngestSkillsResponse = {
    corpus_id: corpusId,
    policy_id: kind.policy.id,
    policy_version: kind.policy.version,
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

/** Handle POST /v1/corpora/{corpus_id}/skills. `principal` is the API key's owner. */
export function ingestSkills(corpusId: string, rawBody: string, principal: string, deps: IngestSkillsDeps): Promise<ApiResponse> {
  return ingest(SKILLS_KIND, corpusId, rawBody, principal, deps);
}

/** Handle POST /v1/corpora/{corpus_id}/explainers. `principal` is the API key's owner. */
export function ingestExplainers(corpusId: string, rawBody: string, principal: string, deps: IngestSkillsDeps): Promise<ApiResponse> {
  return ingest(EXPLAINERS_KIND, corpusId, rawBody, principal, deps);
}
