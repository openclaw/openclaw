"""Measure captured test runs after publishing and cloning ordinary warmed transforms."""

import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import shutil
import statistics
import subprocess
import sys
import time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--node", default="node")
parser.add_argument("--samples", default=5, type=int)
parser.add_argument("--output", required=True, type=Path)
parser.add_argument("--isolated-workspace", action="store_true",
                    help="confirm this is a dedicated disposable workspace; resets its Vite cache")
args = parser.parse_args()
if (not args.isolated_workspace or sys.platform != "linux"
        or args.samples < 5 or args.output.exists()):
    parser.error("An isolated Linux workspace, at least five pairs, and a new output directory are required")

source = Path(__file__).resolve().parents[2]
output = args.output.resolve()
config = "test/vitest/vitest.unit-fast.config.ts"
cache_subdir = subprocess.check_output([args.node, "--input-type=module", "--eval",
    "import { VITEST_OBSERVATION_CACHE_SUBDIR } from './scripts/lib/ci-test-observation-paths.mts'; "
    "process.stdout.write(VITEST_OBSERVATION_CACHE_SUBDIR);"], cwd=source, text=True)
vite_directory = source / cache_subdir / hashlib.sha256(config.encode()).hexdigest()
if any(output.is_relative_to(directory.resolve()) for directory in
       [source / "node_modules/.vite", vite_directory]):
    parser.error("Output must be outside the Vite cache reset directories")
output.mkdir(parents=True)
cache_reporter = output / "cache-directory-reporter.mjs"
cache_reporter.write_text("""
import { writeFileSync } from 'node:fs';
export default class {
  onInit(context) { this.context = context; }
  onTestRunEnd() {
    writeFileSync(process.env.OPENCLAW_BENCHMARK_CACHE_RECEIPT, this.context.vite.config.cacheDir);
  }
}
""")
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
expected_names = None
expected_outcomes = None
expected_dependencies = None
decode = f"""
import {{ readFileSync }} from 'node:fs';
import {{ decodeTestObservations }} from {json.dumps((source / 'scripts/lib/ci-test-observations.mjs').as_uri())};
const capture = JSON.parse(readFileSync(process.argv[1], 'utf8'));
const observations = decodeTestObservations(capture.observations);
const rows = observations.invocations.flatMap(invocation => invocation.files.map(file => [
  file.file, file.project, file.pool, file.complete, file.outcome,
  file.dependencies?.toSorted() ?? null,
])).toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
process.stdout.write(JSON.stringify(rows));
"""
clone = f"""
import {{ clonePersistentCacheSlots }} from {json.dumps((source / 'scripts/ci-run-node-test-shard.mts').as_uri())};
if (clonePersistentCacheSlots(process.argv[1], 2, 'node') !== 1) throw new Error('Missing seed slot');
"""


def discard_producer_vite_cache(mode):
    directory = vite_directory if mode == "scheduled" else source / "node_modules/.vite"
    if Path(str(vite_directory) + ".lock").exists():
        raise RuntimeError("A capture still owns the benchmark Vite directory")
    for component in [directory, *directory.parents]:
        if component == source:
            break
        if component.is_symlink():
            raise RuntimeError("Benchmark cache paths must not be symlinks")
    if directory.exists():
        shutil.rmtree(directory)
    if directory.exists():
        raise RuntimeError("Producer Vite state survived removal")


def persistent_root(mode, sample, cold=False):
    return output / f"{mode}-{sample}-{'cold' if cold else 'published'}"


def publish_and_clone(mode, sample):
    root = persistent_root(mode, sample)
    archive = shutil.make_archive(str(root) + "-archive", "tar", root.parent, root.name)
    shutil.rmtree(root)
    shutil.unpack_archive(archive, root.parent)
    subprocess.run([args.node, "--import", "./scripts/tsx.mjs", "--input-type=module",
                    "--eval", clone, str(root)], cwd=source, check=True)
    discard_producer_vite_cache(mode)


