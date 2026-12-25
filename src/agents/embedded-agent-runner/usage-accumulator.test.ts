import { describe, expect, it } from "vitest";
import {
  buildRunToolSummary,
  createUsageAccumulator,
  mergeAttemptRunStatsIntoAccumulator,
  mergeAttemptToolSummaryIntoAccumulator,
  mergeUsageIntoAccumulator,
  toNormalizedUsage,
} from "./usage-accumulator.js";

type UsageInput = NonNullable<Parameters<typeof mergeUsageIntoAccumulator>[1]>;
const ZERO_USAGE = { input: 0, output: 0, total: 0 };
const FIRST_USAGE: UsageInput = {
  input: 100,
  output: 50,
  reasoningTokens: 12,
  cacheRead: 80_000,
  cacheWrite: 5_000,
  cacheWrite1h: 3_000,
  cacheWrite5m: 2_000,
  total: 85_150,
};
const FINAL_USAGE: UsageInput = {
  input: 150,
  output: 40,
  reasoningTokens: 7,
  cacheRead: 84_000,
  cacheWrite: 0,
  total: 84_190,
};
function createAccumulatorWithUsage(...usages: (UsageInput | undefined)[]) {
  const acc = createUsageAccumulator();
  for (const usage of usages) {
    mergeUsageIntoAccumulator(acc, usage);
  }
  return acc;
}
function normalizedAttempt(...usages: (UsageInput | undefined)[]) {
  return toNormalizedUsage(createAccumulatorWithUsage(...usages));
}

