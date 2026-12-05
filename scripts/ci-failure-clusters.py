"""Report repeated test assertions from failed PR CI, without rerunning or exempting tests."""

import html
import io
import json
import os
import re
import subprocess
import sys
import zipfile
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from functools import cache

REPO = "openclaw/openclaw"
PROOF = "docker-seed-upgrade-survivor-proof"
MEMBER = "upgrade-survivor/release-update-survivor/downgrade/schema-downgrade.json"
TEST = re.compile(
    r"(?:\[[^\]]+\] )?((?:src|test|extensions|packages|ui)/[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?) > (.+)"
)


def get(route):
    return subprocess.check_output(
        ["gh", "api", "--method", "GET", f"repos/{REPO}/{route}"], timeout=30
    )


def api(route):
    return json.loads(get(route))


def assertions(run, job):
    if job["name"] == "docker-seed-e2e" and run["run_attempt"] == 1:
        artifacts = api(f"actions/runs/{run['id']}/artifacts?name={PROOF}")["artifacts"]
        if (
            len(artifacts) != 1
            or artifacts[0]["expired"]
            or artifacts[0]["size_in_bytes"] > 4_000_000
        ):
            return
        with zipfile.ZipFile(
            io.BytesIO(get(f"actions/artifacts/{artifacts[0]['id']}/zip"))
        ) as archive:
            if MEMBER not in archive.namelist() or archive.getinfo(MEMBER).file_size > 1_000_000:
                return
            report = json.loads(archive.read(MEMBER))
        gate = report.get("gate", {})
        if gate.get("enforced") is True and gate.get("result") == "failed":
            for failure in gate["failures"]:
                identity = (
                    report.get("scope"),
                    failure.get("relativePath"),
                    failure.get("message"),
                )
                if all(isinstance(s, str) and s for s in identity):
                    yield identity
    elif job["name"].startswith(("checks-node-", "checks-ui")):
        for annotation in api(f"check-runs/{job['id']}/annotations?per_page=100"):
            match = TEST.fullmatch(annotation.get("title") or "")
            if annotation["annotation_level"] != "failure" or not match:
                continue
            message = annotation["message"].partition("\n")[0].strip()
            if not re.match(r"\w*Error: .", message) or re.match(
                r"TimeoutError:|Error: (?:(?:Test |Hook )?timed out\b|(?:connect|listen|read) (?:ECONNRESET|EADDRINUSE)\b)",
                message,
                re.I,
            ):
                continue
            file, name = match.groups()
            if job["name"].startswith("checks-ui") and file.startswith("src/"):
                file = "ui/" + file
            yield (file, name, message)


def pr_number(run):
    prs = run["pull_requests"] or api(f"commits/{run['head_sha']}/pulls")
    matches = [
        p["number"]
        for p in prs
        if p["base"]["ref"] == "main"
        and p["head"]["ref"] == run["head_branch"]
        and (p["head"].get("repo") or {}).get("id") == (run.get("head_repository") or {}).get("id")
    ]
    return matches[0] if len(matches) == 1 else None


@cache
def compare(left, right):
    result = api(f"compare/{left}...{right}?per_page=1")
    return result["status"], result["merge_base_commit"]["sha"]


def scan(start, end):
    listing = api(
        f"actions/workflows/ci.yml/runs?event=pull_request&status=failure&created={start}..{end}&per_page=100"
    )
    groups = defaultdict(list)
    counts = Counter()
    runs = listing["workflow_runs"]
    counts["older runs not scanned"] = listing["total_count"] - len(runs)
    for run in reversed(runs):
        if run["updated_at"] > end:
            counts["settled after cutoff"] += 1
            continue
        pr = pr_number(run)
        if not pr:
            counts["ambiguous or missing main PR"] += 1
            continue
        counts["PR runs scanned"] += 1
        for page in range(1, 5):
            jobs = api(
                f"actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=100&page={page}"
            )
            for job in jobs["jobs"]:
                if job["conclusion"] != "failure":
                    continue
                try:
                    keys = set(assertions(run, job))
                except (ValueError, KeyError, TypeError, AttributeError, zipfile.BadZipFile):
                    counts["malformed job reports"] += 1
                    continue
                counts[
                    "failed jobs with a signature" if keys else "failed jobs without a signature"
                ] += 1
                for key in keys:
                    groups[key].append((pr, run["head_sha"], run["id"], job["id"]))
            if page * 100 >= jobs["total_count"]:
                break
        else:
            counts["incomplete job inventories"] += 1
    print(f"## Cross-PR CI failures ({start} to {end})\n")
    alerts = 0
    main = None
    for key, hits in sorted(groups.items()):
        independent = {}
        for i, (pr, sha, run, job) in enumerate(hits):
            for other, head, rid, jid in hits[:i]:
                if pr in independent and other in independent:
                    continue
                if pr == other or sha == head:
                    continue
                status, base = compare(*sorted((sha, head)))
                if status != "diverged":
                    continue
                if main is None:
                    main = api(f"commits?sha=main&until={end}&per_page=1")[0]["sha"]
                if compare(base, main)[0] in ("ahead", "identical"):
                    independent.setdefault(pr, (run, job))
                    independent.setdefault(other, (rid, jid))
        if independent:
            alerts += 1
            links = [
                f"[PR {p}, job {j}](https://github.com/{REPO}/actions/runs/{r}/job/{j})"
                for p, (r, j) in sorted(independent.items())
            ]
            print(
                f"- **Possible main break**: {', '.join(links)}\n  <pre>{html.escape(' > '.join(key)[:1000])}</pre>"
            )
    if not alerts:
        print("No matching assertions on independent PR heads.")
    print("\n" + "; ".join(f"{n} {label}" for label, n in sorted(counts.items())) + ".")
    return alerts


if __name__ == "__main__":
    end = datetime.now(timezone.utc).replace(microsecond=0)
    start = end - timedelta(hours=4)
    bounds = sys.argv[1:] or [t.strftime("%Y-%m-%dT%H:%M:%SZ") for t in (start, end)]
    if len(bounds) != 2 or not all(
        re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", b) for b in bounds
    ):
        sys.exit("usage: ci-failure-clusters.py [START_UTC END_UTC]")
    if scan(*bounds) and os.environ.get("GITHUB_STEP_SUMMARY"):
        print(
            "::warning::Possible main break. See the cross-PR job summary for the matching assertions.",
            file=sys.stderr,
        )
