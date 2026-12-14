// SPEC A3 `ingest_paper` over the REST contract (contracts/openapi.json,
// operationId ingest_paper): an authenticated caller adds paper Items to a
// corpus. The Item id is the JSONL importer's id (shortId of corpus + normalised
// arXiv id), so a paper already imported by ranker-daily-paper-import or
// ranker-corpus-import is the same row, not a second one. An existing Item is
// also matched on its identity keys (arxiv_id, or url when that url does not
// belong to a different arXiv id). Publication-version rows (identity key
// publication_version) stay separate, as they do in the importer.
//
// The submission is stored as an Original, content-addressed like capture.
// recorded_by is the authenticated principal, never a field the client sends.
//
// Scoring is not implied by intake and nothing is queued. Without a `score`,
// the Item is stored unscored: get_top_n ranks only live Score events, so an
// unscored paper does not appear and does not change the ranking of papers
// that have scores. With a `score`, the payload is the `score` operation
// without item_id and is checked by the same kernel rules (checkScore),
// including the policy's allowed scorers. A rejected score writes nothing for
// that paper. An identical score (same scorer, dimensions, scored_at,
// source_blind) is one Score event, so a retry does not append a duplicate.
// Scores stay append-only: a different payload appends a new event.
import { loadContracts, openapiUri, schemaUri, type SchemaRegistry } from "../contracts/index.ts";
import { deepEqual } from "../contracts/json-schema.ts";
import type { Db, Queryable } from "../db/client.ts";
import { normalizeArxivId, sha256, shortId, type Item, type Original, type Provenance } from "../import/jsonl-importer.ts";
import { checkScore, KernelError, type DimensionScore, type Policy, type Scorer } from "../kernel/index.ts";
import type { ObjectStore } from "../storage/object-store.ts";
import type { ApiResponse } from "./capture.ts";

export interface IngestDeps {
  /** The ranker database, as the app role. One transaction per paper. */
  db: Queryable & Pick<Db, "transaction">;
  now: () => Date;
  /** Content-addressed store the submission bytes are written to. */
  store: ObjectStore;
}

/** One paper in an ingest request, after the contract schema has accepted it. */
interface IngestPaper {
  arxiv_id: string;
  title: string;
  authors?: string[];
  abstract?: string;
  venue?: string;
  published?: string;
  categories?: string[];
  url?: string;
  doi?: string;
  source: { source_kind: Provenance["source_kind"]; source: string };
  /**
   * Declares a publication transition: this submission is the published version of
   * its arXiv preprint and becomes a separate publication_version Item (the same id
   * the JSONL importer derives). Without it, the submission operates only on the
   * preprint row and leaves any publication_version row alone.
   */
  publication?: { version: string; journal_ref: string; supersedes: string };
  score?: {
    policy_id: string;
    policy_version: number;
    dimension_scores: DimensionScore[];
    scorer: Scorer;
    source_blind: boolean;
    scored_at?: string;
  };
}

export interface IngestPaperResult {
  arxiv_id: string;
  outcome: "created" | "updated" | "unchanged" | "rejected";
  item_id: string | null;
  original_id: string | null;
  original_created: boolean;
  submitted_by: string;
  score_event_id: string | null;
  error: { error: string; message: string } | null;
}

type StoredItem = {
  id: string;
  item_type: string;
  title: string;
  summary: string | null;
  canonical_fields: Record<string, unknown>;
  identity_keys: Record<string, unknown>;
  status: string;
  created_at: string;
}

type CitedPolicy = Pick<Policy, "id" | "version" | "dimensions" | "judge_config"> & { corpus_id: string };

let registry: SchemaRegistry | undefined;
function contractErrors(value: unknown, uri: string): string[] {
  registry ??= loadContracts().registry;
  return registry.validate(value, uri).map((e) => `${e.instancePath || "/"} ${e.message}`);
}

const INGEST_REQUEST = () => `${openapiUri()}#/components/schemas/IngestPapersRequest`;
const AGENT = /^[a-z][a-z0-9._-]*(:[a-z0-9][a-z0-9._-]*)?$/;
const PUB_VERSION = /^v[1-9][0-9]*$/;
const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;
const error = (status: number, code: string, message: string): ApiResponse => ({ status, body: { error: code, message } });

function httpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** Stable JSON for score-event identity. Key order must not change the id. */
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

function rejected(
  arxivId: string,
  principal: string,
  code: string,
  message: string,
  itemId: string | null = null,
): IngestPaperResult {
  return {
    arxiv_id: arxivId,
    outcome: "rejected",
    item_id: itemId,
    original_id: null,
    original_created: false,
    submitted_by: principal,
    score_event_id: null,
    error: { error: code, message },
  };
}

function stringKeys(raw: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) if (typeof v === "string") out[k] = v;
  return out;
}

/** Handle POST /v1/corpora/{corpus_id}/papers. `principal` is the API key's owner. */
export async function ingestPapers(corpusId: string, rawBody: string, principal: string, deps: IngestDeps): Promise<ApiResponse> {
  if (!AGENT.test(principal) || principal.length > 200) {
    return error(500, "invalid_principal", `authenticated principal ${principal} is not an agent identity`);
  }
  const badPath = contractErrors(corpusId, schemaUri("common.schema.json") + "#/$defs/corpus_id");
  if (badPath.length > 0) return error(400, "invalid_corpus_id", `corpus_id ${badPath.join("; ")}`);

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch (e) {
    return error(400, "invalid_json", `request body is not JSON: ${(e as Error).message}`);
  }
  const problems = contractErrors(body, INGEST_REQUEST());
  if (problems.length > 0) return error(400, "invalid_request", problems.join("; "));
  const papers = (body as { papers: IngestPaper[] }).papers;

  const [found] = await deps.db.query<{ exists: boolean }>("select exists (select 1 from corpora where id = $1) as exists", [corpusId]);
  if (!found?.exists) return error(404, "corpus_not_found", `no corpus ${corpusId}`);

  const results: IngestPaperResult[] = [];
  for (const paper of papers) results.push(await ingestOne(corpusId, paper, principal, deps));
  return { status: 200, body: { results } };
}

