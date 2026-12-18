import { describe, expect, it } from "vitest";
import { compareRootPair, summarizeRootPairs } from "../../scripts/perf/ci-sdk-root-pairs.mjs";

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
});
