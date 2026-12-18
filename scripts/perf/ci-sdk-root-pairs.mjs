// Loaded outside a verified disposable workload by the Linux proof payload.
// The payload keeps this module alive while alternating the workload's Git revisions.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { measureSdkPhase } from "./ci-sdk-phase-measure.mjs";
import { readSdkOutputIdentity } from "./ci-sdk-run-report.mjs";

const BASE = "d68369eb37a70940db4e0a1b955d16a5aa54a4d3";
const CANDIDATE = "11bd412ded0bfa39f33769fbbc1de58040429616";
const BASE_TREE = "c0dbfaf533fdf0d3710b1511ba558b764b3a9b15";
const CANDIDATE_TREE = "86a9911c8d000dd3e36fb4d7f850025896ee45d6";
const LOCK = "b932a6c6f242dbac22d0589e8a0f778772a85c1a3b1c627a7066f03e16db3c8f";
const FILES = [
  "packages/plugin-sdk/tsconfig.json",
  "src/gateway/talk/client-agent-runtime.ts",
  "test/scripts/native-declaration-boundary.test.ts",
];
/** @typedef {{wallSeconds:number,cpuSeconds:number,hostActiveCpuSeconds:number,maxProcessRssBytes:number,sampledFamilyRssBytes:number} & Record<string, unknown>} RootMetrics */
/** @typedef {{cold:RootMetrics,warm:RootMetrics}} RootSample */
const METRICS = /** @type {const} */ ([
  "wallSeconds",
  "cpuSeconds",
  "hostActiveCpuSeconds",
  "maxProcessRssBytes",
  "sampledFamilyRssBytes",
]);
const RESOURCE_KEYS = [
  "node",
  "platform",
  "arch",
  "cpus",
  "memoryBytes",
  "memoryCapacityBytes",
  "memoryLimitBytes",
  "memoryUnresolved",
  "cpuQuotas",
  "memoryLimits",
  "lockSha256",
];

function requireFact(value, message) {
  if (!value) throw new Error(message);
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 1024 * 1024 }).trim();
}

function hostCpuTicks() {
  const values = fs
    .readFileSync("/proc/stat", "utf8")
    .split("\n")[0]
    .trim()
    .split(/\s+/u)
    .slice(1)
    .map(Number);
  return [0, 1, 2, 5, 6].reduce((sum, index) => sum + values[index], 0);
}

/** @param {Record<string, unknown>} value */
function resources(value) {
  return JSON.stringify(RESOURCE_KEYS.map((key) => value[key]));
}

/** @param {RootSample} baseline @param {RootSample} candidate */
export function compareRootPair(baseline, candidate) {
  const deltas = {};
  for (const cohort of ["cold", "warm"]) {
    const before = baseline[cohort];
    const after = candidate[cohort];
    requireFact(resources(before) === resources(after), "Paired resources or toolchain changed");
    const values = {};
    for (const metric of METRICS) {
      const b = before[metric];
      const a = after[metric];
      requireFact(Number.isFinite(b) && b > 0 && Number.isFinite(a) && a > 0, "Invalid metric");
      requireFact(a * 5 < b * 6, `20% regression stop: ${cohort} ${metric}`);
      values[metric] = (a / b - 1) * 100;
    }
    deltas[cohort] = values;
  }
  return deltas;
}

/** @param {number[]} values */
function distribution(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return {
    median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    min: sorted[0],
    max: sorted.at(-1),
  };
}

