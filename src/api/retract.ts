// SPEC A3 `retract_score` over the frozen REST contract (contracts/openapi.json,
// operationId retract_score). A retraction is a new row in score_retractions.
// The Score event stays as it was recorded. Dependent Ranked Views are marked
// stale. The actor is the API key's principal: the body's actor is required by
// the contract and is not stored.
import { loadContracts, openapiUri, schemaUri, type SchemaRegistry } from "../contracts/index.ts";
import type { Db, Queryable } from "../db/client.ts";
import type { ScoreEvent } from "../kernel/index.ts";
import type { ApiResponse } from "./capture.ts";

export interface RetractDeps {
  db: Queryable & Pick<Db, "transaction">;
  now: () => Date;
}

let registry: SchemaRegistry | undefined;
const contracts = () => (registry ??= loadContracts().registry);

const REQUEST = () => `${openapiUri()}#/components/schemas/RetractScoreRequest`;
const SCORE_ID = /^cr_score_[A-Za-z0-9]+$/;
const AGENT = /^[a-z][a-z0-9._-]*(:[a-z0-9][a-z0-9._-]*)?$/;
const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;
const error = (status: number, code: string, message: string): ApiResponse => ({ status, body: { error: code, message } });

function pgCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err && typeof (err as { code: unknown }).code === "string") {
    return (err as { code: string }).code;
  }
  return undefined;
}

/** Handle POST /v1/scores/{score_event_id}/retract. `principal` is the API key's owner. */
export async function retractScore(scoreEventId: string, rawBody: string, principal: string, deps: RetractDeps): Promise<ApiResponse> {
  if (!AGENT.test(principal) || principal.length > 200) {
    return error(500, "invalid_principal", `authenticated principal ${principal} is not an agent identity`);
  }
  if (!SCORE_ID.test(scoreEventId)) return error(400, "invalid_request", "score_event_id is not a score event id (cr_score_...)");

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch (e) {
    return error(400, "invalid_json", `request body is not JSON: ${(e as Error).message}`);
  }
  const problems = contracts()
    .validate(body, REQUEST())
    .map((e) => `${e.instancePath || "/"} ${e.message}`);
  if (problems.length > 0) return error(400, "invalid_request", problems.join("; "));
  const reason = (body as { reason: string }).reason.trim();
  if (reason === "") return error(400, "invalid_request", "a retraction requires a reason");

  const at = deps.now().toISOString();
  try {
    return await deps.db.transaction(async (tx) => {
      await tx.query("select pg_advisory_xact_lock(hashtext($1))", [scoreEventId]);
      const [found] = await tx.query<{ id: string }>("select id from score_events where id = $1", [scoreEventId]);
      if (!found) return error(404, "score_not_found", `score ${scoreEventId} does not exist`);
      const [prior] = await tx.query<{ score_event_id: string }>(
        "select score_event_id from score_retractions where score_event_id = $1",
        [scoreEventId],
      );
      if (prior) return error(409, "already_retracted", `score ${scoreEventId} is already retracted`);

      await tx.query(
        `insert into score_retractions (score_event_id, retracted_at, retracted_by, retraction_reason)
         values ($1, $2::timestamptz, $3, $4)`,
        [scoreEventId, at, principal, reason],
      );
      await tx.query(
        `update ranked_views set stale = true, stale_reason = $2
          where not stale
            and id in (select view_id from ranked_view_entries where $1 = any (score_event_ids))`,
        [scoreEventId, `score ${scoreEventId} retracted`],
      );
      const [row] = await tx.query<{ event: ScoreEvent }>(
        `select json_build_object(
            'id', id, 'item_id', item_id, 'policy_id', policy_id, 'policy_version', policy_version,
            'dimension_scores', dimension_scores, 'scorer', scorer,
            'scored_at', to_char(scored_at at time zone 'UTC', ${ISO}),
            'source_blind', source_blind,
            'retracted_at', to_char(retracted_at at time zone 'UTC', ${ISO}),
            'retracted_by', retracted_by,
            'retraction_reason', retraction_reason) as event
           from score_events_with_retraction where id = $1`,
        [scoreEventId],
      );
      const event = row?.event;
      if (!event) throw new Error(`retraction of ${scoreEventId} was not recorded`);
      const invalid = contracts().validate(event, schemaUri("score-event.schema.json"));
      if (invalid.length > 0) throw new Error(`retracted score does not match the contract: ${invalid.map((e) => e.message).join("; ")}`);
      return { status: 200, body: event };
    });
  } catch (err) {
    if (pgCode(err) === "23505") return error(409, "already_retracted", `score ${scoreEventId} is already retracted`);
    throw err;
  }
}
