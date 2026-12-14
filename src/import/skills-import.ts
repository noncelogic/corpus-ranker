// Skills-flywheel bundle importer (CRANK-382): loads one checksummed export
// bundle of skill candidates and GTM explainer finds into the deployed ranker's
// skills (cr_corpus_skills) and gtm-explainers (cr_corpus_gtm) corpora.
//
// It mirrors juno-historical-import.ts (the papers direct-DB path): each JSONL
// line's exact bytes become a content-addressed Original, the record it
// describes becomes an Item (deduplicated on its identity key), and the
// deterministic intake scorer (src/import/skills-policy.ts) records one Score
// event per item under skills-fit v1 / gtm-relevance v1, every dimension
// carrying the evidence it rests on. All ids are derived from content, and
// every write is on-conflict-do-nothing, so re-running the same (or a growing)
// bundle is idempotent: nothing is duplicated and new records are added.
//
// The bundle (SHA256SUMS-verified, like the papers export): manifest.json,
// skill-candidates.jsonl, explainers.jsonl, SHA256SUMS. Bad records are
// reported and skipped; the rest still import. The record contents are private
// intake data, so failures log file+line+reason only, never contents.
//
// Environment (deploy/skills-import/job.yaml): RANKER_IMPORT_DIR (the export,
// /import in the Job), RANKER_DATABASE_URL, RANKER_S3_ENDPOINT, RANKER_S3_BUCKET,
// RANKER_S3_ACCESS_KEY_ID, RANKER_S3_SECRET_ACCESS_KEY.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadContracts, type SchemaRegistry } from "../contracts/index.ts";
import { pgClient, type Db } from "../db/client.ts";
import { checkScore, composite, KernelError, type DimensionScore, type Policy, type ScoreInput } from "../kernel/index.ts";
import { s3ObjectStore, type ObjectStore } from "../storage/object-store.ts";
import { verifyExport } from "./corpus-import-job.ts";
import { isObject, sha256, shortId, splitLines, type Item, type Original, type Provenance } from "./jsonl-importer.ts";
import {
  GTM_CORPUS_ID,
  GTM_SCORER,
  gtmRelevanceV1,
  scoreExplainer,
  scoreSkill,
  SKILLS_CORPUS_ID,
  SKILLS_SCORER,
  skillsFitV1,
  type ExplainerRecord,
  type SkillRecord,
} from "./skills-policy.ts";

export const SKILLS_FILE = "skill-candidates.jsonl";
export const EXPLAINERS_FILE = "explainers.jsonl";
export const MANIFEST_FILE = "manifest.json";
export const BUNDLE_FILES = [MANIFEST_FILE, SKILLS_FILE, EXPLAINERS_FILE];

const createdAt = "2026-12-11T00:00:00Z";
const importer = "agent:skills-import";
export const skillsFitPolicy = skillsFitV1({ createdBy: "joe", createdAt });
export const gtmRelevancePolicy = gtmRelevanceV1({ createdBy: "joe", createdAt });

/**
 * The provenance recorded on each Original a run writes: who recorded it (the
 * API key's principal for the API path; the importer identity for the direct
 * backfill path), the SPEC A2.2 source kind, and a source label. It is not part
 * of the content hash (the record bytes are), so a retry re-records nothing.
 */
export interface IngestProvenance {
  recordedBy: string;
  sourceKind: Provenance["source_kind"];
  source: string;
}

/** The corpus metadata both the direct importer and the API ingestion seed/verify. */
export const SKILLS_GROUP = {
  corpusId: SKILLS_CORPUS_ID,
  name: "skills",
  description: "Agent skills, playbooks and toolkits surfaced by the skills flywheel, ranked for NonceLogic use.",
  taxonomyId: "cr_tax_skills1",
} as const;
export const GTM_GROUP = {
  corpusId: GTM_CORPUS_ID,
  name: "gtm-explainers",
  description: "Explainer craft surfaced by the tracker scan, ranked by relevance to NonceLogic social GTM.",
  taxonomyId: "cr_tax_gtm1",
} as const;

export interface ImportCounts {
  records: number;
  itemsCreated: number;
  originalsCreated: number;
  duplicates: number;
  scores: number;
  rejected: number;
}

