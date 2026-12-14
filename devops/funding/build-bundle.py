#!/usr/bin/env python3
# Build a checksummed funding-program export bundle from the funding tracker
# Sheet export, for the authenticated Corpus Ranker API (ingest_program via
# devops/funding/ingest-client.ts). API-only: this writes a local bundle, it
# never touches the database, MinIO or the ranker.
#
# Input: the tracker export JSON (the Google Sheet `values` array — row 0 is the
# header, the rest are data rows), as exported by Juno's Sheet connector.
# Output dir: programs.jsonl (one record per data row), manifest.json, and
# SHA256SUMS over them. Every data row with a program name is emitted — rows
# without a valid http(s) apply link (placeholders, "Duplicate — removed"
# markers, column-misaligned rows) are kept so the API reports them as rejected
# rather than silently dropping them.
#
# The tracker Sheet stays the system of record for Status and Next action;
# Corpus Ranker holds only the score and reasons. The record carries the tracked
# fields the server-side funding-fit v2 scorer and gate read.
#
# Usage: python3 build-bundle.py <tracker-export.json> <out-dir> [--observed-at ISO]
import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone

COLUMNS = {
    "program": "Program",
    "offers": "What it offers",
    "eligibility": "Eligibility",
    "needs_shipped": "Needs shipped product?",
    "deadline": "Deadline",
    "status": "Status",
    "next_action": "Next action",
    "apply_link": "Apply link",
    "last_updated": "Last updated",
    "notes": "Notes",
}


# observed_at is the SCORING-RUN instant (not the tracker's 'Last updated',
# which is preserved as its own field). Funding scores are computed at run time —
# deadline urgency depends on "now" — so each daily run appends a fresh score and
# the apply-today ranking re-sorts as deadlines approach, mirroring the skills
# flywheel. (The tracker row's own last_updated still rides along in the record.)


def build(export_path, out_dir, observed_default):
    with open(export_path, "r", encoding="utf-8") as fh:
        export = json.load(fh)
    values = export["values"]
    header = values[0]
    col = {name: header.index(label) for name, label in COLUMNS.items() if label in header}
    missing = [label for label in COLUMNS.values() if label not in header]
    if missing:
        raise SystemExit(f"export header is missing columns: {missing}")

    def cell(row, name):
        i = col[name]
        return (row[i] if i < len(row) else "").strip()

    os.makedirs(out_dir, exist_ok=True)
    records = []
    emitted = 0
    for row in values[1:]:
        program = cell(row, "program")
        # A wholly empty row (no program name) is not a tracker record; skip it.
        if program == "":
            continue
        rec = {
            "program": program,
            "apply_link": cell(row, "apply_link"),
            "offers": cell(row, "offers"),
            "eligibility": cell(row, "eligibility"),
            "needs_shipped": cell(row, "needs_shipped"),
            "deadline": cell(row, "deadline"),
            "status": cell(row, "status"),
            "next_action": cell(row, "next_action"),
            "last_updated": cell(row, "last_updated"),
            "notes": cell(row, "notes"),
            "observed_at": observed_default,
        }
        records.append(rec)
        emitted += 1

    programs_path = os.path.join(out_dir, "programs.jsonl")
    with open(programs_path, "w", encoding="utf-8") as fh:
        for rec in records:
            fh.write(json.dumps(rec, ensure_ascii=False, sort_keys=True) + "\n")

    manifest = {
        "bundle": "funding-programs",
        "source": "funding-tracker",
        "built_at": observed_default,
        "export_sha256": hashlib.sha256(open(export_path, "rb").read()).hexdigest(),
        "records": emitted,
        "files": ["programs.jsonl"],
    }
    manifest_path = os.path.join(out_dir, "manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, indent=1, ensure_ascii=False)
        fh.write("\n")

    sums_path = os.path.join(out_dir, "SHA256SUMS")
    with open(sums_path, "w", encoding="utf-8") as fh:
        for name in ["manifest.json", "programs.jsonl"]:
            digest = hashlib.sha256(open(os.path.join(out_dir, name), "rb").read()).hexdigest()
            fh.write(f"{digest}  {name}\n")

    print(json.dumps({"records": emitted, "out_dir": out_dir, "files": ["manifest.json", "programs.jsonl", "SHA256SUMS"]}))


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if len(args) < 2:
        print("usage: build-bundle.py <tracker-export.json> <out-dir> [--observed-at ISO]", file=sys.stderr)
        sys.exit(2)
    observed = "2026-12-14T00:00:00Z"
    if "--observed-at" in sys.argv:
        observed = sys.argv[sys.argv.index("--observed-at") + 1]
    else:
        observed = datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    build(args[0], args[1], observed)