def measure(mode, sample, phase):
    global expected_names, expected_outcomes, expected_dependencies
    capture = phase in ("cold-capture", "capture")
    directory = output / f"{mode}-{sample}-{phase}"
    directory.mkdir()
    root = persistent_root(mode, sample, phase == "cold-capture")
    cache = root / ("vitest-cache-1" if capture else "vitest-cache-0")
    env = dict(os.environ)
    for name in [
        "OPENCLAW_VITEST_FS_MODULE_CACHE_PATH",
        "OPENCLAW_VITEST_FS_MODULE_CACHE_ROOT",
        "OPENCLAW_VITEST_OBSERVATION_CACHE_DIR",
        "OPENCLAW_VITEST_OBSERVATION_DIR",
        "OPENCLAW_VITEST_OBSERVATION_AUDIT_ONLY",
        "OPENCLAW_VITEST_INCLUDE_FILE",
        "OPENCLAW_VITEST_POST_SHARD_INCLUDE_FILE",
    ]:
        env.pop(name, None)
    env.update(CI="1", FORCE_COLOR="0", OPENCLAW_VITEST_RUNTIME="node",
               OPENCLAW_VITEST_MAX_WORKERS="1", OPENCLAW_VITEST_FS_MODULE_CACHE="1")
    env["OPENCLAW_BENCHMARK_CACHE_RECEIPT"] = str(directory / "cache-directory.txt")
    env[f"OPENCLAW_VITEST_FS_MODULE_CACHE_{'PATH' if mode == 'isolated' else 'ROOT'}"] = str(cache)
    if capture:
        env["OPENCLAW_VITEST_OBSERVATION_DIR"] = str(directory)
    metrics = directory / "time.tsv"
    command = ["/usr/bin/time", "-f", "%U\t%S\t%M", "-o", str(metrics), args.node,
               "scripts/run-vitest.mjs", "--config", config, "--maxWorkers=1",
               "--reporter=verbose", "--reporter=./scripts/lib/vitest-resource-reporter.mts",
               f"--reporter={cache_reporter}",
               "--reporter=json", f"--outputFile={directory / 'results.json'}",
               *( ["--experimental.recordDependencies=true"] if capture
                  else ["--testNamePattern=(?!)"] ), *files]
    before = {p for p in cache.rglob("*") if p.is_file() and len(p.name) == 40}
    load = os.getloadavg()
    started = time.perf_counter()
    with (directory / "run.log").open("w") as log:
        subprocess.run(command, cwd=source, env=env, stdout=log,
                       stderr=subprocess.STDOUT, check=True)
    elapsed = time.perf_counter() - started
    user, system, rss = map(float, metrics.read_text().split())
    actual_cache = Path((directory / "cache-directory.txt").read_text()).resolve()
    expected_cache = (vite_directory if mode == "scheduled" else
                      directory / "vite" if capture else source / "node_modules/.vite")
    if actual_cache != expected_cache and not (
            actual_cache.parent.name == "vitest" and actual_cache.parent.parent == expected_cache):
        raise RuntimeError(f"{mode} {phase} {sample}: unexpected Vite cache or isolated fallback")
    result = json.loads((directory / "results.json").read_text())
    identities = sorted((str(Path(test["name"]).relative_to(source)),
                         sorted((case["fullName"], case["status"])
                                for case in test["assertionResults"]))
                        for test in result["testResults"])
    names = [(file, [name for name, _ in cases]) for file, cases in identities]
    if expected_names is None:
        expected_names = names
    if not result["success"] or names != expected_names or len(names) != len(files):
        raise RuntimeError(f"{mode} {phase} {sample}: test inventory changed")
    observed = []
    if capture:
        if expected_outcomes is None:
            expected_outcomes = identities
        if identities != expected_outcomes:
            raise RuntimeError(f"{mode} {phase} {sample}: test outcomes changed")
        observed = json.loads(subprocess.check_output(
            [args.node, "--input-type=module", "--eval", decode,
             str(directory / "observations.json")], cwd=source, text=True))
        if (sorted(row[0] for row in observed) != sorted(files)
                or any(not row[3] or row[4] != "passed" or not row[5] for row in observed)):
            raise RuntimeError(f"{mode} {phase} {sample}: dependency capture is incomplete")
        if expected_dependencies is None:
            expected_dependencies = observed
        if observed != expected_dependencies:
            raise RuntimeError(f"{mode} {phase} {sample}: captured dependency sets changed")
    elif any(status != "skipped" for _, cases in identities for _, status in cases):
        raise RuntimeError(f"{mode} {phase} {sample}: seed executed test bodies")
    after = {p for p in cache.rglob("*") if p.is_file() and len(p.name) == 40}
    row = dict(mode=mode, sample=sample, phase=phase, elapsed=elapsed, cpu=user+system,
               maxRssKiB=rss, newTransforms=len(after-before), tests=result["numTotalTests"],
               capturedFiles=len(observed), load=load,
               dependencySha256=hashlib.sha256(json.dumps(observed).encode()).hexdigest()
               if capture else None)
    rows.append(row)
    print(json.dumps(row), flush=True)


for sample in range(args.samples):
    modes = ["isolated", "scheduled"] if sample % 2 == 0 else ["scheduled", "isolated"]
    for mode in modes:
        discard_producer_vite_cache(mode)
        measure(mode, sample, "cold-capture")
    for mode in modes:
        discard_producer_vite_cache(mode)
        measure(mode, sample, "seed")
        measure(mode, sample, "seed-warm")
        publish_and_clone(mode, sample)
        measure(mode, sample, "capture")

summary = {}
for phase in ["cold-capture", "seed", "seed-warm", "capture"]:
    summary[phase] = {}
    for mode in ["isolated", "scheduled"]:
        selected = [row for row in rows if row["mode"] == mode and row["phase"] == phase]
        summary[phase][mode] = {}
        for metric in ["elapsed", "cpu", "maxRssKiB", "newTransforms"]:
            values = sorted(row[metric] for row in selected)
            summary[phase][mode][metric] = dict(median=statistics.median(values),
                p95=values[math.ceil(0.95 * len(values)) - 1],
                minimum=values[0], maximum=values[-1])
report = dict(scope="Node unit-fast; collection-only producer; published and cloned cache; fresh consumer",
              acceptance="Equal inventories, outcomes and dependencies; fewer consumer transforms; "
                         "at least 15% or 100ms less consumer wall time; no 20% cold/seed/CPU/RSS regression",
              revision=subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source,
                                               text=True).strip(),
              node=subprocess.check_output([args.node, "--version"], text=True).strip(),
              cpus=os.cpu_count(), files=files, rows=rows, summary=summary)
(output / "measurements.json").write_text(json.dumps(report, indent=2) + "\n")
print(json.dumps(summary), flush=True)