/** @param {{baseline:RootSample,candidate:RootSample}[]} pairs */
export function summarizeRootPairs(pairs) {
  requireFact(pairs.length > 0, "No complete pairs");
  for (const pair of pairs) compareRootPair(pair.baseline, pair.candidate);
  /** @param {"cold" | "warm"} cohort */
  const summarizeCohort = (cohort) => {
    /** @param {(typeof METRICS)[number]} metric */
    const summarizeMetric = (metric) => {
      const baseline = distribution(pairs.map((pair) => pair.baseline[cohort][metric]));
      const candidate = distribution(pairs.map((pair) => pair.candidate[cohort][metric]));
      const holds = candidate.median <= baseline.median && candidate.p95 <= baseline.p95;
      return { baseline, candidate, holds };
    };
    return {
      wallSeconds: summarizeMetric("wallSeconds"),
      cpuSeconds: summarizeMetric("cpuSeconds"),
      hostActiveCpuSeconds: summarizeMetric("hostActiveCpuSeconds"),
      maxProcessRssBytes: summarizeMetric("maxProcessRssBytes"),
      sampledFamilyRssBytes: summarizeMetric("sampledFamilyRssBytes"),
    };
  };
  const summary = { cold: summarizeCohort("cold"), warm: summarizeCohort("warm") };
  const allMetricsHold = Object.values(summary).every((metrics) =>
    Object.values(metrics).every((metric) => metric.holds),
  );
  return { completePairs: pairs.length, qualified: pairs.length === 5 && allMetricsHold, summary };
}

function clearOwnedSdk(root) {
  const output = path.join(root, "packages/plugin-sdk/dist");
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      requireFact(!entry.isSymbolicLink(), "SDK output contains a symbolic link");
      if (entry.isDirectory()) walk(file);
      else
        requireFact(
          entry.isFile() && (entry.name === ".inputs.json" || /\.d\.[cm]?ts$/u.test(entry.name)),
          "Unexpected SDK output",
        );
    }
  };
  requireFact(
    fs.lstatSync(output).isDirectory() && !fs.lstatSync(output).isSymbolicLink(),
    "Invalid SDK output root",
  );
  walk(output);
  const record = path.join(root, ".artifacts/extension-package-boundary/plugin-sdk.json");
  requireFact(
    fs.lstatSync(record).isFile() && !fs.lstatSync(record).isSymbolicLink(),
    "Invalid SDK record",
  );
  fs.rmSync(output, { recursive: true });
  fs.unlinkSync(record);
}

