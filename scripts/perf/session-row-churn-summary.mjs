#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: { help: { type: "boolean", short: "h" } },
});
const usage = "Usage: session-row-churn-summary.mjs <results-directory>";
if (options.help) {
  console.log(usage);
  process.exit(0);
}
if (positionals.length !== 1) {
  console.error(usage);
  process.exit(2);
}
const [root] = positionals;

function read(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function names(path) {
  try {
    return readdirSync(path);
  } catch (error) {
    // Saved runs can omit a side or contain a retention-prefixed notes file.
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return [];
    }
    throw error;
  }
}

function p90(values) {
  return values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.9) - 1] ?? null;
}

function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function mean(values) {
  // The tagged reports use statistics.mean, which rounds only after dividing the exact sum.
  // Accumulate binary64 significands in units of the smallest subnormal to preserve cancellation.
  const view = new DataView(new ArrayBuffer(8));
  const implicitBit = 1n << 52n;
  let sum = 0n;
  for (const value of values) {
    assert(Number.isFinite(value), "Non-finite mean input");
    view.setFloat64(0, value);
    const bits = view.getBigUint64(0);
    const exponent = (bits >> 52n) & 0x7ffn;
    const fraction = bits & (implicitBit - 1n);
    const units = exponent ? (implicitBit + fraction) << (exponent - 1n) : fraction;
    sum += value < 0 ? -units : units;
  }

  const magnitude = sum < 0n ? -sum : sum;
  const count = BigInt(values.length);
  const shift = Math.max(0, (magnitude / count).toString(2).length - 53);
  const divisor = count << BigInt(shift);
  let significand = magnitude / divisor;
  // Keep 53 significant bits and round the quotient to nearest, breaking ties to even.
  const twiceRemainder = 2n * (magnitude % divisor);
  if (twiceRemainder > divisor || (twiceRemainder === divisor && significand % 2n !== 0n)) {
    significand++;
  }
  return (sum < 0n ? -1 : 1) * Number(significand) * 2 ** (shift - 1074);
}

function sample(dir) {
  const { wireSamples, waveReports } = read(join(dir, "result.json"));
  const { measurements, mainThreadCpu, eventLoop, gc, elapsedMs } = read(
    join(dir, "wave-0-server.json"),
  );
  assert(
    wireSamples.every((call) => call.ok),
    "Failed wire sample",
  );
  assert.equal(waveReports[0].submitted, 200);
  assert.equal(waveReports[0].completed, 200);
  const lists = wireSamples.filter(
    (call) => call.method === "sessions.list" && call.window.startsWith("wave-0:"),
  );
  const search = lists
    .filter((call) => call.window.startsWith("wave-0:search-"))
    .map((call) => {
      assert(typeof call.ms === "number", "Missing search duration");
      return call.ms;
    });
  assert.equal(search.length, 195);
  const consume = measurements.tasks["gateway:rpc:sessions.list:session-rows:consume"];
  assert(
    consume,
    "Missing exact sessions.list consume scope; inspect raw labels instead of silently substituting",
  );
  const roster = measurements.tasks["gateway:rpc:sessions.list:agent-roster"];
  const mainCpuMs = Object.values(mainThreadCpu).reduce((a, b) => a + b, 0) / 1000;
  const work = measurements.materializationWork ?? null;
  const result = {
    searchP90Ms: p90(search),
    searchCount: search.length,
    searchFieldRebuilds: measurements.search.repeatBuilds,
    searchInitialBuilds: measurements.search.initialBuilds,
    mainCpuMs,
    consumeMs: consume.inclusiveMs,
    consumeCount: consume.calls,
    agentRosterTaskP90Ms: p90(roster ? roster.durations : []),
    agentRosterTaskCount: roster ? roster.calls : 0,
    loopP95Ms: eventLoop.p95Ms,
    loopP99Ms: eventLoop.p99Ms,
    loopCount: eventLoop.count,
    gcMs: gc.totalMs,
    gcMsPerMinute: (gc.totalMs * 60000) / elapsedMs,
    gcMaxMs: gc.maxMs,
    gcCount: gc.count,
    gcKinds: gc.byKind,
    elapsedMs,
    listCount: lists.length,
    mainCpuMsPerList: mainCpuMs / lists.length,
    materializationWork: work,
  };
  if (work !== null) {
    const repeated = work.reused + work.rebuilt + work.skipped;
    Object.assign(result, {
      materializationCreated: work.created,
      materializationReused: work.reused,
      materializationRebuilt: work.rebuilt,
      materializationSkipped: work.skipped,
      materializationFullGraphComparisons: work.deepComparisons,
      materializationRepeated: repeated,
      materializationEffectiveReusePercent: repeated
        ? (100 * (work.reused + work.skipped)) / repeated
        : null,
    });
  }
  return result;
}