export interface SkillsImportResult {
  skills: ImportCounts;
  explainers: ImportCounts;
  errors: { file: string; line: number; message: string }[];
}

export interface Prepared {
  original: Original;
  item: Item;
  /** The item's canonical Score; null for a duplicate record that only adds its Original as evidence. */
  score: (ScoreInput & { id: string; scored_at: string }) | null;
  bytes: Buffer;
}

const emptyCounts = (): ImportCounts => ({ records: 0, itemsCreated: 0, originalsCreated: 0, duplicates: 0, scores: 0, rejected: 0 });

function clampScoredAt(observedAt: string, now: number): string {
  const t = Date.parse(observedAt);
  if (Number.isNaN(t) || t > now) return new Date(now).toISOString();
  return observedAt;
}

/**
 * Read and validate one bundle corpus file into prepared (Original, Item,
 * Score) triples, deduplicating items on their identity key within the file.
 * Returns the triples and the per-record counts/errors; writes nothing.
 */
export function prepare(
  file: string,
  bytes: Buffer,
  corpusId: string,
  policy: Policy,
  scorerIdentity: string,
  itemType: string,
  score: (rec: SkillRecord | ExplainerRecord, evidence: DimensionScore["evidence"], now: number) => DimensionScore[],
  readRecord: (rec: Record<string, unknown>) => { identity_key: string; title: string; canonical: Record<string, unknown>; observed_at: string } | string,
  registry: SchemaRegistry,
  now: number,
  provenance: IngestProvenance = { recordedBy: importer, sourceKind: "upload", source: file },
  // The item-identity derivation. Both default to the skills/explainers shape
  // (item id = shortId("cr_item_", corpus, identity_key); identity_keys =
  // {key}). The funding corpus overrides them so API-ingested programs match
  // the existing tracker-importer scheme (id over ["program", url], identity
  // keys {url}) and therefore dedupe onto the direct-import rows rather than
  // creating parallel items. Defaults are behavior-preserving for every
  // existing caller.
  itemIdParts: (corpusId: string, identityKey: string) => string[] = (c, k) => [c, k],
  identityKeys: (identityKey: string) => Record<string, string> = (k) => ({ key: k }),
): { prepared: Prepared[]; counts: ImportCounts; errors: { file: string; line: number; message: string }[] } {
  const counts = emptyCounts();
  const errors: { file: string; line: number; message: string }[] = [];
  const prepared: Prepared[] = [];
  const itemById = new Map<string, Prepared>();
  const fail = (line: number, message: string) => {
    counts.rejected++;
    errors.push({ file, line, message });
  };

  splitLines(bytes).forEach((line, index) => {
    const lineNo = index + 1;
    if (line.toString("utf8").trim() === "") return;
    counts.records++;

    let rec: unknown;
    try {
      rec = JSON.parse(line.toString("utf8"));
    } catch (e) {
      return fail(lineNo, `invalid JSON: ${(e as Error).message}`);
    }
    if (!isObject(rec)) return fail(lineNo, "record is not a JSON object");

    const read = readRecord(rec);
    if (typeof read === "string") return fail(lineNo, read);
    if (read.identity_key.trim() === "") return fail(lineNo, "record has no identity key");
    if (read.title.trim() === "") return fail(lineNo, "record has no title");

    const captureHash = sha256(line);
    const originalId = shortId("cr_orig_", corpusId, captureHash);
    const original: Original = {
      id: originalId,
      corpus_id: corpusId,
      content_hash: captureHash,
      media_type: "application/json",
      byte_size: line.byteLength,
      storage_uri: `staged:${captureHash}`,
      source: { source_kind: provenance.sourceKind, source: provenance.source, recorded_by: provenance.recordedBy, at: new Date(now).toISOString(), hash: captureHash },
      raw_metadata: rec,
      tombstoned_at: null,
      tombstone_reason: null,
    };
    counts.originalsCreated++;

    const itemId = shortId("cr_item_", ...itemIdParts(corpusId, read.identity_key));
    const existing = itemById.get(itemId);
    if (existing) {
      // A duplicate record for an item already seen: record its distinct bytes
      // as another Original (evidence), but keep one canonical Score per item.
      counts.duplicates++;
      if (!existing.item.original_ids.includes(originalId)) existing.item.original_ids.push(originalId);
      prepared.push({ original, item: existing.item, bytes: Buffer.from(line), score: null });
      return;
    }
    const item: Item = {
      id: itemId,
      corpus_id: corpusId,
      item_type: itemType,
      title: read.title.length > 500 ? read.title.slice(0, 500) : read.title,
      summary: null,
      canonical_fields: read.canonical,
      original_ids: [originalId],
      identity_keys: identityKeys(read.identity_key),
      status: "active",
      created_at: new Date(now).toISOString(),
      updated_at: new Date(now).toISOString(),
    };

    const dimensionScores = score(rec as unknown as SkillRecord & ExplainerRecord, [{ id: originalId }], now);
    let checked: ScoreInput;
    try {
      checked = checkScore(policy, {
        item_id: itemId,
        policy_id: policy.id,
        policy_version: policy.version,
        dimension_scores: dimensionScores,
        scorer: { identity: scorerIdentity, config: { basis: "deterministic intake scorer", scored_at_provenance: "intake_observation" } },
        source_blind: false,
      }, registry);
    } catch (e) {
      if (e instanceof KernelError) return fail(lineNo, `score rejected: ${e.message}`);
      throw e;
    }

    const prep: Prepared = {
      original,
      item,
      bytes: Buffer.from(line),
      score: {
        ...checked,
        id: shortId("cr_score_", policy.id, originalId),
        scored_at: clampScoredAt(read.observed_at, now),
      },
    };
    itemById.set(itemId, prep);
    prepared.push(prep);
    counts.itemsCreated++;
    counts.scores++;
  });

  return { prepared, counts, errors };
}

