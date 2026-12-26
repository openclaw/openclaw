import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { expect, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import * as generation from "../plugins/plugin-generation-artifact.js";
import {
  createPluginGenerationMetrics,
  withPluginGenerationMetrics,
} from "../plugins/plugin-generation-metrics.js";
import * as preparation from "../plugins/plugin-generation-worker.js";
import * as providers from "../plugins/web-fetch-providers.runtime.js";

const sourceFiles = 1_200;
const clock = () => Number(process.hrtime.bigint()) / 1e6;
type Sample = { start: number; end: number };

export async function addSourceFanout(root: string, entry: string) {
  // Include real dependencies in capture without timing their evaluation.
  const imports: string[] = [];
  for (let i = 0; i < sourceFiles; i++) {
    const name = `part-${i}.cjs`;
    await fs.writeFile(path.join(root, name), `exports.value = ${i};\n`);
    imports.push(`require("./${name}")`);
  }
  await fs.appendFile(entry, `function parts() { return [${imports.join(",")}]; }\n`);
}

export async function measureDiscovery(
  invoke: (pathname: string) => Promise<void>,
  root: string,
  port: number,
  signal: AbortSignal,
) {
  const mode = process.env.OPENCLAW_WEB_FETCH_DISCOVERY_BENCH;
  if (mode !== "baseline" && mode !== "candidate") {
    throw new Error("Select baseline or candidate for web fetch discovery");
  }
  const sync = vi.spyOn(generation, "capturePluginGenerationArtifactSteps");
  const prepare = preparation.preparePluginGenerationArtifact;
  const intervals: Sample[] = [];
  vi.spyOn(preparation, "preparePluginGenerationArtifact").mockImplementation(async (params) => {
    const start = clock();
    const artifact = await prepare(params);
    if (params.rootDir === root) {
      intervals.push({ start, end: clock() });
    }
    return artifact;
  });
  // HTTP dispatch has its own async context. Enter the counters at discovery.
  const resolveSync = providers.resolvePluginWebFetchProviders;
  const resolveAsync = providers.resolvePluginWebFetchProvidersAsync;
  const providerCounts: number[] = [];
  let metrics = createPluginGenerationMetrics();
  vi.spyOn(providers, "resolvePluginWebFetchProviders").mockImplementation((params) => {
    const entries = withPluginGenerationMetrics(metrics, () => resolveSync(params));
    providerCounts.push(entries.length);
    return entries;
  });
  vi.spyOn(providers, "resolvePluginWebFetchProvidersAsync").mockImplementation(async (params) => {
    const entries = await withPluginGenerationMetrics(metrics, () => resolveAsync(params));
    providerCounts.push(entries.length);
    return entries;
  });
  const samples: Sample[] = [];
  const ready = createDeferred();
  const worker = new Worker(new URL("../../test/fixtures/web-fetch-health.mjs", import.meta.url), {
    workerData: port,
    execArgv: [],
  });
  const exited = once(worker, "exit");
  worker.on("message", (sample: Sample) => {
    samples.push(sample);
    ready.resolve();
  });
  async function measure(paths: string[]) {
    metrics = createPluginGenerationMetrics();
    const load = os.loadavg();
    const cpu = process.cpuUsage();
    const host = process.threadCpuUsage();
    const start = clock();
    const calls = paths.map(invoke);
    await Promise.allSettled(calls);
    const end = clock();
    const cpuUs = process.cpuUsage(cpu);
    const hostUs = process.threadCpuUsage(host);
    await Promise.all(calls);
    return {
      start,
      end,
      ms: end - start,
      load,
      cpuUs,
      hostUs,
      rss: process.memoryUsage.rss(),
      metrics,
    };
  }
  try {
    await withinTest(
      awaitGateBeforeSettlement(ready.promise, exited, "health probe exited before startup"),
      signal,
    );
    const cold = await measure(["cold-first", "cold-second"]);
    const coldCaptures = sync.mock.calls.filter(([dir]) => dir === root).length;
    const coldPrepares = intervals.length;
    const warm = await measure(["warm-third"]);
    worker.postMessage("stop");
    expect(await withinTest(exited, signal)).toEqual([0]);
    const overlap = samples.filter(({ start, end }) => start < cold.end && end > cold.start);
    const served = samples.filter(({ start, end }) =>
      intervals.some((window) => window.start <= start && end <= window.end),
    );
    console.log(
      JSON.stringify({
        benchmark: "web-fetch-discovery",
        mode,
        providerCounts,
        cold,
        warm,
        coldCaptures,
        intervals,
        probes: overlap.length,
        servedDuringPreparation: served.length,
        worstHealthMs: Math.max(...overlap.map(({ start, end }) => end - start)),
      }),
    );
    expect(overlap.length).toBeGreaterThan(0);
    expect(cold.metrics.packageFiles).toBeGreaterThanOrEqual(sourceFiles * cold.metrics.captures);
    expect(cold.metrics.copiedBytes).toBeGreaterThan(0);
    expect(providerCounts).toEqual([0, 0, 0]);
    expect(coldCaptures).toBe(mode === "baseline" ? 1 : 0);
    expect(coldPrepares).toBe(mode === "baseline" ? 0 : 1);
    if (mode === "candidate") {
      expect(cold.metrics.workerMs).toBeGreaterThan(0);
      expect(served.length).toBeGreaterThan(0);
    }
    expect(sync.mock.calls.filter(([dir]) => dir === root)).toHaveLength(coldCaptures);
    expect(intervals).toHaveLength(coldPrepares);
    expect(warm.metrics.captures).toBe(0);
  } finally {
    await worker.terminate();
  }
}