/** Run only in a disposable, freshly hydrated, source-verified Linux checkout. */
export async function runRootPairs(harnessSha) {
  requireFact(/^[a-f0-9]{40}$/u.test(harnessSha), "Missing committed harness identity");
  requireFact(
    process.platform === "linux" && process.version === "v24.24.0",
    "Expected Linux Node 24.24.0",
  );
  requireFact(os.availableParallelism() === 4, "Expected four available CPUs");
  const root = fs.realpathSync.native(process.cwd());
  const carrier = git("rev-parse", "HEAD");
  const branch = git("symbolic-ref", "--short", "HEAD");
  requireFact(git("status", "--porcelain", "--untracked-files=all") === "", "Dirty workload");
  requireFact(git("rev-parse", `${carrier}^{tree}`) === CANDIDATE_TREE, "Candidate tree mismatch");
  requireFact(git("rev-parse", `${carrier}^`) === BASE, "Capsule base mismatch");
  requireFact(git("rev-parse", `${BASE}^{tree}`) === BASE_TREE, "Baseline tree mismatch");
  requireFact(
    git("diff", "--name-only", BASE, carrier) === FILES.join("\n"),
    "Unexpected workload diff",
  );
  requireFact(
    fs.lstatSync(path.join(root, "node_modules")).isDirectory(),
    "Expected physical dependencies",
  );
  requireFact(
    createHash("sha256").update(fs.readFileSync("pnpm-lock.yaml")).digest("hex") === LOCK,
    "Lockfile mismatch",
  );
  requireFact(
    createHash("sha256")
      .update(execFileSync("git", ["show", `${BASE}:pnpm-lock.yaml`]))
      .digest("hex") === LOCK,
    "Baseline lockfile mismatch",
  );
  const { readProcessMemoryCapacity } = await import(
    pathToFileURL(path.join(root, "scripts/lib/process-memory.mts")).href
  );
  const capacity = readProcessMemoryCapacity({});
  requireFact(
    capacity.capacityBytes >= 7 * 1024 ** 3 && !capacity.unresolved,
    "Insufficient or unresolved memory",
  );
  for (const file of [
    "packages/plugin-sdk/dist",
    ".artifacts/extension-package-boundary/plugin-sdk.json",
  ]) {
    requireFact(
      !fs.existsSync(file),
      "Fresh lease already has SDK output; do not delete inherited artifacts",
    );
  }
  requireFact(
    /^SwapTotal:\s+0 kB$/mu.test(fs.readFileSync("/proc/meminfo", "utf8")),
    "Swap must be disabled",
  );
  const output = path.join(root, ".artifacts/ci-sdk-root-pairs");
  fs.mkdirSync(output, { mode: 0o700 });
  const report = {
    base: BASE,
    candidate: CANDIDATE,
    carrier,
    harnessSha,
    cacheScope: "SDK artifacts; OS page cache is uncontrolled",
    pairs: [],
    qualified: false,
  };
  const save = () =>
    fs.writeFileSync(path.join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  const identities = new Map();
  const budgetStart = Date.now();
  let ownedSdk = false;
  let resourceIdentity;
  const clockTicks = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
  requireFact(Number.isSafeInteger(clockTicks) && clockTicks > 0, "Invalid clock tick frequency");
  try {
    for (let pair = 1; pair <= 5; pair++) {
      const measurements = {};
      for (const [variant, revision] of [
        ["baseline", BASE],
        ["candidate", carrier],
      ]) {
        git("switch", "--detach", revision);
        requireFact(
          git("status", "--porcelain", "--untracked-files=all") === "",
          "Workload changed after checkout",
        );
        if (ownedSdk) clearOwnedSdk(root);
        const samples = {};
        for (const cohort of ["cold", "warm"]) {
          requireFact(
            Date.now() - budgetStart < 35 * 60_000,
            "Whole benchmark work budget exhausted",
          );
          const sample = `sdk-root-${pair}-${variant}-${cohort}`;
          const cpuBefore = hostCpuTicks();
          const status = await measureSdkPhase(["prepare", "1", sample], {
            deadline: budgetStart + 35 * 60_000,
          });
          const hostActiveCpuSeconds = (hostCpuTicks() - cpuBefore) / clockTicks;
          requireFact(status === 0, `Failed sample ${sample}`);
          ownedSdk = true;
          const metrics = JSON.parse(
            fs.readFileSync(
              path.join(root, ".artifacts/ci-sdk-benchmark", sample, "prepare.json"),
              "utf8",
            ),
          );
          requireFact(
            metrics.captureComplete && metrics.sourceSha === revision,
            "Incomplete or wrong-source capture",
          );
          requireFact(
            metrics.memoryCapacityBytes >= 7 * 1024 ** 3 && !metrics.memoryUnresolved,
            "Insufficient or unresolved memory",
          );
          const identity = resources(metrics);
          resourceIdentity ??= identity;
          requireFact(identity === resourceIdentity, "Resources changed within series");
          requireFact(
            metrics.sdkEmits.length === (cohort === "cold" ? 1 : 0),
            "Unexpected SDK build count",
          );
          requireFact(
            metrics.sdkFreshChecks === (cohort === "warm" ? 1 : 0),
            "Unexpected SDK freshness count",
          );
          execFileSync(process.execPath, ["scripts/ci-sdk-declarations.mts", "validate"], {
            stdio: "pipe",
            maxBuffer: 1024 * 1024,
          });
          const sdk = await readSdkOutputIdentity(root);
          const serialized = JSON.stringify(sdk);
          if (identities.has(variant))
            requireFact(
              identities.get(variant) === serialized,
              "SDK output changed between samples",
            );
          else identities.set(variant, serialized);
          samples[cohort] = { ...metrics, hostActiveCpuSeconds, sdk };
          save();
        }
        measurements[variant] = samples;
      }
      const deltas = compareRootPair(measurements.baseline, measurements.candidate);
      requireFact(
        measurements.baseline.cold.sdk.files - measurements.candidate.cold.sdk.files === 569,
        "Unexpected declaration count change",
      );
      report.pairs.push({ pair, ...measurements, deltas });
      save();
    }
    Object.assign(report, summarizeRootPairs(report.pairs));
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    git("switch", branch);
    requireFact(
      git("rev-parse", "HEAD") === carrier && git("rev-parse", "HEAD^{tree}") === CANDIDATE_TREE,
      "Failed to restore candidate checkout",
    );
    save();
  }
  return report;
}