/** Read a skill-candidate record into item identity/title/canonical fields. */
export function readSkill(rec: Record<string, unknown>): ReturnType<Parameters<typeof prepare>[7]> {
  const r = rec as unknown as SkillRecord;
  if (typeof r.identity_key !== "string" || typeof r.title !== "string") return "skill record missing identity_key or title";
  if (!["x_candidate", "tracker_repo", "named_seen"].includes(r.record_kind)) return `unknown record_kind ${JSON.stringify(r.record_kind)}`;
  if (typeof r.observed_at !== "string") return "skill record missing observed_at";
  return {
    identity_key: r.identity_key,
    title: r.title,
    observed_at: r.observed_at,
    canonical: {
      record_kind: r.record_kind,
      intake_source: r.intake_source,
      status: r.status,
      domain: r.domain ?? null,
      skill_type: r.skill_type ?? null,
      url: r.url ?? null,
      github: r.github ?? null,
      curation: r.curation ?? null,
      duplicate_of: r.duplicate_of ?? null,
      x: r.x ?? null,
      provenance: { source: r.intake_source, observed_at: r.observed_at },
    },
  };
}

/** Read an explainer record into item identity/title/canonical fields. */
export function readExplainer(rec: Record<string, unknown>): ReturnType<Parameters<typeof prepare>[7]> {
  const r = rec as unknown as ExplainerRecord;
  if (typeof r.identity_key !== "string" || typeof r.title !== "string") return "explainer record missing identity_key or title";
  if (!Array.isArray(r.observations)) return "explainer record missing observations";
  if (typeof r.observed_at !== "string") return "explainer record missing observed_at";
  return {
    identity_key: r.identity_key,
    title: r.title,
    observed_at: r.observed_at,
    canonical: {
      source: r.source,
      technique: r.technique,
      observations: r.observations,
      excluded: !!r.excluded,
      provenance: { source: r.source, observed_at: r.observed_at },
    },
  };
}

/** One corpus and its prepared (Original, Item, Score) triples, ready to write. */
export interface WriteGroup {
  corpusId: string;
  name: string;
  description: string;
  taxonomyId: string;
  policy: Policy;
  prepared: Prepared[];
}

/** The number of rows a write actually inserted (0 everywhere on an idempotent retry). */
export interface WriteCounts {
  originalsInserted: number;
  itemsInserted: number;
  scoresInserted: number;
}

