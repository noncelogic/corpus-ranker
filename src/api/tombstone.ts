// SPEC A3 `tombstone` (A2.9) over the frozen REST contract. Forgetting appends
// a tombstone row. An Original keeps its content hash and provenance, its
// bytes are destroyed, and every Item that rests on it is marked tombstoned.
// An Item target is marked tombstoned; an Original it is the last live user of
// is forgotten the same way. Dependent Ranked Views are marked stale. Nothing
// is deleted from the database. The actor is the API key's principal.
import { randomUUID } from "node:crypto";
import { loadContracts, openapiUri, schemaUri, type SchemaRegistry } from "../contracts/index.ts";
import type { Db, Queryable } from "../db/client.ts";
import type { Provenance } from "../import/jsonl-importer.ts";
import type { ObjectStore } from "../storage/object-store.ts";
import type { ApiResponse } from "./capture.ts";

export interface TombstoneDeps {
  db: Queryable & Pick<Db, "transaction">;
  now: () => Date;
  store: ObjectStore;
  newId?: () => string;
}

interface TombstoneRecord {
  id: string;
  target_id: string;
  reason: string;
  actor: string;
  tombstoned_at: string;
  preserved: { original_id: string; content_hash: string; source: Provenance }[];
  tombstoned_item_ids: string[];
  stale_view_ids: string[];
}

type OriginalRow = {
  id: string;
  content_hash: string;
  source: Provenance;
  tombstoned_at: string | null;
};

let registry: SchemaRegistry | undefined;
const contracts = () => (registry ??= loadContracts().registry);

const REQUEST = () => `${openapiUri()}#/components/schemas/TombstoneRequest`;
const AGENT = /^[a-z][a-z0-9._-]*(:[a-z0-9][a-z0-9._-]*)?$/;
const error = (status: number, code: string, message: string): ApiResponse => ({ status, body: { error: code, message } });

const newTombstoneId = () => `cr_tomb_${randomUUID().replaceAll("-", "")}`;

/** Handle POST /v1/tombstones. `principal` is the API key's owner. */
export async function tombstone(rawBody: string, principal: string, deps: TombstoneDeps): Promise<ApiResponse> {
  if (!AGENT.test(principal) || principal.length > 200) {
    return error(500, "invalid_principal", `authenticated principal ${principal} is not an agent identity`);
  }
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
  if (reason === "") return error(400, "invalid_request", "a tombstone requires a reason");
  const targetId = (body as { target_id: string }).target_id;
  const at = deps.now().toISOString();
  const id = (deps.newId ?? newTombstoneId)();

  const record = await deps.db.transaction(async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtext($1))", [targetId]);
    const [existing] = await tx.query<{ id: string }>("select id from tombstones where target_id = $1", [targetId]);
    if (existing) return error(409, "already_tombstoned", `${targetId} is already tombstoned`);

    let itemIds: string[] = [];
    let forgotten: OriginalRow[] = [];

    if (targetId.startsWith("cr_orig_")) {
      const [original] = await tx.query<OriginalRow>(
        "select id, content_hash, source, tombstoned_at from originals where id = $1 for update",
        [targetId],
      );
      if (!original) return error(404, "target_not_found", `no original or item ${targetId}`);
      if (original.tombstoned_at !== null) return error(409, "already_tombstoned", `${targetId} is already tombstoned`);
      const dependents = await tx.query<{ id: string }>(
        "select i.id from items i join item_originals io on io.item_id = i.id where io.original_id = $1 for update of i",
        [targetId],
      );
      itemIds = dependents.map((row) => row.id);
      await tx.query(
        "update originals set tombstoned_at = $2::timestamptz, tombstone_reason = $3 where id = $1",
        [targetId, at, reason],
      );
      if (itemIds.length > 0) {
        await tx.query(
          `update items set status = 'tombstoned', updated_at = $2::timestamptz
            where id in (select jsonb_array_elements_text($1::jsonb))`,
          [JSON.stringify(itemIds), at],
        );
      }
      forgotten = [original];
    } else {
      const [item] = await tx.query<{ id: string; status: string }>(
        "select id, status from items where id = $1 for update",
        [targetId],
      );
      if (!item) return error(404, "target_not_found", `no original or item ${targetId}`);
      if (item.status === "tombstoned") return error(409, "already_tombstoned", `${targetId} is already tombstoned`);
      await tx.query(
        "update items set status = 'tombstoned', updated_at = $2::timestamptz where id = $1",
        [targetId, at],
      );
      itemIds = [targetId];
      // Originals this item was the last live user of are forgotten with it.
      forgotten = await tx.query<OriginalRow>(
        `select o.id, o.content_hash, o.source, o.tombstoned_at
           from originals o
           join item_originals io on io.original_id = o.id
          where io.item_id = $1
            and o.tombstoned_at is null
            and not exists (
              select 1 from item_originals io2
              join items i2 on i2.id = io2.item_id
              where io2.original_id = o.id and i2.status <> 'tombstoned'
            )
          for update of o`,
        [targetId],
      );
      if (forgotten.length > 0) {
        await tx.query(
          `update originals set tombstoned_at = $2::timestamptz, tombstone_reason = $3
            where id in (select jsonb_array_elements_text($1::jsonb))`,
          [JSON.stringify(forgotten.map((o) => o.id)), at, reason],
        );
      }
    }

    const stale = await tx.query<{ id: string }>(
      `update ranked_views set stale = true, stale_reason = $2
        where not stale
          and id in (
            select view_id from ranked_view_entries
             where item_id in (select jsonb_array_elements_text($1::jsonb))
          )
        returning id`,
      [JSON.stringify(itemIds), `item tombstoned by ${id}`],
    );

    const destroy: string[] = [];
    for (const original of forgotten) {
      const [shared] = await tx.query<{ live: number }>(
        `select count(*)::int as live from originals
          where content_hash = $1 and tombstoned_at is null`,
        [original.content_hash],
      );
      if (Number(shared?.live ?? 0) === 0) destroy.push(original.content_hash);
    }

    const out: TombstoneRecord = {
      id,
      target_id: targetId,
      reason,
      actor: principal,
      tombstoned_at: at,
      preserved: forgotten.map((original) => ({
        original_id: original.id,
        content_hash: original.content_hash,
        source: original.source,
      })),
      tombstoned_item_ids: [...itemIds].sort(),
      stale_view_ids: stale.map((row) => row.id).sort(),
    };
    const invalid = contracts().validate(out, schemaUri("tombstone.schema.json"));
    if (invalid.length > 0) {
      throw new Error(`tombstone does not match the contract: ${invalid.map((e) => e.message).join("; ")}`);
    }
    await tx.query(
      `insert into tombstones (id, target_id, reason, actor, tombstoned_at, preserved, tombstoned_item_ids, stale_view_ids)
       values ($1, $2, $3, $4, $5::timestamptz, $6::jsonb,
               array(select jsonb_array_elements_text($7::jsonb)),
               array(select jsonb_array_elements_text($8::jsonb)))`,
      [
        out.id,
        out.target_id,
        out.reason,
        out.actor,
        out.tombstoned_at,
        JSON.stringify(out.preserved),
        JSON.stringify(out.tombstoned_item_ids),
        JSON.stringify(out.stale_view_ids),
      ],
    );
    for (const hash of destroy) await deps.store.delete(hash);
    return { status: 201 as const, body: out };
  });
  return record;
}
