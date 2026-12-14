# Funding → Corpus Ranker (API-only)

The recurring funding-tracker path into Corpus Ranker is API-only, mirroring the
skills-flywheel path (`devops/skills-flywheel/`). There is no staged PVC, no
import Job, and no direct database / MinIO access on the recurring path. The
direct-DB tracker importer (`src/import/funding-import.ts` +
`src/import/tracker-importer.ts`) stays as historical backfill / recovery only.

## Pieces

- **`build-bundle.py`** — turns the funding tracker Sheet export (the
  `values` JSON) into a checksummed bundle: `programs.jsonl` (one record per
  tracker data row), `manifest.json`, `SHA256SUMS`. Every row with a program
  name is emitted; rows without a valid http(s) apply link are kept so the API
  reports them as rejected rather than dropping them silently. Writes a local
  bundle only — it never touches the ranker.

- **`ingest-client.ts`** — the durable client. Two modes:
  - **ingest** (`<bundle-dir>` [`--dry-run`]): verifies `SHA256SUMS` (fail
    closed), reads the API key from `RANKER_API_KEY` (never printed), and POSTs
    the programs to `POST /v1/corpora/cr_corpus_funding/programs` as the key's
    principal, reading `get_corpus_status` before and after.
  - **apply-ready read** (`--apply-ready N --export <tracker-export.json>` [`--order urgency`]):
    reads `get_top_n` for `funding-fit` (v2) and joins it to the tracker export
    — the system of record for Status — by the deterministic program item id,
    dropping (a) programs whose `Eligibility gate` dimension is `0` (gated) and
    (b) programs whose tracker Status is closed/submitted/skipped/etc. Returns
    the top N apply-ready programs, machine-readable. Default order is composite
    (overall value/fit — for packet order); `--order urgency` orders by
    `Deadline urgency` first (nearest deadline wins, composite breaks ties) —
    the daily **apply-today** pick, so a program closing imminently is not buried
    under high-value rolling-intake funds.

## Model

- Ingestion, scoring and the hard eligibility gate are all server-side
  (`src/api/ingest-programs.ts`, `src/funding/funding-score.ts`,
  `src/funding/funding-gate.ts`), under policy **funding-fit v2**
  (`program:funding-fit-v2`). The item identity matches the existing
  tracker-importer scheme (`shortId("cr_item_", corpus, "program", url)`,
  `identity_keys {url}`), so ingesting the export scores the already-imported
  programs instead of creating parallel items. Idempotent: a retry of the same
  export writes nothing.
- The tracker Sheet stays the system of record for a program's **Status** and
  **Next action**. Corpus Ranker holds only the **score and its reasons**. There
  is no second status store: the apply-ready read joins back to the Sheet.

## Running

```sh
# Build (Juno's VM, where the Sheet connector lives):
python3 devops/funding/build-bundle.py funding-tracker-export.json ./funding-bundle

# Reach ranker-api (ClusterIP) via a port-forward:
kubectl -n corpus-ranker port-forward svc/ranker-api 18080:8080 &
export RANKER_API_URL=http://127.0.0.1:18080
export RANKER_API_KEY=$(kubectl -n corpus-ranker get secret ranker-api-keys -o jsonpath='{.data.juno}' | base64 -d)

# Ingest (as juno):
node devops/funding/ingest-client.ts ./funding-bundle

# Apply-ready read (as a read principal, e.g. harness):
node devops/funding/ingest-client.ts --apply-ready 3 --export funding-tracker-export.json
```
