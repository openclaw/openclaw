import { describe, expect, it } from "vitest";
import {
  compareRootPair,
  compareRootResources,
  rootResourceSnapshot,
  summarizeRootPairs,
} from "../../scripts/perf/ci-sdk-root-pairs.mjs";

function sample(value: number) {
  const metrics = {
    wallSeconds: value,
    cpuSeconds: value,
    hostActiveCpuSeconds: value,
    maxProcessRssBytes: value,
    sampledFamilyRssBytes: value,
    node: "v24.24.0",
    platform: "linux",
    arch: "x64",
    cpus: 4,
    memoryCapacityBytes: 8 * 1024 ** 3,
    lockSha256: "fixture-lock",
  };
  return { cold: { ...metrics }, warm: { ...metrics } };
}

describe("SDK root preparation pairs", () => {
  it("stops at a 20 percent regression in either cohort", () => {
    const baseline = sample(100);
    const candidate = sample(99);
    candidate.warm.sampledFamilyRssBytes = 120;
    expect(() => compareRootPair(baseline, candidate)).toThrow(
      "20% regression stop: warm sampledFamilyRssBytes",
    );
  });

  it("rejects different resource envelopes even when timing improves", () => {
    const candidate = sample(50);
    candidate.cold.cpus = 8;
    expect(() => compareRootPair(sample(100), candidate)).toThrow("resources or toolchain");
  });

  it("keeps available memory as telemetry rather than a fixed capacity", () => {
    const candidate = sample(90);
    Object.assign(candidate.cold, { memoryLimitBytes: 1234 });
    expect(() => compareRootPair(sample(100), candidate)).not.toThrow();
  });

  it("requires five pairs and preserves a smaller median regression", () => {
    const pair = { baseline: sample(100), candidate: sample(105) };
    expect(summarizeRootPairs(Array.from({ length: 5 }, () => pair)).qualified).toBe(false);
    expect(summarizeRootPairs([{ baseline: sample(100), candidate: sample(90) }]).qualified).toBe(
      false,
    );
  });

  it("keeps the worst sample in the five-pair p95", () => {
    const pairs = [80, 80, 80, 80, 119].map((value) => ({
      baseline: sample(100),
      candidate: sample(value),
    }));
    const report = summarizeRootPairs(pairs);
    expect(report.summary.cold.wallSeconds.candidate).toEqual({
      median: 80,
      p95: 119,
      min: 80,
      max: 119,
    });
    expect(report.qualified).toBe(false);
  });

  it("requires external source verification even when all five pairs improve", () => {
    const report = summarizeRootPairs(
      Array.from({ length: 5 }, () => ({ baseline: sample(100), candidate: sample(90) })),
    );
    expect(report.metricsHold).toBe(true);
    expect(report.qualified).toBe(false);
  });

  it("rejects a two-CPU quota behind a four-CPU affinity mask", () => {
    expect(() =>
      rootResourceSnapshot([
        {
          directory: "/fixture",
          counters: {
            "cpu.max": "200000 100000",
            "memory.max": "max",
            "memory.events": "oom 0\noom_kill 0",
          },
        },
      ]),
    ).toThrow("below four CPUs");
  });

  it("accepts a host root without controller limits but rejects OOM changes", () => {
    const before = rootResourceSnapshot([
      {
        directory: "/fixture/workload",
        counters: {
          "cpu.max": "max 100000",
          "memory.max": "8589934592",
          "memory.events": "oom 0\noom_kill 0",
        },
      },
      {
        directory: "/fixture",
        counters: { "cpu.max": null, "memory.max": null, "memory.events": null },
      },
    ]);
    const after = structuredClone(before);
    Object.assign(after[0]!.events, { oom_kill: 1 });
    expect(() => compareRootResources(before, after)).toThrow("OOM counters changed");
  });
});