async function ingestOne(corpusId: string, paper: IngestPaper, principal: string, deps: IngestDeps): Promise<IngestPaperResult> {
  const arxivId = normalizeArxivId(paper.arxiv_id);
  if (arxivId === undefined) {
    return rejected(paper.arxiv_id, principal, "invalid_arxiv_id", `arxiv_id ${paper.arxiv_id} is not an arXiv id`);
  }
  const title = paper.title.trim();
  if (title === "") return rejected(arxivId, principal, "invalid_title", "title is empty");
  if (paper.url !== undefined && !httpUrl(paper.url)) {
    return rejected(arxivId, principal, "invalid_url", "url must be an http or https URL");
  }

  // A publication transition (the importer's trigger: published version of this
  // arXiv id, with a vN version and a journal_ref) is a SEPARATE publication_version
  // Item. Without `publication`, the submission is an ordinary preprint intake.
  let transition: { version: string; journal_ref: string; supersedes: string } | null = null;
  if (paper.publication) {
    const p = paper.publication;
    if (!PUB_VERSION.test(p.version) || p.journal_ref.trim() === "" || normalizeArxivId(p.supersedes) !== arxivId) {
      return rejected(arxivId, principal, "invalid_publication", `publication must name arXiv ${arxivId} with a vN version and a journal_ref`);
    }
    transition = p;
  }

  const now = deps.now();
  const nowIso = now.toISOString();
  const deterministicId = transition
    ? shortId("cr_item_", corpusId, arxivId, "publication", transition.version)
    : shortId("cr_item_", corpusId, arxivId);

  return deps.db.transaction(async (tx) => {
    // One corpus-wide lock so two submissions that match the same Item by
    // arXiv id or url cannot both insert it.
    await tx.query("select pg_advisory_xact_lock(hashtext($1))", [corpusId]);

    // A transition matches only its own publication_version row (by id); a preprint
    // intake matches preprint rows by id / arXiv id / url and never a publication row.
    const [existing] = transition
      ? await tx.query<StoredItem>(
          `select id, item_type, title, summary, canonical_fields, identity_keys, status,
                  to_char(created_at at time zone 'UTC', ${ISO}) as created_at
             from items
            where corpus_id = $1 and id = $2 and jsonb_exists(identity_keys, 'publication_version')
            limit 1`,
          [corpusId, deterministicId],
        )
      : await tx.query<StoredItem>(
          `select id, item_type, title, summary, canonical_fields, identity_keys, status,
                  to_char(created_at at time zone 'UTC', ${ISO}) as created_at
             from items
            where corpus_id = $1
              and not jsonb_exists(identity_keys, 'publication_version')
              and (
                id = $2
                or identity_keys->>'arxiv_id' = $3
                or ($4::text is not null and identity_keys->>'url' = $4
                    and coalesce(identity_keys->>'arxiv_id', $3) = $3)
              )
            order by case when item_type = 'paper' and status = 'active' then 0
                          when status = 'active' then 1
                          else 2 end,
                     case when identity_keys->>'arxiv_id' = $3 then 0 else 1 end,
                     case when id = $2 then 0 else 1 end
            limit 1`,
          [corpusId, deterministicId, arxivId, paper.url ?? null],
        );

    if (existing && existing.identity_keys.arxiv_id !== undefined && existing.identity_keys.arxiv_id !== arxivId) {
      return rejected(arxivId, principal, "identity_conflict", `item ${existing.id} is not arXiv ${arxivId}`, existing.id);
    }
    if (existing && existing.item_type !== "paper") {
      return rejected(arxivId, principal, "item_not_paper", `item ${existing.id} is a ${existing.item_type}, not a paper`, existing.id);
    }
    if (existing && existing.status !== "active") {
      return rejected(arxivId, principal, "item_not_active", `item ${existing.id} is ${existing.status}`, existing.id);
    }

    const itemId = existing?.id ?? deterministicId;
    const identity = buildIdentity(arxivId, paper, existing?.identity_keys ?? null, transition);
    const canonical = buildCanonical(arxivId, paper, existing?.canonical_fields ?? null, identity, transition);
    const record = submissionRecord(arxivId, title, paper, principal, canonical.venue as string, identity.url!, transition);
    const bytes = Buffer.from(JSON.stringify(record));
    const hash = sha256(bytes);
    const originalId = shortId("cr_orig_", corpusId, hash);
    const source: Provenance = {
      source_kind: paper.source.source_kind,
      source: paper.source.source,
      recorded_by: principal,
      at: nowIso,
      hash,
    };
    const original: Original = {
      id: originalId,
      corpus_id: corpusId,
      content_hash: hash,
      media_type: "application/json",
      byte_size: bytes.byteLength,
      storage_uri: deps.store.uri(hash),
      source,
      raw_metadata: record,
      tombstoned_at: null,
      tombstone_reason: null,
    };
    const originalProblems = contractErrors(original, schemaUri("original.schema.json"));
    if (originalProblems.length > 0) {
      return rejected(arxivId, principal, "invalid_request", `submission is not a valid Original: ${originalProblems.join("; ")}`);
    }

    const priorOriginals = existing
      ? (await tx.query<{ original_id: string }>("select original_id from item_originals where item_id = $1", [itemId])).map(
          (r) => r.original_id,
        )
      : [];
    const originalIds = priorOriginals.includes(originalId) ? priorOriginals : [...priorOriginals, originalId];
    const item: Item = {
      id: itemId,
      corpus_id: corpusId,
      item_type: "paper",
      title,
      summary: existing?.summary ?? null,
      canonical_fields: canonical,
      original_ids: originalIds,
      identity_keys: identity,
      status: "active",
      created_at: existing?.created_at ?? nowIso,
      updated_at: nowIso,
    };
    const itemProblems = contractErrors(item, schemaUri("item.schema.json"));
    if (itemProblems.length > 0) {
      return rejected(arxivId, principal, "invalid_request", `submission is not a valid Item: ${itemProblems.join("; ")}`, existing?.id ?? null);
    }

    let checked: { dimension_scores: DimensionScore[]; scorer: Scorer; source_blind: boolean; scoredAt: string } | undefined;
    if (paper.score) {
      if (paper.score.scored_at !== undefined && Date.parse(paper.score.scored_at) > now.getTime()) {
        return rejected(arxivId, principal, "invalid_request", `/score/scored_at ${paper.score.scored_at} is in the future`, existing?.id ?? null);
      }
      const [policyRow] = await tx.query<{ found: { policy: CitedPolicy | null; policy_exists: boolean } }>(
        `select json_build_object(
            'policy', (select json_build_object('id', id, 'version', version, 'dimensions', dimensions,
                                                'judge_config', judge_config, 'corpus_id', corpus_id)
                         from policies where id = $1 and version = $2),
            'policy_exists', exists (select 1 from policies where id = $1)) as found`,
        [paper.score.policy_id, paper.score.policy_version],
      );
      const policy = policyRow?.found.policy ?? null;
      const policyExists = policyRow?.found.policy_exists ?? false;
      if (policy === null) {
        return rejected(
          arxivId,
          principal,
          policyExists ? "policy_version_not_found" : "policy_not_found",
          policyExists
            ? `policy ${paper.score.policy_id} has no version ${paper.score.policy_version}`
            : `policy ${paper.score.policy_id} does not exist`,
          existing?.id ?? null,
        );
      }
      if (policy.corpus_id !== corpusId) {
        return rejected(
          arxivId,
          principal,
          "corpus_mismatch",
          `policy ${policy.id} belongs to corpus ${policy.corpus_id}, not ${corpusId}`,
          existing?.id ?? null,
        );
      }
      const dimension_scores = paper.score.dimension_scores.map((d) => ({
        ...d,
        evidence: d.evidence.length === 0 ? [{ id: originalId }] : d.evidence,
      }));
      try {
        const ok = checkScore(
          policy,
          {
            item_id: itemId,
            policy_id: paper.score.policy_id,
            policy_version: paper.score.policy_version,
            dimension_scores,
            scorer: paper.score.scorer,
            source_blind: paper.score.source_blind,
          },
          registry ?? loadContracts().registry,
        );
        checked = { dimension_scores: ok.dimension_scores, scorer: ok.scorer, source_blind: ok.source_blind, scoredAt: paper.score.scored_at ?? nowIso };
      } catch (e) {
        if (!(e instanceof KernelError)) throw e;
        return rejected(arxivId, principal, e.code, e.message, existing?.id ?? null);
      }
    }

    // Bytes are durable before any Original names them. The key is the content
    // hash, so writing the same submission again is harmless.
    await deps.store.put(hash, bytes, original.media_type);

    const insertedOriginal = await tx.query<{ id: string }>(
      `insert into originals (id, corpus_id, content_hash, media_type, byte_size, storage_uri, source, raw_metadata)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)
       on conflict (corpus_id, content_hash) do nothing
       returning id`,
      [originalId, corpusId, hash, original.media_type, original.byte_size, original.storage_uri, JSON.stringify(source), JSON.stringify(record)],
    );
    const storedOriginalId = insertedOriginal[0]?.id ?? (
      await tx.query<{ id: string }>("select id from originals where corpus_id = $1 and content_hash = $2", [corpusId, hash])
    )[0]?.id;
    if (storedOriginalId !== originalId) {
      throw new Error(`original ${hash} in ${corpusId} is stored as ${storedOriginalId}, not ${originalId}`);
    }
    const originalCreated = insertedOriginal.length > 0;

    const sameItem = existing !== undefined
      && existing.title === title
      && deepEqual(existing.canonical_fields, canonical)
      && deepEqual(stringKeys(existing.identity_keys), identity);
    if (existing === undefined) {
      await tx.query(
        `insert into items (id, corpus_id, item_type, title, summary, canonical_fields, identity_keys, status, created_at, updated_at)
         values ($1, $2, 'paper', $3, null, $4::jsonb, $5::jsonb, 'active', $6::timestamptz, $6::timestamptz)`,
        [itemId, corpusId, title, JSON.stringify(canonical), JSON.stringify(identity), nowIso],
      );
    } else if (!sameItem) {
      await tx.query(
        `update items set title = $2, canonical_fields = $3::jsonb, identity_keys = $4::jsonb, updated_at = $5::timestamptz
          where id = $1 and corpus_id = $6`,
        [itemId, title, JSON.stringify(canonical), JSON.stringify(identity), nowIso, corpusId],
      );
    }

    const linked = await tx.query(
      "insert into item_originals (item_id, original_id) values ($1, $2) on conflict do nothing returning item_id",
      [itemId, originalId],
    );

    let scoreEventId: string | null = null;
    let scoreAppended = false;
    if (checked && paper.score) {
      scoreEventId = shortId(
        "cr_score_",
        itemId,
        paper.score.policy_id,
        String(paper.score.policy_version),
        canonicalJson(checked.scorer),
        canonicalJson(checked.dimension_scores),
        checked.scoredAt,
        checked.source_blind ? "1" : "0",
      );
      const insertedScore = await tx.query<{ id: string }>(
        `insert into score_events (id, item_id, policy_id, policy_version, dimension_scores, scorer, scored_at, source_blind)
         values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::timestamptz, $8)
         on conflict (id) do nothing
         returning id`,
        [
          scoreEventId,
          itemId,
          paper.score.policy_id,
          paper.score.policy_version,
          JSON.stringify(checked.dimension_scores),
          JSON.stringify(checked.scorer),
          checked.scoredAt,
          checked.source_blind,
        ],
      );
      scoreAppended = insertedScore.length > 0;
    }

    const changed = existing === undefined ? false : !sameItem || originalCreated || linked.length > 0 || scoreAppended;
    const outcome = existing === undefined ? "created" : changed ? "updated" : "unchanged";
    return {
      arxiv_id: arxivId,
      outcome,
      item_id: itemId,
      original_id: originalId,
      original_created: originalCreated,
      submitted_by: principal,
      score_event_id: scoreEventId,
      error: null,
    };
  });
}

