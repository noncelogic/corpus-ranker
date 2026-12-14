#!/usr/bin/env python3
"""Build the skills-flywheel export bundle (skills-flywheel-export/v1) from the
real current intake, for the recurring daily API ingestion (ingest-client.ts).

Reads the intake directory's three files, enriches tracker repos from GitHub's
primary API (recording the observation time), reuses the accumulated curation
(pass-1 verdicts, Joe/Juno endorsements, false-positive calls), dedupes X
candidates against tracker repos by GitHub URL, flags duplicate/mirror repos,
and emits:

    manifest.json            bundle metadata + counts
    skill-candidates.jsonl   one record per skill candidate / tracker repo / named-seen
    explainers.jsonl         one record per explainer
    SHA256SUMS               "<sha256>  <file>" for the three files above

It NEVER invents missing signals: a repo GitHub cannot return is kept as
{"found": false} (scored dead), not fabricated; an explainer with no URL has no
url field. The record shapes match devops/skills-flywheel/README.md and the API
SkillRecord / ExplainerRecord contract.

Usage:
    build-bundle.py --intake <dir> --out <dir> [--now <iso8601>] \
                    [--enriched <tracker-repos-enriched.jsonl>]

--enriched supplies a pre-computed GitHub enrichment (one JSON object per line,
each with url/owner/repo/observed_at/found and, when found, the repo facts),
skipping the live GitHub calls; omit it to enrich live via `gh api`.
"""
import argparse
import datetime
import hashlib
import json
import os
import re
import subprocess
import sys
from collections import defaultdict

# --- Accumulated curation knowledge (pass-1 verdicts + endorsements + author signals).
# verdict: promote|variant|park|false_positive ; fills_gap: security-audit|eval-design
# endorsement: joe_gtm|joe_direct|juno_strong|maxxmalist ; non_skill: bool
# Keyed by X-candidate sc id. New candidates with no entry stay unvetted (no verdict).
CURATION = {
    "sc-2112125353594401162": {"verdict": "promote", "fills_gap": "security-audit", "note": "Cloudflare security-audit skill; fills the named security-audit gap (pass-1 promote)."},
    "sc-2104676099083190435": {"verdict": "promote", "fills_gap": "eval-design", "note": "ClaudeDevs eval-design/hillclimbing; fills the named eval-design gap (pass-1 promote)."},
    "sc-2110180038637408357": {"verdict": "promote", "note": "illyism SEO+AEO system prompt; live SEO work (pass-1 promote)."},
    "sc-2109062714551324736": {"verdict": "promote", "note": "Anthropic AI-native SDLC playbook; comparison read vs harness doctrine (pass-1 promote)."},
    "sc-2112189626802643455": {"verdict": "variant", "note": "ericosiu humanizer; variant of on-hand humanizer (pass-1)."},
    "sc-2102265246325047711": {"verdict": "variant", "note": "ui-skills frontend-design; variant of on-hand design trio (pass-1)."},
    "sc-2108574564586332615": {"verdict": "variant", "note": "shadcn DESIGN.md skills; variant of on-hand design guidance (pass-1)."},
    "sc-2109011064364953864": {"verdict": "false_positive", "non_skill": True, "note": "maxkalashnikoff indie-frustration post; no skill (pass-1 false positive)."},
    "sc-2105790688390701299": {"verdict": "false_positive", "non_skill": True, "note": "ArtificialAnlys Qwen benchmark; not a skill (pass-1 false positive)."},
    "sc-2114674262179188755": {"verdict": "false_positive", "non_skill": True, "note": "treg Jev people-search; paid product launch, not a skill (pass-1 false positive)."},
    "sc-2112137248200380614": {"verdict": "false_positive", "non_skill": True, "note": "treg AEO toolkit; product launch kept out of promote (pass-1)."},
    "sc-2111753928031531232": {"verdict": "park", "note": "Google Harness² claim; release post, no artefact linked (pass-1 park)."},
    "sc-2110736682207355062": {"verdict": "park", "note": "Teknium Hermes REA MCP; Hermes-ecosystem, no REA work (pass-1 park)."},
    "sc-2112260434116108528": {"verdict": "park", "non_skill": True, "note": "OpenClaw release notes; not an adoptable skill (pass-1 park)."},
    "sc-2107830725823418378": {"verdict": "park", "note": "Expo iOS skills; no iOS surface in the portfolio (pass-1 park)."},
    "sc-2110762633494184248": {"verdict": "park", "note": "past.dev multiplayer memory; a product, memory is a decided design space (pass-1 park)."},
    "sc-2107834858601107828": {"verdict": "park", "note": "vibeopen.dev directory; a discovery source, not a candidate (pass-1 park)."},
    "sc-2108188594913325275": {"verdict": "park", "note": "PawelHuryn skill-collections list; discovery source (pass-1 park)."},
    "sc-2111998947904631007": {"verdict": "park", "note": "Hermes SEO plugin; fallback behind illyism SEO (pass-1 park)."},
    "sc-2109351160843035106": {"verdict": "park", "note": "Teknium Anatomy wireframe; Hermes-only, covered by design-language work (pass-1 park)."},
    "sc-2112664370253885456": {"verdict": "park", "note": "aakashgupta £100K breakdown; the SEO skill inside is unnamed/unlinked (pass-1 park)."},
    "sc-2109705695327133745": {"verdict": "park", "note": "ericosiu Grok marketing routines; prompts for a different stack (pass-1 park)."},
    "sc-2108948426666688615": {"endorsement": "maxxmalist", "note": "@maxxmalist explainer-videos; author endorsed as a watch prior (2026-11-10)."},
    "sc-2118094256438936062": {"verdict": "park", "non_skill": True, "note": "Hermes plugin hackathon announcement; an event, not an adoptable skill."},
    "sc-2104304009347756187": {"note": "mattshumer build-a-computer prompt; a novelty demo prompt, unvetted."},
    "sc-2107515767986217026": {"note": "0xMovez motion-design prompt; design-ux prompt-system, unvetted."},
}

