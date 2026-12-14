// get_corpus_status over the REST contract (contracts/openapi.json, operationId
// get_corpus_status): an authenticated read of one corpus's identity and its
// row counts — item count, and the Original and Score-event counts the model
// supports cleanly — sufficient to verify a daily ingestion without any direct
// database access (no psql). It returns no record contents, only the corpus's
// own fields and aggregate counts.
import type { Queryable } from "../db/client.ts";
import type { ApiResponse } from "./capture.ts";

export interface CorpusStatusDeps {
  /** The ranker database, as the app role. */
  db: Queryable;
}

/** The contract's CorpusStatus response: corpus identity and aggregate counts. */
export interface CorpusStatus {
  corpus_id: string;
  name: string;
  status: string;
  /** Items in the corpus (all statuses). */
  item_count: number;
  /** Items in the corpus whose status is active. */
  active_item_count: number;
  /** Originals (captured record bytes) held in the corpus. */
  original_count: number;
  /** Score events recorded against the corpus's items (append-only; includes retracted). */
  score_event_count: number;
}

const CORPUS_ID = /^cr_corpus_[A-Za-z0-9]+$/;
const error = (status: number, code: string, message: string): ApiResponse => ({ status, body: { error: code, message } });

/** Handle GET /v1/corpora/{corpus_id} with an already-decoded corpus_id. */
export async function corpusStatus(corpusId: string, deps: CorpusStatusDeps): Promise<ApiResponse> {
  if (!CORPUS_ID.test(corpusId)) return error(400, "invalid_corpus_id", "corpus_id is not a corpus id (cr_corpus_...)");

  const [row] = await deps.db.query<{ status: CorpusStatus | null }>(
    `select case when c.id is null then null else json_build_object(
        'corpus_id', c.id,
        'name', c.name,
        'status', c.status,
        'item_count', (select count(*) from items i where i.corpus_id = c.id),
        'active_item_count', (select count(*) from items i where i.corpus_id = c.id and i.status = 'active'),
        'original_count', (select count(*) from originals o where o.corpus_id = c.id),
        'score_event_count', (select count(*) from score_events se join items i on i.id = se.item_id where i.corpus_id = c.id)
      ) end as status
      from (select $1::text as id) q
      left join corpora c on c.id = q.id`,
    [corpusId],
  );
  if (!row?.status) return error(404, "corpus_not_found", `no corpus ${corpusId}`);
  // The counts arrive as strings from json_build_object(count(*)); coerce to numbers.
  const s = row.status;
  const body: CorpusStatus = {
    corpus_id: s.corpus_id,
    name: s.name,
    status: s.status,
    item_count: Number(s.item_count),
    active_item_count: Number(s.active_item_count),
    original_count: Number(s.original_count),
    score_event_count: Number(s.score_event_count),
  };
  return { status: 200, body };
}
