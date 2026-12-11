// Grants-tracker direct-DB import runner (CRANK-382, SPEC §A7 Phase 2): loads
// one grants-tracker CSV export into the deployed ranker's funding corpus
// (cr_corpus_funding) as the ranker service role, the same direct-DB path as
// the skills and daily/history paper imports.
//
// It mirrors skills-import.ts: the CSV's rows are parsed by the shared funding
// library (importTrackerCsv), each row's exact bytes become a content-addressed
// Original uploaded to the ranker's own MinIO bucket, and the funding program
// it describes becomes a `program` Item deduplicated on its normalised program
// URL. Every id is derived from content and every write is on-conflict-do-
// nothing, so re-running the same (or a grown) export is idempotent: nothing is
// duplicated and new rows are added.
//
// Unlike skills-import, this writes NO score_events: the tracker carries no
// intake score, and the funding-fit scoring path (joe, under cr_pol_funding v1)
// is a separate, human-scored flow out of this runner's scope. The corpus and
// its policy are seeded by migration 0002_funding_corpus; this runner only
// inserts the corpus row on-conflict-do-nothing (a no-op against a migrated DB)
// so it is self-contained, and never touches the policy.
//
// The export is a single CSV in RANKER_IMPORT_DIR. The runner imports the file
// named `grants-tracker.csv` when present; otherwise, if the directory holds
// exactly one *.csv file, it imports that one (and refuses when zero or several
// are present, so the staged export is never ambiguous). Bad rows (a missing or
// non-http(s) Apply link / Program URL) are reported and skipped; the rest
// still import. The row contents are private funding-intake data, so failures
// carry file+line+reason only, never contents.
//
// Environment (deploy/funding-import/job.yaml): RANKER_IMPORT_DIR (the export,
// /import in the Job), RANKER_DATABASE_URL, RANKER_S3_ENDPOINT, RANKER_S3_BUCKET,
// RANKER_S3_ACCESS_KEY_ID, RANKER_S3_SECRET_ACCESS_KEY.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FUNDING_CORPUS_ID, FUNDING_CORPUS_NAME, FUNDING_TAXONOMY_ID } from "../funding/funding-fit.ts";
import { pgClient, type Db } from "../db/client.ts";
import { s3ObjectStore, type ObjectStore } from "../storage/object-store.ts";
import { CorpusStore } from "./jsonl-importer.ts";
import { importTrackerCsv } from "./tracker-importer.ts";

/** The canonical file name the runner imports; a lone *.csv is the fallback. */
export const GRANTS_FILE = "grants-tracker.csv";
const importer = "agent:funding-import";
/** MinIO stores objects content-addressed; the Original's storage_uri is derived from the store. */
const STORAGE_URI_PREFIX = "s3://ranker-originals/";

export interface FundingImportCounts {
  records: number;
  itemsCreated: number;
  originalsCreated: number;
  duplicates: number;
  errors: number;
}

export interface FundingImportResult {
  counts: FundingImportCounts;
  errors: { file: string; line: number; message: string }[];
}

/**
 * The grants CSV in `dir`: `grants-tracker.csv` when present, else the lone
 * *.csv file. Throws when the directory holds no CSV or several and no
 * canonically-named one, so a mis-staged export never imports silently.
 */
export function grantsCsvName(dir: string): string {
  const csvs = readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".csv"));
  if (csvs.includes(GRANTS_FILE)) return GRANTS_FILE;
  if (csvs.length === 1) return csvs[0]!;
  if (csvs.length === 0) throw new Error(`no CSV export in ${dir} (expected ${GRANTS_FILE} or a single *.csv)`);
  throw new Error(`several CSV files in ${dir} and none named ${GRANTS_FILE}: ${csvs.join(", ")}`);
}

/**
 * Import the grants-tracker CSV in `dir` into the funding corpus behind
 * `db`/`store`. Idempotent: every id is content-derived and every write is
 * on-conflict-do-nothing. Resolves with the per-row counts and any skipped-row
 * errors; persists Items and Originals only (no score_events).
 */