# Repo-level curation (tracker repos sent/assessed directly).
REPO_CURATION = {
    "https://github.com/alexiseverage/aesthetic-frontend-skills": {"endorsement": "joe_direct", "note": "Joe sent 2026-12-03; named-aesthetic literacy layer, design-UX comparison (Juno: genuine candidate).", "domain": "design-ux"},
    "https://github.com/sergebulaev/linkedin-skills": {"endorsement": "joe_gtm", "note": "Joe 2026-11-20 'great for GTM'; 12 LinkedIn content skills.", "domain": "gtm-marketing"},
    "https://github.com/DeadInternetStudios/100x-engineer-skill": {"endorsement": "juno_strong", "fills_gap": "eval-design", "note": "Juno 2026-12-08 'strongest tracker find'; model-checked blocks + finish gate, eval/verification discipline.", "domain": "agent-ops"},
    "https://github.com/mattpocock/skills": {"domain": "agent-ops", "note": "Matt Pocock engineering skills (on-hand reference per DESIGN.md)."},
    "https://github.com/anthropics/skills": {"domain": "agent-ops", "note": "Anthropic official skills."},
}

GENERIC_REPO_NAMES = {"skills", "agent-skills", "agent_skills", "agentskills"}


def clean(t):
    return re.sub(r"\s+", " ", (t or "")).strip()


def gh_url(u):
    """The canonical https://github.com/owner/repo for a candidate link that is a GitHub repo, else None."""
    if not u:
        return None
    m = re.match(r"https?://github\.com/([^/]+)/([^/?#]+)", u)
    return f"https://github.com/{m.group(1)}/{m.group(2)}" if m else None


