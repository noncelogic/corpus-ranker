# API contract (frozen at v1)

- `schemas/v1/*.schema.json` — JSON Schema (draft 2020-12) for each SPEC A2 object; `schemas/v1/index.json` maps
  SPEC section → schema. `common.schema.json` holds the shared IDs, provenance (SPEC §4) and evidence pointers.
- `examples/v1/<object>/{valid,invalid}/*.json` — example payloads each schema must accept / reject.
- `openapi.json` — OpenAPI 3.1 REST binding of the SPEC A3 operations; `operationId` is the A3 operation name.
  Domain objects are `$ref`s into `schemas/v1/`, and response examples point at the example payloads.

`npm run test:contracts` keeps these in agreement: every A2 section has a schema, every A3 operation has an
operation, every `$ref` resolves, and every example validates. Schemas are checked by the small validator in
`src/contracts/json-schema.ts`, which rejects keywords it does not enforce.

Within v1, changes are additive only. A breaking change to an object or operation means a new
`schemas/v2/` and a new major `info.version`.

## Authentication

Every operation requires `Authorization: Bearer <key>`, where the key is one of the
per-principal keys the service booted with. A missing or unknown key is `401`
`unauthenticated`. `GET /healthz` and `GET /readyz` are not operations and stay open.
A valid key may call any operation. The principal the key names is recorded by
`ingest_paper`; it is not a field in the request.

## Ingesting papers

`POST /v1/corpora/{corpus_id}/papers` (`ingest_paper`) creates or updates paper Items.
The Item id is the one the JSONL importer derives from the corpus and the normalised
arXiv id, so a paper already imported is the same Item. Up to 100 papers per request,
applied in order. HTTP 200 means the batch was processed; read each `results[].outcome`
(`created`, `updated`, `unchanged`, `rejected`). A rejected paper is not written.

A paper with no `score` is stored unscored and does not appear in `get_top_n`. There is
no score queue. A `score` object (the `score` operation's fields, without `item_id`) is
appended when the cited policy version belongs to that corpus and allows the scorer.
An identical score is one Score event. A rejected score writes nothing for that paper.

```http
POST /v1/corpora/cr_corpus_papers/papers
Authorization: Bearer <key>
Content-Type: application/json

{
  "papers": [
    {
      "arxiv_id": "2611.01234",
      "title": "Context Management for Long-Horizon Agents",
      "authors": ["A. Author", "B. Author"],
      "abstract": "Proposes a hierarchical memory for agent context.",
      "venue": "arXiv",
      "published": "2026-11-03",
      "categories": ["cs.AI"],
      "url": "https://arxiv.org/abs/2611.01234",
      "source": { "source_kind": "api", "source": "agent:research-digest" },
      "score": {
        "policy_id": "cr_pol_paper",
        "policy_version": 1,
        "dimension_scores": [
          { "dimension": "Relevance", "value": 5, "reason": "Directly on agent context.", "evidence": [] },
          { "dimension": "Technical Merit", "value": 4, "reason": "Careful ablations.", "evidence": [] }
        ],
        "scorer": { "identity": "program:paper-judge", "model": "claude-opus-5-5" },
        "source_blind": false,
        "scored_at": "2026-12-13T12:00:00Z"
      }
    }
  ]
}
```