export async function importFundingTracker(dir: string, db: Db, store: ObjectStore, now = new Date()): Promise<FundingImportResult> {
  const file = grantsCsvName(dir);
  const bytes = readFileSync(join(dir, file));

  const corpus = new CorpusStore();
  const rawByHash = new Map<string, Buffer>();
  const report = importTrackerCsv(bytes, corpus, {
    corpusId: FUNDING_CORPUS_ID,
    source: file,
    importedBy: importer,
    now: now.toISOString(),
    storageUriPrefix: STORAGE_URI_PREFIX,
  }, rawByHash);

  const originals = corpus.originals();
  const items = corpus.items();

  // The source evidence is durable before the database transaction publishes
  // it; content-addressed, so an interrupted run can upload again.
  for (let i = 0; i < originals.length; i += 16) {
    await Promise.all(originals.slice(i, i + 16).map((o) => store.put(o.content_hash, rawByHash.get(o.content_hash)!, o.media_type)));
  }

  await db.transaction(async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtext($1))", [FUNDING_CORPUS_ID]);
    // Migration 0002 already seeds the corpus; this on-conflict-do-nothing keeps
    // that row and makes the runner self-contained, and never writes the policy.
    await tx.query("insert into corpora (id,name,description,taxonomy_id,status) values ($1,$2,$3,$4,'active') on conflict (id) do nothing", [
      FUNDING_CORPUS_ID, FUNDING_CORPUS_NAME, "Investors and funding opportunities. Item types: program and investor.", FUNDING_TAXONOMY_ID,
    ]);
    for (const o of originals) {
      await tx.query(`insert into originals (id,corpus_id,content_hash,media_type,byte_size,storage_uri,source,raw_metadata)
        values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb) on conflict (id) do nothing`, [
        o.id, o.corpus_id, o.content_hash, o.media_type, o.byte_size, store.uri(o.content_hash),
        JSON.stringify(o.source), JSON.stringify(o.raw_metadata),
      ]);
    }
    for (const item of items) {
      await tx.query(`insert into items (id,corpus_id,item_type,title,summary,canonical_fields,identity_keys)
        values ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb) on conflict (id) do nothing`, [
        item.id, item.corpus_id, item.item_type, item.title, item.summary,
        JSON.stringify(item.canonical_fields), JSON.stringify(item.identity_keys),
      ]);
      for (const oid of item.original_ids) {
        await tx.query("insert into item_originals (item_id,original_id) values ($1,$2) on conflict do nothing", [item.id, oid]);
      }
    }
  });

  return {
    counts: {
      records: report.records,
      itemsCreated: report.itemsCreated,
      originalsCreated: report.originalsCreated,
      duplicates: report.duplicateRecords,
      errors: report.errors.length,
    },
    errors: report.errors.map((e) => ({ file, line: e.line, message: e.message })),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  function required(key: string): string {
    const value = process.env[key];
    if (!value) throw new Error(`${key} is required`);
    return value;
  }
  const dir = required("RANKER_IMPORT_DIR");
  const db = pgClient(required("RANKER_DATABASE_URL"));
  try {
    const store = s3ObjectStore({
      endpoint: required("RANKER_S3_ENDPOINT"), bucket: required("RANKER_S3_BUCKET"),
      accessKeyId: required("RANKER_S3_ACCESS_KEY_ID"), secretAccessKey: required("RANKER_S3_SECRET_ACCESS_KEY"),
    });
    const { counts, errors } = await importFundingTracker(dir, db, store);
    console.log(JSON.stringify({ ...counts, errorsDetail: errors }));
  } catch (error) {
    console.error(`Funding import failed: ${error instanceof Error ? error.name : "unknown error"}: ${error instanceof Error ? error.message : ""}`);
    process.exitCode = 1;
  } finally {
    await db.end();
  }
}