def enrich_repos(urls, now_iso):
    """Enrich each GitHub repo URL from the primary API; dead/missing repos kept as {found: False}."""
    out = []
    found = dead = 0
    for i, url in enumerate(urls, 1):
        slug = url.removeprefix("https://github.com/")
        owner, _, repo = slug.partition("/")
        try:
            r = subprocess.run(["gh", "api", f"repos/{owner}/{repo}"], capture_output=True, text=True, timeout=25)
        except subprocess.TimeoutExpired:
            r = None
        if r is not None and r.returncode == 0 and r.stdout.strip():
            d = json.loads(r.stdout)
            lic = (d.get("license") or {}).get("spdx_id")
            out.append({
                "url": url, "owner": owner, "repo": repo, "observed_at": now_iso, "found": True,
                "description": d.get("description"), "stars": d.get("stargazers_count"), "forks": d.get("forks_count"),
                "open_issues": d.get("open_issues_count"), "license": lic, "archived": d.get("archived"),
                "disabled": d.get("disabled"), "pushed_at": d.get("pushed_at"), "updated_at": d.get("updated_at"),
                "created_at": d.get("created_at"), "default_branch": d.get("default_branch"),
                "topics": d.get("topics") or [], "is_fork": d.get("fork"), "homepage": d.get("homepage"),
            })
            found += 1
        else:
            out.append({"url": url, "owner": owner, "repo": repo, "observed_at": now_iso, "found": False,
                        "note": "GitHub API returned no record (missing/dead/private)"})
            dead += 1
        if i % 20 == 0:
            print(f"  enriched {i}/{len(urls)}", file=sys.stderr)
    print(f"ENRICH_DONE total={len(urls)} found={found} dead={dead}", file=sys.stderr)
    return out


