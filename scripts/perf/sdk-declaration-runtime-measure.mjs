// Run with the CI Node version from an idle, task-owned checkout:
// node scripts/perf/sdk-declaration-runtime-measure.mjs [pairs=5] [baselineProcs=2] [baselineMemory=3GiB] [candidateProcs=4] [candidateMemory=6GiB]
// Each sample invokes the production writer with its declaration cache disabled.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readProcessCgroupV2Snapshot, readProcessMemoryCapacity } from "../lib/process-memory.mts";
import { resolveTsdownMemoryBudget } from "../lib/tsdown-memory-admission.mts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const [
  pairsRaw = "5",
  baselineProcs = "2",
  baselineMemory = "3GiB",
  candidateProcs = "4",
  candidateMemory = "6GiB",
] = process.argv.slice(2);
const pairs = Number(pairsRaw);
if (!Number.isInteger(pairs) || pairs < 1 || !["darwin", "linux"].includes(process.platform)) {
  throw new Error("Expected a positive pair count and macOS or Linux with /usr/bin/time");
}
const variants = [
  { name: "baseline", GOMAXPROCS: baselineProcs, GOMEMLIMIT: baselineMemory },
  { name: "candidate", GOMAXPROCS: candidateProcs, GOMEMLIMIT: candidateMemory },
];
const samples = [];
let expectedOutputs;
const benchmarkEnv = {
  ...process.env,
  LC_ALL: "C",
  CI: "true",
  GOGC: "30",
  OPENCLAW_BUILD_CACHE: "0",
  OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: "0",
  OPENCLAW_TSDOWN_MAX_OLD_SPACE_MB: undefined,
  NODE_OPTIONS: "--max-old-space-size=8192",
  NODE_COMPILE_CACHE: undefined,
  NODE_DISABLE_COMPILE_CACHE: "1",
};

function outputs() {
  const digest = createHash("sha256");
  const directory = path.join(root, "dist/plugin-sdk");
  const files = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.d\.[cm]?ts$/u.test(entry.name))
    .map((entry) => path.relative(root, path.join(directory, entry.name)))
    .toSorted();
  for (const file of files) {
    digest
      .update(file)
      .update("\0")
      .update(fs.readFileSync(path.join(root, file)))
      .update("\0");
  }
  if (files.length === 0) {
    throw new Error("The writer produced no SDK declarations");
  }
  return { count: files.length, sha256: digest.digest("hex") };
}

function metric(text, expression) {
  const value = text.match(expression)?.[1];
  if (value === undefined) {
    throw new Error(`Missing time metric: ${expression}`);
  }
  return Number(value);
}

console.log(
  JSON.stringify({
    node: process.version,
    platform: process.platform,
    cpus: os.availableParallelism(),
    cpuQuotas: readProcessCgroupV2Snapshot()?.map(({ counters }) => counters["cpu.max"]),
    memoryBytes: os.totalmem(),
    effectiveMemory: readProcessMemoryCapacity({}),
    tsdownBudget: resolveTsdownMemoryBudget({ env: benchmarkEnv }),
    nodeCompileCache: "disabled",
    cache: "disabled",
    pairs,
    variants,
  }),
);
for (let pair = 1; pair <= pairs; pair++) {
  for (const variant of variants) {
    console.error(`SDK declarations: ${variant.name} ${pair}/${pairs}`);
    const load = os.loadavg();
    const started = performance.now();
    const result = spawnSync(
      "/usr/bin/time",
      [
        process.platform === "darwin" ? "-l" : "-v",
        process.execPath,
        "--import",
        "./scripts/tsx.mjs",
        "scripts/write-plugin-sdk-entry-dts.ts",
      ],
      {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
        env: {
          ...benchmarkEnv,
          GOMAXPROCS: variant.GOMAXPROCS,
          GOMEMLIMIT: variant.GOMEMLIMIT,
        },
      },
    );
    const wallSeconds = (performance.now() - started) / 1000;
    const log = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    if (result.error || result.status !== 0) {
      throw new Error(log, { cause: result.error });
    }
    if (!log.includes("cache miss (disabled)") || !log.includes("invocation 1/1 finished")) {
      throw new Error(`Expected one uncached declaration build: ${log}`);
    }
    const actualOutputs = outputs();
    expectedOutputs ??= actualOutputs;
    if (JSON.stringify(actualOutputs) !== JSON.stringify(expectedOutputs)) {
      throw new Error(`Declaration outputs changed: ${JSON.stringify(actualOutputs)}`);
    }
    const darwin = process.platform === "darwin";
    const userSeconds = metric(log, darwin ? /([\d.]+) user/ : /User time \(seconds\): ([\d.]+)/);
    const systemSeconds = metric(
      log,
      darwin ? /([\d.]+) sys/ : /System time \(seconds\): ([\d.]+)/,
    );
    const maxRssBytes =
      metric(
        log,
        darwin
          ? /(\d+)\s+maximum resident set size/
          : /Maximum resident set size \(kbytes\): (\d+)/,
      ) * (darwin ? 1 : 1024);
    const sample = {
      pair,
      variant: variant.name,
      wallSeconds,
      cpuSeconds: userSeconds + systemSeconds,
      maxRssBytes,
      load,
      outputs: actualOutputs,
    };
    samples.push(sample);
    console.log(JSON.stringify(sample));
  }
}
for (const { name } of variants) {
  const summary = Object.fromEntries(
    ["wallSeconds", "cpuSeconds", "maxRssBytes"].map((key) => {
      const values = samples
        .filter((sample) => sample.variant === name)
        .map((sample) => sample[key])
        .toSorted((a, b) => a - b);
      const quantile = (p) => values[Math.max(0, Math.ceil(values.length * p) - 1)];
      return [
        key,
        { min: values[0], median: quantile(0.5), p95: quantile(0.95), max: values.at(-1) },
      ];
    }),
  );
  console.log(JSON.stringify({ variant: name, summary }));
}
