import { deepStrictEqual, strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { availableParallelism, loadavg } from "node:os";

type ManifestModule = typeof import("../src/gateway/worker-environments/workspace-manifest.js");
const sourcePath = "src/gateway/worker-environments/workspace-manifest.ts";
const sourceUrl = new URL(`../${sourcePath}`, import.meta.url);
const baselineRef = process.argv[2];
if (!baselineRef) {
  throw new Error(
    "Usage: node --import ./scripts/tsx.mjs scripts/bench-workspace-manifest.mts <baseline-ref>",
  );
}
const samples = 12;
const iterations = 5;
const warmup = 5;
const leafCount = 10_000;
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
const baselineCommit = git("rev-parse", "--verify", `${baselineRef}^{commit}`);
const candidateCommit = git("rev-parse", "HEAD");
const baselineSource = execFileSync("git", ["show", `${baselineCommit}:${sourcePath}`], {
  encoding: "utf8",
});
const candidateSource = await readFile(sourceUrl, "utf8");
strictEqual(
  candidateSource,
  execFileSync("git", ["show", `${candidateCommit}:${sourcePath}`], { encoding: "utf8" }),
);
git("diff", "--exit-code", "HEAD");
const sourceHash = (value: string) => createHash("sha256").update(value).digest("hex");

async function load(source: string, instrument = false) {
  let code = stripTypeScriptTypes(source).replaceAll(
    /from "([^"]+)"/gu,
    (_match, specifier: string) => {
      const resolved = specifier.startsWith(".")
        ? new URL(specifier, sourceUrl).href
        : import.meta.resolve(specifier);
      return `from ${JSON.stringify(resolved)}`;
    },
  );
  if (instrument) {
    code = `let count = 0; function countedGet(map, key) { count++; return map.get(key); }
export function parentChecks() { return count; }
${code.replaceAll("byPath.get(", "countedGet(byPath, ")}`;
  }
  const loaded = (await import(
    `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
  )) as ManifestModule & {
    parentChecks?: () => number;
  };
  return loaded;
}

const baseline = await load(baselineSource);
const candidate = await load(candidateSource);
const countedBaseline = await load(baselineSource, true);
const countedCandidate = await load(candidateSource, true);
const sha256 = "a".repeat(64);
const hostLoad = loadavg();
const results = [];

function summary(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  return {
    min: sorted[0],
    median: (sorted[5]! + sorted[6]!) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    max: sorted.at(-1),
  };
}

for (const depth of [1, 4, 8, 32]) {
  const entries = [];
  for (let group = 0; group < 100; group++) {
    let prefix = `group${String(group).padStart(3, "0")}`;
    for (let level = 0; level < depth; level++) {
      if (level) {
        prefix += `/dir${level}`;
      }
      entries.push({ path: prefix, type: "directory", mode: 0o700 });
    }
    for (let index = 0; index < leafCount / 100; index++) {
      entries.push({
        path: `${prefix}/file${String(index).padStart(3, "0")}`,
        type: "file",
        mode: 0o644,
        size: 0,
        sha256,
      });
    }
  }
  entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const raw = JSON.stringify({ version: 1, baseCommit: null, entries });
  const ref = `sha256:${createHash("sha256").update(raw).digest("hex")}`;
  const parse = (module: ManifestModule) => module.parseWorkerWorkspaceManifest(raw, ref);
  deepStrictEqual(parse(candidate), parse(baseline));
  const checks = [countedBaseline, countedCandidate].map((module) => {
    const before = module.parentChecks!();
    deepStrictEqual(parse(module), parse(baseline));
    return module.parentChecks!() - before;
  });
  for (let index = 0; index < warmup; index++) {
    parse(baseline);
    parse(candidate);
  }
  const measurements = {
    baseline: [] as { wallMs: number; cpuMs: number }[],
    candidate: [] as { wallMs: number; cpuMs: number }[],
  };
  for (let sample = 0; sample < samples; sample++) {
    for (const name of sample % 2
      ? (["candidate", "baseline"] as const)
      : (["baseline", "candidate"] as const)) {
      const module = name === "baseline" ? baseline : candidate;
      const cpu = process.cpuUsage();
      const started = performance.now();
      for (let iteration = 0; iteration < iterations; iteration++) {
        const parsed = parse(module);
        if (parsed.entries.length !== leafCount) {
          throw new Error("Manifest leaves changed");
        }
      }
      const wallMs = (performance.now() - started) / iterations;
      const usage = process.cpuUsage(cpu);
      measurements[name].push({ wallMs, cpuMs: (usage.user + usage.system) / 1000 / iterations });
    }
  }
  results.push({
    depth,
    leafCount,
    entries: entries.length,
    rawBytes: Buffer.byteLength(raw),
    parentChecks: { baseline: checks[0], candidate: checks[1] },
    baseline: {
      wallMs: summary(measurements.baseline.map((m) => m.wallMs)),
      cpuMs: summary(measurements.baseline.map((m) => m.cpuMs)),
    },
    candidate: {
      wallMs: summary(measurements.candidate.map((m) => m.wallMs)),
      cpuMs: summary(measurements.candidate.map((m) => m.cpuMs)),
    },
    samples: measurements,
  });
}
strictEqual(await readFile(sourceUrl, "utf8"), candidateSource);
strictEqual(git("rev-parse", "HEAD"), candidateCommit);
git("diff", "--exit-code", "HEAD");
console.log(
  JSON.stringify(
    {
      baselineCommit,
      candidateCommit,
      baselineSourceSha256: sourceHash(baselineSource),
      candidateSourceSha256: sourceHash(candidateSource),
      runtime: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuCount: availableParallelism(),
      hostLoad,
      finalHostLoad: loadavg(),
      samples,
      iterations,
      warmup,
      results,
    },
    null,
    2,
  ),
);
