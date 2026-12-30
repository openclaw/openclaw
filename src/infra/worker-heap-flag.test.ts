import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const factoryUrl = new URL("./worker-cpu.ts", import.meta.url).href;
const preload = fileURLToPath(new URL("../../scripts/tsx.mjs", import.meta.url));
const probe = `
  import { getHeapStatistics } from "node:v8";
  import { once } from "node:events";
  const before = getHeapStatistics().heap_size_limit;
  const { createCpuTrackedWorker } = await import(${JSON.stringify(factoryUrl)});
  const worker = createCpuTrackedWorker(
    'require("node:worker_threads").parentPort.postMessage(require("node:v8").getHeapStatistics().heap_size_limit)',
    { eval: true, execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 128 } },
  );
  const [limit] = await once(worker, "message");
  await worker.terminate();
  console.log([before, getHeapStatistics().heap_size_limit, limit].join(","));
`;

function measure(flags: string[], nodeOptions = "") {
  return execFileSync(
    process.execPath,
    [...flags, "--import", preload, "--input-type=module", "-e", probe],
    {
      env: { ...process.env, NODE_OPTIONS: nodeOptions },
      encoding: "utf8",
    },
  )
    .trim()
    .split(",")
    .map(Number);
}

describe.skipIf(Boolean(process.versions.bun))("worker heap limits", () => {
  it.each([
    ["argv", ["--max-old-space-size=1024"], ""],
    ["environment", [], "--max-old-space-size=1024"],
    ["total heap", ["--max-heap-size=1024"], ""],
    ["percentage", ["--max-old-space-size-percentage=50"], ""],
    ["underscore spelling", ["--max_old_space_size=1024"], ""],
  ])(
    "enforces worker limits with %s while preserving the main heap",
    (_name, flags, nodeOptions) => {
      const [before, after, worker] = measure(flags, nodeOptions);
      expect(after).toBe(before);
      expect(worker).toBeGreaterThanOrEqual(128 * 1024 * 1024);
      expect(worker).toBeLessThan(512 * 1024 * 1024);
    },
  );

  it.each([
    "--freeze-flags-after-init",
    "--abort-on-contradictory-flags",
    "--exit-on-contradictory-flags",
  ])("keeps the process alive with %s", (flag) => {
    const [before, after, worker] = measure(["--max-old-space-size=1024", flag]);
    expect(after).toBe(before);
    expect(worker).toBe(before);
  });
});

const budgetUrl = new URL("./worker-memory-budget.ts", import.meta.url).href;
const youngProbe = `
  import { once } from "node:events";
  const { createCpuTrackedWorker } = await import(${JSON.stringify(factoryUrl)});
  const { initializeWorkerMemoryBudget } = await import(${JSON.stringify(budgetUrl)});
  const source = \`
    const { getHeapSpaceStatistics } = require("node:v8");
    let peak = 0;
    for (let round = 0; round < 40; round++) {
      const items = [];
      for (let index = 0; index < 100000; index++) items.push({ index, text: "x" + index });
      peak = Math.max(peak, getHeapSpaceStatistics().find((s) => s.space_name === "new_space").space_size);
    }
    require("node:worker_threads").parentPort.postMessage(peak);
  \`;
  const sizes = [];
  for (const profile of ["lean", "standard"]) {
    initializeWorkerMemoryBudget(
      { configured: profile, profile, reason: "explicit", memoryLimitBytes: 2 ** 31, memoryLimitSource: "host", cpus: 4 },
      undefined,
    );
    const worker = createCpuTrackedWorker(source, { eval: true, execArgv: [], env: {} });
    sizes.push((await once(worker, "message"))[0]);
    await worker.terminate();
  }
  console.log(sizes.join(","));
`;

describe.skipIf(Boolean(process.versions.bun))("lean worker young generation", () => {
  const run = (flags: string[]) =>
    execFileSync(
      process.execPath,
      [...flags, "--import", preload, "--input-type=module", "-e", youngProbe],
      { env: { ...process.env, NODE_OPTIONS: "" }, encoding: "utf8" },
    )
      .trim()
      .split(",")
      .map(Number);
  const BOUNDED = 12 * 1024 * 1024;

  it("bounds workers started under lean and restores the default for standard", () => {
    const [lean, standard] = run([]);
    expect(lean).toBeLessThan(BOUNDED);
    expect(standard).toBeGreaterThan(BOUNDED);
  });

  it("leaves an operator's semi-space size in place", () => {
    const [lean, standard] = run(["--max-semi-space-size=16"]);
    expect(lean).toBeGreaterThan(BOUNDED);
    expect(standard).toBeGreaterThan(BOUNDED);
  });
});

it.skipIf(Boolean(process.versions.bun) || !/^(?:13|14)\.6\./u.test(process.versions.v8))(
  "collects the small heap less often during temporary Buffer allocations",
  () => {
    const owner = new URL("../../worker-heap-flag.mjs", import.meta.url).href;
    const source = `
      import { PerformanceObserver, constants } from "node:perf_hooks";
      import { setImmediate } from "node:timers/promises";
      import { enableGatewayExternalMemoryAccounting } from ${JSON.stringify(owner)};
      if (process.argv[1] === "enabled") enableGatewayExternalMemoryAccounting();
      const live = new Array(8 * 1024 * 1024).fill(1);
      globalThis.gc();
      let major = 0;
      let external = 0;
      const observer = new PerformanceObserver((list) => {
        for (const { detail } of list.getEntries()) {
          if (detail.kind !== constants.NODE_PERFORMANCE_GC_MAJOR) continue;
          major++;
          if (detail.flags & constants.NODE_PERFORMANCE_GC_FLAGS_ALL_EXTERNAL_MEMORY) external++;
        }
      });
      observer.observe({ entryTypes: ["gc"] });
      const ring = new Array(256);
      for (let index = 0; index < 4096; index++) {
        ring[index % ring.length] = Buffer.allocUnsafeSlow(64 * 1024);
        if (index % 64 === 63) await setImmediate();
      }
      await setImmediate();
      await setImmediate();
      observer.disconnect();
      console.log(JSON.stringify({ major, external, live: live.length }));
    `;
    const count = (mode: string, flags: string[] = []): { major: number; external: number } =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [
            "--expose-gc",
            "--no-incremental-marking",
            "--max-old-space-size=1024",
            ...flags,
            "--input-type=module",
            "-e",
            source,
            mode,
          ],
          { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" }, timeout: 10_000 },
        ),
      );
    const baseline = count("baseline");
    const candidate = count("enabled");
    expect(baseline.external).toBeGreaterThan(0);
    expect(candidate.external).toBe(0);
    expect(candidate.major).toBeLessThan(baseline.major);
    expect(
      count("enabled", ["-no-external-memory-accounted-in-global-limit"]).external,
    ).toBeGreaterThan(0);
    expect(count("enabled", ["-freeze-flags-after-init"]).external).toBeGreaterThan(0);
  },
);
