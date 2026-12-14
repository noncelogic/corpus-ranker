# Skills flywheel corpora — ingestion & read contracts (CRANK-382)

The Corpus Ranker ranks the skills flywheel's material in two corpora. This is
the operator/Juno-facing contract: corpus and policy identifiers, the export
bundle schema Juno produces, the import command the ranker runs, and the ranked
read path Juno and harness workers consume. No secrets appear here.

## Corpora and policies

| corpus | id | policy | policy id | version |
|--------|----|--------|-----------|---------|
| skills | `cr_corpus_skills` | `skills-fit` | `cr_pol_skills` | 1 |
| gtm-explainers | `cr_corpus_gtm` | `gtm-relevance` | `cr_pol_gtm` | 1 |

Seeded by `db/migrations/0004_skills_and_gtm_corpora.sql` and defined in code by
`src/import/skills-policy.ts` (the schema test asserts they match). A change to a
weight or definition is a **new policy version** (replayed), never an edit —
same rule as funding-fit (SPEC A2.6).

- **skills-fit v1** (weighted_sum): Gap fit (w3), Artefact quality & traction
  (w2), Freshness & maintenance (w1), Provenance (w1), Safety-validity flag
  (w1, −4..0 penalty). Scorers: `program:skills-intake-v1` (the deterministic
  intake scorer), `joe`.
- **gtm-relevance v1** (weighted_sum): GTM relevance (w3), Explanatory technique
  (w2), Audience signal (w1, secondary), Freshness (w1). Scorers:
  `program:gtm-intake-v1`, `joe`. Ranked by relevance/technique, **not**
  popularity.

Every dimension score carries a `reason` quoting the evidence it rests on, so a
downstream catalog can show why an item ranked where it did.

## Export bundle schema (`skills-flywheel-export/v1`)

Juno's recurring agent-VM export writes a directory with exactly these files
(the ranker verifies it against `SHA256SUMS`, as for the papers export):

```
manifest.json            bundle metadata + counts
skill-candidates.jsonl   one JSON record per skill candidate / tracker repo / named-seen
explainers.jsonl         one JSON record per explainer observation
SHA256SUMS               "<sha256>  <file>" for the three files above
```

### `skill-candidates.jsonl` record

```jsonc
{
  "record_kind": "x_candidate" | "tracker_repo" | "named_seen",
  "identity_key": "<string>",     // dedup key: repo URL, else x_url, else "name:<n>"
  "title": "<string>",            // 1..500 chars
  "intake_source": "x_bookmarks" | "tracker_scan" | "reddit" | "joe_direct",
  "status": "candidate" | "seen",
  "domain": "agent-ops" | "design-ux" | "seo-aeo" | "gtm-marketing" | null,
  "skill_type": "skill" | "toolkit" | "prompt-system" | null,
  "url": "<artefact url>" | null,
  "x": { "likes": int, "reposts": int, "replies": int, "author": "<id>",
         "post_created_at": "<iso>", "x_url": "<url>" } | null,
  "github": { "found": bool, "stars": int, "forks": int, "license": "<spdx>"|null,
              "archived": bool, "disabled": bool, "is_fork": bool,
              "pushed_at": "<iso>", "created_at": "<iso>", "topics": [..],
              "description": "<string>"|null } | null,
  "curation": { "verdict": "promote"|"variant"|"park"|"false_positive"|null,
                "fills_gap": "security-audit"|"eval-design"|null,
                "endorsement": "joe_gtm"|"joe_direct"|"juno_strong"|"maxxmalist"|null,
                "non_skill": bool, "note": "<string>" } | null,
  "duplicate_of": "<owner/repo of the canonical copy>" | null,
  "observed_at": "<iso>"          // intake observation time; becomes scored_at
}
```

Rules the export must honour (the importer trusts these):
- **Never invent missing signals.** A missing GitHub repo is `"github": {"found": false}`
  (kept as evidence, scored dead), never fabricated stars or a guessed URL. An
  explainer whose URL was not retained has no `url` field.
- **Enrich GitHub repos from GitHub's primary API** (description, stars, forks,
  license, archived/disabled, pushed/updated/created, topics, default branch)
  and record `observed_at`.
- **Dedupe across sources by `identity_key`**: an X candidate whose artefact is
  a GitHub repo and the same repo seen by the tracker are one record (merge the
  curation with the enrichment). `tracker-seen` is **not** a vetted candidate —
  carry `status: "seen"` and no curation verdict unless one exists.
- **Reuse existing curation**: fold pass-1 verdicts, Joe/Juno endorsements and
  false-positive calls into `curation`.
- **Flag duplicates**: a mirror/copy of a canonical skill → `duplicate_of`.

### `explainers.jsonl` record

```jsonc
{
  "identity_key": "explainer:<slug>",
  "title": "<string>",
  "source": "r/coolguides",
  "technique": "<short description of the explainer technique>",
  "observations": [ { "date": "YYYY-MM-DD", "upvotes": "1.6K" | 123 } ],
  "excluded": bool,               // true = reference image, not an explainer model
  "observed_at": "<iso>"
}
```