/**
 * Write prepared triples into the ranker behind `db`/`store`, seeding/verifying
 * each group's corpus and policy. Idempotent: every id is content-derived and
 * every write is on-conflict-do-nothing, so a retry inserts nothing. Shared by
 * the direct bundle importer and the authenticated API ingestion, so both take
 * the same preparation, scoring and write path.
 */
export async function writeGroups(groups: WriteGroup[], db: Db, store: ObjectStore): Promise<WriteCounts> {
  const all = groups.flatMap((g) => g.prepared);
  // Deduplicate originals by id before the object-store writes.
  const byOriginal = new Map(all.map((p) => [p.original.id, p]));
  for (const batch of chunk([...byOriginal.values()], 16)) {
    await Promise.all(batch.map((p) => store.put(p.original.content_hash, p.bytes, p.original.media_type)));
  }

  const counts: WriteCounts = { originalsInserted: 0, itemsInserted: 0, scoresInserted: 0 };
  await db.transaction(async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtext($1))", ["skills-flywheel-import"]);
    for (const g of groups) {
      await tx.query("insert into corpora (id,name,description,taxonomy_id,status) values ($1,$2,$3,$4,'active') on conflict (id) do nothing", [g.corpusId, g.name, g.description, g.taxonomyId]);
      const policy = g.policy;
      await tx.query(`insert into policies (id,version,name,corpus_id,dimensions,judge_config,composite_rule,created_by,created_at)
        values ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8,$9) on conflict (id,version) do nothing`, [
        policy.id, policy.version, policy.name, policy.corpus_id, JSON.stringify(policy.dimensions),
        JSON.stringify(policy.judge_config), JSON.stringify(policy.composite_rule), policy.created_by, policy.created_at,
      ]);
      const [match] = await tx.query<{ ok: boolean }>(
        `select dimensions = $3::jsonb and judge_config = $4::jsonb and composite_rule = $5::jsonb and corpus_id = $6 as ok
           from policies where id = $1 and version = $2`,
        [policy.id, policy.version, JSON.stringify(policy.dimensions), JSON.stringify(policy.judge_config), JSON.stringify(policy.composite_rule), policy.corpus_id],
      );
      if (!match?.ok) throw new Error(`stored policy ${policy.id} v${policy.version} differs from skills-policy.ts`);
    }

    // Items and their Originals first (score_events reference items).
    const items = new Map([...byOriginal.values()].map((p) => [p.item.id, p.item]));
    for (const p of byOriginal.values()) {
      const inserted = await tx.query<{ id: string }>(`insert into originals (id,corpus_id,content_hash,media_type,byte_size,storage_uri,source,raw_metadata)
        values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb) on conflict (id) do nothing returning id`, [
        p.original.id, p.original.corpus_id, p.original.content_hash, p.original.media_type, p.original.byte_size,
        store.uri(p.original.content_hash), JSON.stringify(p.original.source), JSON.stringify(p.original.raw_metadata),
      ]);
      counts.originalsInserted += inserted.length;
    }
    for (const item of items.values()) {
      const inserted = await tx.query<{ id: string }>(`insert into items (id,corpus_id,item_type,title,summary,canonical_fields,identity_keys)
        values ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb) on conflict (id) do nothing returning id`, [
        item.id, item.corpus_id, item.item_type, item.title, item.summary, JSON.stringify(item.canonical_fields), JSON.stringify(item.identity_keys),
      ]);
      counts.itemsInserted += inserted.length;
      for (const oid of item.original_ids) {
        await tx.query("insert into item_originals (item_id,original_id) values ($1,$2) on conflict do nothing", [item.id, oid]);
      }
    }
    // One canonical score per item (first record wins; later duplicate records
    // only add their Original to the item, as evidence).
    const scored = new Set<string>();
    for (const p of all) {
      if (p.score === null || scored.has(p.score.id)) continue;
      scored.add(p.score.id);
      const inserted = await tx.query<{ id: string }>(`insert into score_events
        (id,item_id,policy_id,policy_version,dimension_scores,scorer,scored_at,source_blind,recorded_at)
        values ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::timestamptz,$8,clock_timestamp()) on conflict (id) do nothing returning id`, [
        p.score.id, p.score.item_id, p.score.policy_id, p.score.policy_version, JSON.stringify(p.score.dimension_scores),
        JSON.stringify(p.score.scorer), p.score.scored_at, p.score.source_blind,
      ]);
      counts.scoresInserted += inserted.length;
    }
  });
  return counts;
}