describe("usage-accumulator", () => {
  it("distinguishes unreported reads from explicit zero across calls and attempts", () => {
    const buckets = { input: 40, output: 20, cacheRead: 0, cacheWrite: 60 };
    const missing: UsageInput = { ...buckets, cacheTelemetry: { state: "unavailable" } };
    const measured: UsageInput = { ...buckets, cacheTelemetry: { state: "available" } };
    expect(normalizedAttempt(normalizedAttempt(measured, measured))).toMatchObject({
      cacheRead: 0,
      cacheTelemetry: { state: "available" },
    });
    for (const calls of [
      [missing, measured],
      [measured, missing],
    ]) {
      const run = normalizedAttempt(...calls.map((call) => normalizedAttempt(call)));
      expect(run).toMatchObject({
        input: 80,
        output: 40,
        cacheRead: 0,
        cacheWrite: 120,
        total: 240,
        cacheUnmeasuredInput: 100,
        cacheTelemetry: { state: "unavailable" },
      });
    }
    for (const other of [measured, missing]) {
      for (const calls of [
        [other, buckets],
        [buckets, other],
      ]) {
        expect(normalizedAttempt(...calls)?.cacheTelemetry).toEqual(
          other === missing ? missing.cacheTelemetry : undefined,
        );
      }
    }
  });

  it.each([0, 30])("preserves the unmeasured share across retries with %i reads", (cacheRead) => {
    const gap = { input: 40, output: 2, cacheWrite: 60 };
    const measured = { input: 10, cacheRead, output: 2 };
    for (const calls of [
      [gap, measured],
      [measured, gap],
    ]) {
      const run = normalizedAttempt(...calls);
      expect(normalizedAttempt(run, measured)).toMatchObject({
        input: 60,
        cacheRead: cacheRead * 2,
        cacheWrite: 60,
        cacheUnmeasuredInput: 100,
        total: 126 + cacheRead * 2,
      });
    }
  });

  it.each([0, 25])("keeps a measured read of %i across attempts without a prompt", (cacheRead) => {
    const empty: UsageInput = {
      ...ZERO_USAGE,
      cacheRead: 0,
      cacheWrite: 0,
      usageReport: { state: "available" },
      cacheTelemetry: { state: "unavailable" },
    };
    const measured: UsageInput = {
      input: 90 - cacheRead,
      output: 20,
      cacheRead,
      cacheWrite: 10,
      cacheTelemetry: { state: "available" },
    };
    expect(normalizedAttempt(empty)).toMatchObject(empty);
    const implicit = { ...measured, cacheTelemetry: undefined };
    expect(normalizedAttempt(empty, implicit)?.cacheTelemetry).toBeUndefined();
    expect(normalizedAttempt(implicit, empty)?.cacheTelemetry).toBeUndefined();
    for (const other of [empty, { ...empty, output: 3, total: 3 }]) {
      for (const pair of [
        [other, measured],
        [measured, other],
      ]) {
        const calls = normalizedAttempt(...pair);
        const attempts = normalizedAttempt(...pair.map((entry) => normalizedAttempt(entry)));
        for (const run of [calls, attempts, normalizedAttempt(calls)]) {
          expect(run).toMatchObject({
            input: 90 - cacheRead,
            output: 20 + (other.output ?? 0),
            cacheRead,
            cacheWrite: 10,
            total: 120 + (other.output ?? 0),
            cacheTelemetry: { state: "available" },
          });
          expect(run).not.toHaveProperty("cacheUnmeasuredInput");
        }
      }
    }
  });

  it("preserves complete zero accounting without a price across attempts", () => {
    const zero: UsageInput = { ...ZERO_USAGE, usageReport: { state: "available" } };
    expect(normalizedAttempt(normalizedAttempt(zero))).toEqual({
      input: 0,
      output: 0,
      total: 0,
      usageReport: { state: "available" },
    });
  });

  it("does not present completed calls as a complete run total after an interrupted call", () => {
    expect(
      normalizedAttempt(FIRST_USAGE, { usageReport: { state: "unavailable" } }, FINAL_USAGE),
    ).toEqual({
      usageReport: { state: "unavailable" },
      contextUsage: { state: "unavailable" },
    });
  });

  it("accumulates usage and both TTL buckets across calls, attempts and run totals", () => {
    const attempt = normalizedAttempt(FIRST_USAGE, {
      input: 120,
      output: 30,
      cacheRead: 82_000,
      cacheWrite: 10,
      cacheWrite1h: 4,
      cacheWrite5m: 6,
      total: 82_160,
    });
    const run = normalizedAttempt(attempt, {
      ...FINAL_USAGE,
      cacheWrite: 5,
      cacheWrite5m: 5,
      total: 84_195,
    });
    expect(run).toMatchObject({
      input: 370,
      output: 120,
      reasoningTokens: 19,
      cacheRead: 246_000,
      cacheWrite: 5_015,
      cacheWrite1h: 3_004,
      cacheWrite5m: 2_011,
      total: 251_505,
    });
  });

  it("carries complete costs across attempts without claiming provider provenance", () => {
    const run = createAccumulatorWithUsage(
      normalizedAttempt({ input: 150_000, cost: { total: 0.125, totalOrigin: "provider-billed" } }),
      normalizedAttempt({ input: 150_000, cost: { total: 0.5 } }),
    );
    expect(toNormalizedUsage(run)?.cost).toEqual({ total: 0.625 });
    mergeUsageIntoAccumulator(run, { input: 1 });
    expect(toNormalizedUsage(run)?.cost).toBeUndefined();
    mergeUsageIntoAccumulator(run, { input: 1, cost: { total: 0.25 } });
    expect(toNormalizedUsage(run)?.cost).toBeUndefined();
  });

  it.each([
    { known: { total: 0.5 }, expected: { cost: { total: 0.5 }, costStatus: "partial" } },
    { known: { total: 0 }, expected: { costStatus: "unavailable" } },
  ])("keeps a known $known.total beside a call without a price", ({ known, expected }) => {
    const priced: UsageInput = { input: 10, cost: known, costStatus: "complete" };
    const unpriced: UsageInput = { input: 5, costStatus: "unavailable" };
    for (const calls of [
      [priced, unpriced],
      [unpriced, priced],
    ]) {
      const run = normalizedAttempt(...calls.map((call) => normalizedAttempt(call)));
      expect(run).toMatchObject({ input: 15, ...expected });
      expect(run?.cost).toEqual("cost" in expected ? expected.cost : undefined);
    }
    // A call that reports nothing about its price still makes the subtotal unusable.
    expect(normalizedAttempt(priced, unpriced, { input: 1 })).toMatchObject({
      input: 16,
      costStatus: "unavailable",
    });
  });

  it("preserves billed-zero provenance only while every contribution is billed", () => {
    const attempt = normalizedAttempt({
      input: 100,
      cost: { total: 0, totalOrigin: "provider-billed" },
    });
    const run = createAccumulatorWithUsage(attempt);
    expect(toNormalizedUsage(run)?.cost).toEqual({ total: 0, totalOrigin: "provider-billed" });
    mergeUsageIntoAccumulator(run, { input: 100, cost: { total: 0 } });
    expect(toNormalizedUsage(run)?.cost).toEqual({ total: 0 });
    mergeUsageIntoAccumulator(run, attempt);
    expect(toNormalizedUsage(run)?.cost).toEqual({ total: 0 });
  });

  it("ignores undefined or zero-only usage", () => {
    expect(
      createAccumulatorWithUsage(undefined, { ...ZERO_USAGE, cacheRead: 0, cacheWrite: 0 }),
    ).toEqual(createUsageAccumulator());
  });

  it("accumulates turns and bridge calls across retry/fallback attempts", () => {
    const acc = createUsageAccumulator();
    mergeAttemptRunStatsIntoAccumulator(acc, { assistantTurns: 1 });
    expect(acc.assistantTurns).toBe(1);
    expect(acc.bridgeCalls).toBeUndefined();
    mergeAttemptRunStatsIntoAccumulator(acc, {
      assistantTurns: 2,
      bridgeCalls: { search: 1, describe: 2, call: 3 },
    });
    mergeAttemptRunStatsIntoAccumulator(acc, {
      assistantTurns: 1,
      bridgeCalls: { search: 0, describe: 1, call: 4 },
    });
    expect(acc.assistantTurns).toBe(4);
    expect(acc.bridgeCalls).toEqual({ search: 1, describe: 3, call: 7 });
  });

  it("accumulates tool terminals across retries and retains only the terminal error", () => {
    const acc = createUsageAccumulator();
    mergeAttemptToolSummaryIntoAccumulator(acc, {
      calls: 2,
      tools: ["read", "exec"],
      failures: 1,
      unresolvedError: { toolName: "exec" },
    });
    const terminal = {
      calls: 3,
      tools: ["exec", " edit ", "read"],
      failures: 2,
      unresolvedError: { toolName: "edit" },
    };
    mergeAttemptToolSummaryIntoAccumulator(acc, terminal);

    const accumulated = acc.toolSummary;
    mergeAttemptToolSummaryIntoAccumulator(acc, undefined);
    expect(acc.toolSummary).toBe(accumulated);

    const totals = { calls: 5, tools: ["read", "exec", "edit"], failures: 3 };
    expect(acc.toolSummary).toStrictEqual(totals);
    expect(buildRunToolSummary(acc, undefined)).toStrictEqual(totals);
    expect(buildRunToolSummary(acc, terminal)).toStrictEqual({
      ...totals,
      unresolvedError: { toolName: "edit" },
    });
    const terminalWithoutError = { ...terminal, unresolvedError: undefined };
    expect(buildRunToolSummary(acc, terminalWithoutError)).toStrictEqual(totals);
  });

  it("returns the terminal summary unchanged when no tools have been accumulated", () => {
    const acc = createUsageAccumulator();
    const terminal = { calls: 1, tools: ["read"] };
    mergeAttemptToolSummaryIntoAccumulator(acc, undefined);
    expect(acc).not.toHaveProperty("toolSummary");
    expect(buildRunToolSummary(acc, terminal)).toBe(terminal);
    expect(buildRunToolSummary(acc, undefined)).toBeUndefined();
  });

  it("preserves reported zero cache counters across attempt and run totals", () => {
    expect(
      normalizedAttempt(normalizedAttempt({ input: 100, cacheRead: 0, cacheWrite: 0 })),
    ).toMatchObject({
      input: 100,
      cacheRead: 0,
      cacheWrite: 0,
      total: 100,
    });
    expect(normalizedAttempt({ input: 100 })).toMatchObject({
      cacheRead: undefined,
      cacheWrite: undefined,
    });
  });

  it.each(["cacheWrite1h", "cacheWrite5m"] as const)(
    "preserves a reported zero %s across attempt and run totals without inventing its sibling",
    (bucket) => {
      const attempt = normalizedAttempt({ input: 100, cacheWrite: 10, [bucket]: 0 });
      const normalized = normalizedAttempt(attempt, { input: 50 });
      expect(normalized).toMatchObject({ input: 150, cacheWrite: 10, [bucket]: 0 });
      const sibling = bucket === "cacheWrite1h" ? "cacheWrite5m" : "cacheWrite1h";
      expect(normalized).not.toHaveProperty(sibling);
    },
  );
});
