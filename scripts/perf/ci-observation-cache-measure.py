"""Compare isolated and scheduler-owned observation caches through the test runner."""

import argparse
import json
import math
import os
from pathlib import Path
import statistics
import subprocess
import sys
import time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--node", default="node")
parser.add_argument("--samples", default=5, type=int)
parser.add_argument("--output", required=True, type=Path)
args = parser.parse_args()
if sys.platform != "linux" or args.samples < 5 or args.output.exists():
    parser.error("Linux, at least five pairs, and a new output directory are required")

source = Path(__file__).resolve().parents[2]
output = args.output.resolve()
output.mkdir(parents=True)
files = [
    "src/channels/progress-draft-lines.test.ts",
    "src/channels/progress-draft-diffstat.test.ts",
    "src/plugins/source-display.test.ts",
    "src/agents/internal-events.test.ts",
    "src/agents/tool-replay-safety.test.ts",
    "src/daemon/systemd-hints.test.ts",
    "src/plugin-sdk/channel-policy.test.ts",
    "src/plugins/manifest-liquid-ai-catalog.test.ts",
]
rows = []
expected = None


def measure(mode, sample):
    global expected
    directory = output / f"{mode}-{sample}"
    directory.mkdir()
    cache = output / f"{mode}-transforms"
    env = dict(os.environ)
    for name in [
        "OPENCLAW_VITEST_FS_MODULE_CACHE_PATH",
        "OPENCLAW_VITEST_FS_MODULE_CACHE_ROOT",
        "OPENCLAW_VITEST_OBSERVATION_CACHE_DIR",
        "OPENCLAW_VITEST_OBSERVATION_AUDIT_ONLY",
        "OPENCLAW_VITEST_INCLUDE_FILE",
        "OPENCLAW_VITEST_POST_SHARD_INCLUDE_FILE",
    ]:
        env.pop(name, None)
    env.update(CI="1", FORCE_COLOR="0", OPENCLAW_VITEST_RUNTIME="node",
               OPENCLAW_VITEST_MAX_WORKERS="1", OPENCLAW_VITEST_FS_MODULE_CACHE="1",
               OPENCLAW_VITEST_OBSERVATION_DIR=str(directory))
    key = "PATH" if mode == "isolated" else "ROOT"
    env[f"OPENCLAW_VITEST_FS_MODULE_CACHE_{key}"] = str(cache)
    metrics = directory / "time.tsv"
    command = ["/usr/bin/time", "-f", "%U\t%S\t%M", "-o", str(metrics), args.node,
               "scripts/run-vitest.mjs", "--config", "test/vitest/vitest.unit-fast.config.ts",
               "--maxWorkers=1", "--reporter=verbose",
               "--reporter=./scripts/lib/vitest-resource-reporter.mts", "--reporter=json",
               f"--outputFile={directory / 'results.json'}",
               "--experimental.recordDependencies=true", *files]
    before = {p for p in cache.rglob("*") if p.is_file() and len(p.name) == 40}
    load = os.getloadavg()
    started = time.perf_counter()
    with (directory / "run.log").open("w") as log:
        subprocess.run(command, cwd=source, env=env, stdout=log, stderr=subprocess.STDOUT,
                       check=True)
    elapsed = time.perf_counter() - started
    user, system, rss = map(float, metrics.read_text().split())
    result = json.loads((directory / "results.json").read_text())
    identities = sorted((str(Path(test["name"]).relative_to(source)),
                         sorted((case["fullName"], case["status"])
                                for case in test["assertionResults"]))
                        for test in result["testResults"])
    if expected is None:
        expected = identities
    if not result["success"] or identities != expected or len(identities) != len(files):
        raise RuntimeError(f"{mode} sample {sample}: test inventory or outcomes changed")
    capture = json.loads((directory / "observations.json").read_text())
    observed = [row for invocation in capture["observations"]["invocations"]
                for row in invocation["files"]]
    if (sorted(row["file"] for row in observed) != sorted(files)
            or any(not row["complete"] or row["outcome"] != "passed"
                   or (row.get("dependencies") is None and "dependencySet" not in row)
                   for row in observed)):
        raise RuntimeError(f"{mode} sample {sample}: dependency capture is incomplete")
    after = {p for p in cache.rglob("*") if p.is_file() and len(p.name) == 40}
    row = dict(mode=mode, sample=sample, phase="cold" if sample == 0 else "warm",
               elapsed=elapsed, cpu=user+system, maxRssKiB=rss,
               newTransforms=len(after-before), tests=result["numTotalTests"],
               capturedFiles=len(observed), load=load)
    rows.append(row)
    print(json.dumps(row), flush=True)


for sample in range(args.samples + 1):
    modes = ["isolated", "scheduled"]
    if sample > 0 and sample % 2 == 0:
        modes.reverse()
    for mode in modes:
        measure(mode, sample)

summary = {}
for mode in ["isolated", "scheduled"]:
    warm = [row for row in rows if row["mode"] == mode and row["phase"] == "warm"]
    summary[mode] = {}
    for metric in ["elapsed", "cpu", "maxRssKiB", "newTransforms"]:
        values = sorted(row[metric] for row in warm)
        summary[mode][metric] = dict(median=statistics.median(values),
                                     p95=values[math.ceil(0.95 * len(values)) - 1],
                                     minimum=values[0], maximum=values[-1])
report = dict(scope="Node unit-fast observation capture; one worker; fresh processes",
              acceptance="Equal tests and outcomes; warm scheduled transforms approach zero; "
                         "at least 15% or 100ms less wall time; no 20% cold/CPU/RSS regression",
              revision=subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source,
                                               text=True).strip(),
              node=subprocess.check_output([args.node, "--version"], text=True).strip(),
              cpus=os.cpu_count(), files=files, rows=rows, summary=summary)
(output / "measurements.json").write_text(json.dumps(report, indent=2) + "\n")
print(json.dumps(summary), flush=True)