type Transition = { version: string; journal_ref: string; supersedes: string };

function buildIdentity(arxivId: string, paper: IngestPaper, existing: Record<string, unknown> | null, transition: Transition | null): Record<string, string> {
  const identity = existing ? stringKeys(existing) : {};
  if (!transition) delete identity.publication_version;
  identity.arxiv_id = arxivId;
  if (transition) {
    identity.publication_version = transition.version;
    identity.url = paper.url ?? `https://arxiv.org/abs/${arxivId}${transition.version}`;
  } else if (paper.url !== undefined) {
    identity.url = paper.url;
  } else if (identity.url === undefined) {
    identity.url = `https://arxiv.org/abs/${arxivId}`;
  }
  if (paper.doi !== undefined) identity.doi = paper.doi;
  return identity;
}

function buildCanonical(
  arxivId: string,
  paper: IngestPaper,
  existing: Record<string, unknown> | null,
  identity: Record<string, string>,
  transition: Transition | null,
): Record<string, unknown> {
  const base = existing ? { ...existing } : {};
  const venue = paper.venue ?? (typeof base.venue === "string" && base.venue !== "" ? base.venue : "arXiv");
  const fields: Record<string, unknown> = { ...base, arxiv_id: arxivId, venue, url: identity.url };
  if (paper.authors !== undefined) fields.authors = paper.authors;
  if (paper.abstract !== undefined) fields.abstract = paper.abstract;
  if (paper.published !== undefined) fields.published = paper.published;
  if (paper.categories !== undefined) fields.categories = paper.categories;
  if (paper.doi !== undefined) fields.doi = paper.doi;
  if (transition) {
    fields.journal_ref = transition.journal_ref;
    fields.supersedes = transition.supersedes;
    fields.version = transition.version;
  }
  return fields;
}

/** The bytes of this submission. Omitted canonical fields are not in the Original; the Item keeps its stored values. */
function submissionRecord(
  arxivId: string,
  title: string,
  paper: IngestPaper,
  principal: string,
  venue: string,
  url: string,
  transition: Transition | null,
): Record<string, unknown> {
  const rec: Record<string, unknown> = { arxiv_id: arxivId, title, venue, url };
  if (paper.authors !== undefined) rec.authors = paper.authors;
  if (paper.abstract !== undefined) rec.abstract = paper.abstract;
  if (paper.published !== undefined) rec.published = paper.published;
  if (paper.categories !== undefined) rec.categories = paper.categories;
  if (paper.doi !== undefined) rec.doi = paper.doi;
  if (transition) {
    rec.publication = { version: transition.version, journal_ref: transition.journal_ref, supersedes: transition.supersedes };
  }
  rec.source = { source_kind: paper.source.source_kind, source: paper.source.source };
  rec.submitted_by = principal;
  return rec;
}