def build(intake, out, now_iso, enriched_path):
    os.makedirs(out, exist_ok=True)
    records = {}  # identity_key -> record

    # --- X candidates ---
    xk = json.load(open(os.path.join(intake, "xkg-skill-candidates.json")))
    x_count = 0
    for c in xk["candidates"]:
        x_count += 1
        gu = gh_url(c.get("link"))
        key = gu or c["x_url"]
        cur = dict(CURATION.get(c["id"], {}))
        records[key] = {
            "record_kind": "x_candidate", "identity_key": key, "title": clean(c["name"]) or c["id"],
            "intake_source": "x_bookmarks", "status": "candidate", "domain": c.get("domain"),
            "skill_type": c.get("type"), "url": c.get("link"),
            "x": {"likes": c.get("likes"), "reposts": c.get("reposts"), "replies": c.get("replies"),
                  "author": c.get("author_id"), "post_created_at": c.get("post_created_at"), "x_url": c.get("x_url")},
            "github": None, "curation": cur or None, "duplicate_of": None, "observed_at": now_iso, "sc_id": c["id"],
        }

    # --- Tracker repos (GitHub-enriched) ---
    seen = json.load(open(os.path.join(intake, "tracker-seen.json")))
    repo_urls = seen.get("repos", [])
    if enriched_path:
        enr = [json.loads(l) for l in open(enriched_path) if l.strip()]
    else:
        enr = enrich_repos(repo_urls, now_iso)

    byname = defaultdict(list)
    for r in enr:
        if r["found"]:
            byname[r["repo"].lower()].append(r)
    dup_of = {}
    for name, group in byname.items():
        if name in GENERIC_REPO_NAMES or len(group) < 2:
            continue
        canon = max(group, key=lambda r: r.get("stars") or 0)
        for r in group:
            if r["url"] != canon["url"]:
                dup_of[r["url"]] = f'{canon["owner"]}/{canon["repo"]}'

    repo_found = repo_dead = 0
    for r in enr:
        url = r["url"]
        if r["found"]:
            repo_found += 1
            gh = {"found": True, "stars": r.get("stars"), "forks": r.get("forks"), "license": r.get("license"),
                  "archived": r.get("archived"), "disabled": r.get("disabled"), "is_fork": r.get("is_fork"),
                  "pushed_at": r.get("pushed_at"), "created_at": r.get("created_at"), "topics": r.get("topics") or [],
                  "description": r.get("description")}
        else:
            repo_dead += 1
            gh = {"found": False}
        rc = REPO_CURATION.get(url)
        existing = records.get(url)
        if existing:
            # An X candidate that is this GitHub repo: keep its curation/domain/x, add the enrichment.
            existing["record_kind"] = "tracker_repo"
            existing["github"] = gh
            existing["observed_at"] = r["observed_at"]
            existing["duplicate_of"] = dup_of.get(url)
            if rc:
                merged = dict(existing.get("curation") or {})
                for k, v in rc.items():
                    if k == "domain":
                        existing["domain"] = existing.get("domain") or v
                    else:
                        merged.setdefault(k, v)
                existing["curation"] = merged or None
            continue
        cur = None
        dom = None
        if rc:
            cur = {k: v for k, v in rc.items() if k != "domain"} or None
            dom = rc.get("domain")
        records[url] = {
            "record_kind": "tracker_repo", "identity_key": url, "title": f'{r["owner"]}/{r["repo"]}',
            "intake_source": "tracker_scan", "status": "seen", "domain": dom, "skill_type": None, "url": url,
            "x": None, "github": gh, "curation": cur, "duplicate_of": dup_of.get(url), "observed_at": r["observed_at"],
        }

    # --- Named-seen (repo names from the visual r/claudeskills list, no URL) ---
    named = seen.get("repo_names_seen", [])
    for name in named:
        key = f"name:{name}"
        if key in records:
            continue
        records[key] = {
            "record_kind": "named_seen", "identity_key": key, "title": name, "intake_source": "reddit",
            "status": "seen", "domain": "design-ux", "skill_type": None, "url": None, "x": None, "github": None,
            "curation": None, "duplicate_of": None, "observed_at": now_iso,
        }

    skill_lines = [json.dumps(r, ensure_ascii=False, sort_keys=True) for r in records.values()]
    with open(os.path.join(out, "skill-candidates.jsonl"), "w") as f:
        f.write("\n".join(skill_lines) + "\n")

    # --- Explainers ---
    exp = json.load(open(os.path.join(intake, "explainer-finds.json")))
    exp_lines = []
    for e in exp["explainers"]:
        rec = {
            "identity_key": "explainer:" + clean(e["title"]).lower().replace(" ", "-")[:80],
            "title": clean(e["title"]), "source": e.get("source"), "technique": e.get("technique"),
            "observations": e.get("observations", []), "excluded": bool(e.get("excluded")),
            "observed_at": max([o["date"] for o in e.get("observations", [])] or [now_iso[:10]]) + "T00:00:00Z",
        }
        exp_lines.append(json.dumps(rec, ensure_ascii=False, sort_keys=True))
    with open(os.path.join(out, "explainers.jsonl"), "w") as f:
        f.write("\n".join(exp_lines) + "\n")

    manifest = {
        "bundle_schema": "skills-flywheel-export/v1", "created": now_iso, "producer": "agent:skills-flywheel-export",
        "corpora": {"skills": "cr_corpus_skills", "gtm_explainers": "cr_corpus_gtm"},
        "counts": {
            "skill_records": len(skill_lines), "x_candidates": x_count, "tracker_repos_total": len(enr),
            "tracker_repos_found": repo_found, "tracker_repos_dead": repo_dead, "named_seen": len(named),
            "deduped_x_into_repos": x_count + len(enr) + len(named) - len(skill_lines),
            "explainers": len(exp_lines), "duplicate_mirrors_flagged": len(dup_of),
        },
    }
    with open(os.path.join(out, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=2, sort_keys=True)
        f.write("\n")

    sums = []
    for fn in ["manifest.json", "skill-candidates.jsonl", "explainers.jsonl"]:
        h = hashlib.sha256(open(os.path.join(out, fn), "rb").read()).hexdigest()
        sums.append(f"{h}  {fn}")
    with open(os.path.join(out, "SHA256SUMS"), "w") as f:
        f.write("\n".join(sums) + "\n")

    print(json.dumps(manifest["counts"]))
    return manifest


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--intake", required=True, help="dir with xkg-skill-candidates.json, tracker-seen.json, explainer-finds.json")
    ap.add_argument("--out", required=True, help="output bundle dir")
    ap.add_argument("--now", default=None, help="observation/build timestamp (ISO8601 Z); default: current UTC")
    ap.add_argument("--enriched", default=None, help="pre-computed tracker-repos-enriched.jsonl (skip live GitHub calls)")
    a = ap.parse_args()
    now_iso = a.now or datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    build(a.intake, a.out, now_iso, a.enriched)