/**
 * Import the bundle in `dir` into the ranker behind `db`/`store`. Idempotent:
 * every id is content-derived and every write is on-conflict-do-nothing. This is
 * the historical backfill / recovery path; the recurring daily path is the
 * authenticated API ingestion (src/api/ingest-skills.ts), which shares the same
 * preparation and `writeGroups` write core.
 */
export async function importSkillsBundle(dir: string, db: Db, store: ObjectStore, now = Date.now()): Promise<SkillsImportResult> {
  verifyExport(dir, BUNDLE_FILES);
  const registry = loadContracts().registry;

  const skills = prepare(
    SKILLS_FILE, readFileSync(join(dir, SKILLS_FILE)), SKILLS_CORPUS_ID, skillsFitPolicy, SKILLS_SCORER.identity, "skill",
    (rec, evidence, n) => scoreSkill(rec as SkillRecord, evidence, n), readSkill, registry, now,
  );
  const explainers = prepare(
    EXPLAINERS_FILE, readFileSync(join(dir, EXPLAINERS_FILE)), GTM_CORPUS_ID, gtmRelevancePolicy, GTM_SCORER.identity, "explainer",
    (rec, evidence, n) => scoreExplainer(rec as ExplainerRecord, evidence, n), readExplainer, registry, now,
  );

  await writeGroups([
    { ...SKILLS_GROUP, policy: skillsFitPolicy, prepared: skills.prepared },
    { ...GTM_GROUP, policy: gtmRelevancePolicy, prepared: explainers.prepared },
  ], db, store);

  return { skills: skills.counts, explainers: explainers.counts, errors: [...skills.errors, ...explainers.errors] };
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** The composite each prepared score would receive (for a local dry-run summary). */
export function previewComposite(policy: Policy, scores: DimensionScore[]): number {
  return composite(policy, scores);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  function required(key: string): string {
    const value = process.env[key];
    if (!value) throw new Error(`${key} is required`);
    return value;
  }
  const dir = required("RANKER_IMPORT_DIR");
  if (process.argv.includes("--check")) {
    // Read-only: validate the bundle and report counts, writing nothing.
    const registry = loadContracts().registry;
    const now = Date.now();
    const s = prepare(SKILLS_FILE, readFileSync(join(dir, SKILLS_FILE)), SKILLS_CORPUS_ID, skillsFitPolicy, SKILLS_SCORER.identity, "skill",
      (rec, evidence, n) => scoreSkill(rec as SkillRecord, evidence, n), readSkill, registry, now);
    const e = prepare(EXPLAINERS_FILE, readFileSync(join(dir, EXPLAINERS_FILE)), GTM_CORPUS_ID, gtmRelevancePolicy, GTM_SCORER.identity, "explainer",
      (rec, evidence, n) => scoreExplainer(rec as ExplainerRecord, evidence, n), readExplainer, registry, now);
    verifyExport(dir, BUNDLE_FILES);
    console.log(JSON.stringify({ skills: s.counts, explainers: e.counts, errors: [...s.errors, ...e.errors] }));
  } else {
    const db = pgClient(required("RANKER_DATABASE_URL"));
    try {
      const store = s3ObjectStore({
        endpoint: required("RANKER_S3_ENDPOINT"), bucket: required("RANKER_S3_BUCKET"),
        accessKeyId: required("RANKER_S3_ACCESS_KEY_ID"), secretAccessKey: required("RANKER_S3_SECRET_ACCESS_KEY"),
      });
      console.log(JSON.stringify(await importSkillsBundle(dir, db, store)));
    } catch (error) {
      console.error(`Skills import failed: ${error instanceof Error ? error.name : "unknown error"}: ${error instanceof Error ? error.message : ""}`);
      process.exitCode = 1;
    } finally {
      await db.end();
    }
  }
}