const runs = names(root);
const pairs = [];
const numbered = runs
  .filter((name) => name.startsWith("pair-"))
  .map((pair) => {
    const suffix = pair.split("-").at(-1);
    assert(/^\d+$/.test(suffix), `Invalid pair number: ${pair}`);
    return { pair, number: Number(suffix) };
  });
for (const { pair } of numbered.toSorted((a, b) => a.number - b.number)) {
  const dir = join(root, pair);
  if (!read(join(dir, "pair.json")).valid) {
    continue;
  }
  const base = sample(join(dir, "base/output"));
  const fix = sample(join(dir, "fix/output"));
  assert.equal(
    base.materializationWork === null,
    fix.materializationWork === null,
    "Pair materialization instrumentation differs",
  );
  const delta = Object.fromEntries(
    Object.entries(base)
      .filter(([key, value]) => typeof value === "number" && typeof fix[key] === "number")
      .map(([key, value]) => [key, fix[key] - value]),
  );
  pairs.push({ pair, base, fix, delta });
}

const summary = {};
const counts = new Set([
  "materializationCreated",
  "materializationReused",
  "materializationRebuilt",
  "materializationSkipped",
  "materializationRepeated",
  "listCount",
]);
for (const key of Object.keys(pairs[0]?.base ?? {})) {
  // Older pairs may have no counters, or no repeated rows from which to compute a percentage.
  if (!pairs.every(({ delta }) => Object.hasOwn(delta, key))) {
    continue;
  }
  const base = pairs.map((pair) => pair.base[key]);
  const fix = pairs.map((pair) => pair.fix[key]);
  const deltas = pairs.map((pair) => pair.delta[key]);
  const relative = deltas.flatMap((delta, i) => (base[i] === 0 ? [] : [(delta * 100) / base[i]]));
  const baseMean = mean(base);
  const deltaMean = mean(deltas);
  const wins = deltas.filter((delta) =>
    key === "materializationEffectiveReusePercent" ? delta > 0 : delta < 0,
  ).length;
  summary[key] = {
    baseMean,
    fixMean: mean(fix),
    baseMedian: median(base),
    fixMedian: median(fix),
    pairedMeanAbsoluteDelta: deltaMean,
    pairedMedianAbsoluteDelta: median(deltas),
    pairedMeanRelativePercent: relative.length ? mean(relative) : null,
    absoluteMeanRelativePercent: baseMean ? (deltaMean * 100) / baseMean : null,
    wins: counts.has(key) ? null : wins,
    pairs: pairs.length,
  };
}

const retention = [];
for (const run of runs.filter((name) => name.startsWith("retention")).toSorted()) {
  for (const side of ["base", "fix"]) {
    const dir = join(root, run, side, "output");
    for (const name of names(dir)
      .filter((file) => /^wave-.*-settled-retention\.json$/.test(file))
      .toSorted()) {
      const data = read(join(dir, name));
      retention.push({
        run,
        side,
        wave: data.window,
        heapMiB: data.memory.heapUsed / 1048576,
        livePresentations: data.presentations.aliveReturnedObjects,
        materialization: data.measurements.materialization,
        familiesMiB: Object.fromEntries(
          Object.entries(data.families).map(([family, bytes]) => [family, bytes / 1048576]),
        ),
      });
    }
  }
}

const definitions = {
  mainCpuMsPerList:
    "Total Gateway main-thread CPU for the mixed workload divided by completed sessions.list calls inside the measured wave, including cold lists and searches; excludes warmup and is not exclusive RPC CPU.",
  materializationFullGraphComparisons:
    "Production deepComparisons counter; excludes bounded field comparisons and sampled first-difference diagnostics.",
  materializationEffectiveReusePercent:
    "100 * (reused + skipped) / (reused + rebuilt + skipped); first creations excluded. Higher preserves more existing graphs.",
  materializationWork:
    "Raw outcome counters and sampled first differing source-field counts; null for older artifacts without these counters.",
  wins: "Lower cost is better for timing/work comparisons; higher effective reuse is better. Outcome/denominator counts have no win direction.",
};
console.log(
  JSON.stringify(
    { pairs, summary, retention, definitions },
    (key, value) => {
      // A missing required measurement must not disappear from a seemingly valid report.
      assert(
        value !== undefined && (typeof value !== "number" || Number.isFinite(value)),
        `Invalid measurement: ${key}`,
      );
      return value;
    },
    2,
  ),
);