The durable bundle builder is **`devops/skills-flywheel/build-bundle.py`**: it
reads the three intake files, enriches tracker repos from GitHub's primary API
(recording `observed_at`), reuses the accumulated curation, dedupes, flags
mirrors, and writes this shape plus `SHA256SUMS`. Never invents a missing signal.

```sh
python3 devops/skills-flywheel/build-bundle.py --intake <intake-dir> --out <bundle-dir> [--now <iso>]
```

## Ingestion contract (Juno schedules; ranker receives) — API-only

The recurring daily ingestion is **authenticated REST, as the `juno` principal**.
There is **one** daily route: the Corpus Ranker API. No staged PVC, no import
Job, no direct database or MinIO access, no `psql`. **No public endpoint** — the
API is ClusterIP only; reach it in-cluster or over a port-forward.

1. Build the checksummed bundle (above).
2. Ingest it with the durable client **`devops/skills-flywheel/ingest-client.ts`**,
   which verifies `SHA256SUMS` (fail closed), reads the key from the environment
   (never printed), and calls the two ingestion operations as the key's
   principal:

   ```sh
   RANKER_API_URL=http://127.0.0.1:18080 \
   RANKER_API_KEY=<juno key, from kv/corpus-ranker/api-keys> \
     node devops/skills-flywheel/ingest-client.ts <bundle-dir>
   # --dry-run verifies the bundle and reads status, making no ingest call.
   ```

   | operation | route | body | corpus |
   |---|---|---|---|
   | `ingest_skills` | `POST /v1/corpora/cr_corpus_skills/skills` | `{ "skills": [ SkillRecord, … ] }` | skills |
   | `ingest_explainers` | `POST /v1/corpora/cr_corpus_gtm/explainers` | `{ "explainers": [ ExplainerRecord, … ] }` | gtm-explainers |

   Each record becomes a content-addressed Original (hash of its canonical JSON),
   an Item deduplicated on `identity_key`, and one append-only Score under the
   corpus's policy from the deterministic intake scorer. `recorded_by` on every
   Original is the **API key's principal**, never a request field. The record
   type is bound to its route and corpus, so an explainer can never land in the
   skills corpus. Each response is machine-readable counts
   (`items_created`/`originals_created`/`scores_created`, `records`, `accepted`,
   `duplicates`) and a per-record `rejected` list — never record contents, never
   a key. A malformed record is reported there and skipped; the rest still land.

3. **Idempotent**: every id is content-derived and every write is
   on-conflict-do-nothing. Re-running the same bundle is a no-op (all `*_created`
   counts 0); a grown bundle adds only the new records. Cadence: match the
   6-hourly tracker scan (a daily or per-scan run is the expected shape;
   DEVOPS-2205/2206 own the catalog/GTM refresh schedule downstream).
4. **Verify without psql** — `get_corpus_status`:

   ```sh
   curl -s -H "Authorization: Bearer $KEY" $RANKER_API_URL/v1/corpora/cr_corpus_skills
   # → { corpus_id, name, status, item_count, active_item_count, original_count, score_event_count }
   ```

### Historical backfill / recovery only — the direct-DB importer

`src/import/skills-import.ts` and the `ranker-skills-import` Job
(`deploy/skills-import/job.yaml`, staged PVC `juno-skills-export`) write
Items/Originals/Scores **directly as the service role**. They share the same
preparation and write core (`writeGroups`) as the API, so they are equivalent,
but they are **not** the recurring path: use them only for historical backfill
or disaster recovery when the API is unavailable. The daily schedule uses the
API client above.

## Ranked read contract (Juno / harness workers consume)

The existing `POST /v1/top-n` on the in-cluster `ranker-api` Service, per corpus:

```jsonc
// derive + save a Ranked View under the policy's latest version, return top N
POST /v1/top-n
{ "corpus_id": "cr_corpus_skills", "policy_name": "skills-fit",
  "query": { "subject": "current skills" }, "n": 20 }

// read a saved view back by id (stable, reproducible — cites exact score events)
POST /v1/top-n
{ "view_id": "cr_view_<hex>" }
```

Response (`TopN`): `view_id`, `policy_id`, `policy_version`, `stale`, and
`entries[]` each with `item_id`, `rank`, `title`, `summary`, `composite`, and
`dimension_values` (per-dimension score). The full per-dimension `reason`
(evidence/explanation) and provenance are available from the cited
`score_events.dimension_scores` and the item's `canonical_fields`
(url, github, curation, intake_source, observed_at). For GTM use
`corpus_id: cr_corpus_gtm`, `policy_name: gtm-relevance`.

## Operational notes
- One database per system (TECH-STACK): these corpora live in the ranker's own
  Postgres; no second store.
- Discovered skills are untrusted executable instructions — this path classifies
  and ranks metadata only; it installs/executes nothing.
- The service is live on GKE (`noncelogic-migration`, namespace `corpus-ranker`,
  re-homed from the decommissioned Azure estate — CRANK-382). ClusterIP only, no
  public endpoint. The API ingestion contract above is proven on the repo's local
  replica (`docker compose` + `tests/api/ingest-skills.test.ts`) and on the
  deployed service.
