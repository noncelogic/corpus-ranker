// SPEC A3 `explain_score` over the frozen REST contract (contracts/openapi.json,
// operationId explain_score): every contributing Score event for an Item under a
// Policy, each with its per-dimension reason and evidence, plus the live/merged/
// superseded/tombstoned/retracted state of everything cited, read from the ranker
// database and returned as plain data. The Explanation also carries the Item's own
// canonical_fields and identity_keys (provenance), so a downstream consumer — the
// skills-flywheel promotion catalog (DEVOPS-2205) and its test stage (DEVOPS-2207) —
// reads a promoted item's rank evidence and provenance over this one read contract,
// never from the database directly.
import type { Queryable } from "../db/client.ts";
import type { ScoreEvent } from "../kernel/index.ts";
import type { ApiResponse } from "./capture.ts";

export interface ItemExplainDeps {
  /** The ranker database, as the app role. */
  db: Queryable;
}

const ITEM_ID = /^cr_item_[A-Za-z0-9]+$/;
const POLICY_ID = /^cr_pol_[A-Za-z0-9]+$/;
const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;
const error = (status: number, code: string, message: string): ApiResponse => ({ status, body: { error: code, message } });

type EvidenceState = "live" | "merged" | "superseded" | "tombstoned" | "retracted";

/** The contract's Explanation response, extended with the Item's own provenance fields. */
export interface Explanation {
  item_id: string;
  item_status: string;
  policy_id: string;
  score_events: ScoreEvent[];
  evidence_state: { id: string; state: EvidenceState }[];
  /** The Item's stored provenance (SPEC A2.3): title, summary, canonical_fields, identity_keys. */
  item: {
    title: string;
    summary: string | null;
    canonical_fields: Record<string, unknown>;
    identity_keys: Record<string, unknown>;
  };
}

/**
 * Handle GET /v1/items/{item_id}/explain?policy_id=... with already-decoded
 * parameters. All reads are plain SELECTs: what the database holds is the answer.
 */
export async function explainItem(itemId: string, policyId: string | null, deps: ItemExplainDeps): Promise<ApiResponse> {
  if (!ITEM_ID.test(itemId)) return error(400, "invalid_request", "item_id is not an item id (cr_item_...)");
  if (policyId === null || policyId === "") return error(400, "invalid_request", "policy_id query parameter is required");
  if (!POLICY_ID.test(policyId)) return error(400, "invalid_request", "policy_id is not a policy id (cr_pol_...)");

  const [item] = await deps.db.query<{
    status: string;
    title: string;
    summary: string | null;
    canonical_fields: Record<string, unknown>;
    identity_keys: Record<string, unknown>;
  }>(`select status, title, summary, canonical_fields, identity_keys from items where id = $1`, [itemId]);
  if (!item) return error(404, "item_not_found", `item ${itemId} does not exist`);

  // Every Score event for this item under this policy, in the contract's shape
  // (retracted_* inline, from the score_events_with_retraction view), oldest first.
  const eventRows = await deps.db.query<{ event: ScoreEvent }>(
    `select json_build_object(
        'id', id, 'item_id', item_id, 'policy_id', policy_id, 'policy_version', policy_version,
        'dimension_scores', dimension_scores, 'scorer', scorer,
        'scored_at', to_char(scored_at at time zone 'UTC', ${ISO}),
        'source_blind', source_blind,
        'retracted_at', case when retracted_at is null then null
                             else to_char(retracted_at at time zone 'UTC', ${ISO}) end,
        'retracted_by', retracted_by,
        'retraction_reason', retraction_reason) as event
       from score_events_with_retraction
      where item_id = $1 and policy_id = $2
      order by scored_at asc, id asc`,
    [itemId, policyId],
  );
  const score_events = eventRows.map((r) => r.event);

  // The live state of everything cited: each distinct evidence id across all the
  // score events, resolved against originals / items / score_retractions.
  const evidenceIds = [...new Set(score_events.flatMap((e) => e.dimension_scores.flatMap((d) => d.evidence.map((ev) => ev.id))))];
  let evidence_state: { id: string; state: EvidenceState }[] = [];
  if (evidenceIds.length > 0) {
    evidence_state = await deps.db.query<{ id: string; state: EvidenceState }>(
      `select e.id,
          case
            when o.id is not null then case when o.tombstoned_at is not null then 'tombstoned' else 'live' end
            when i.id is not null then case i.status when 'active' then 'live' else i.status end
            when sr.score_event_id is not null then 'retracted'
            else 'live'
          end as state
         from (select jsonb_array_elements_text($1::jsonb) as id) e
         left join originals o on o.id = e.id
         left join items i on i.id = e.id
         left join score_retractions sr on sr.score_event_id = e.id
        order by e.id asc`,
      [JSON.stringify(evidenceIds)],
    );
  }

  const body: Explanation = {
    item_id: itemId,
    item_status: item.status,
    policy_id: policyId,
    score_events,
    evidence_state,
    item: {
      title: item.title,
      summary: item.summary,
      canonical_fields: item.canonical_fields,
      identity_keys: item.identity_keys,
    },
  };
  return { status: 200, body };
}
