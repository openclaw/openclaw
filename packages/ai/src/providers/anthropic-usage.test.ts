import { describe, expect, it } from "vitest";
import { calculateCost } from "../model-utils.js";
import type { Usage } from "../types.js";
import { createZeroUsage } from "../usage.test-support.js";
import {
  applyAnthropicFastModePricing,
  applyAnthropicMessageDeltaUsage,
  applyAnthropicMessageStartUsage,
  readAnthropicCacheWriteUsage,
  readLastAnthropicIterationUsage,
} from "./anthropic-usage.js";
import { makeProviderModel } from "./provider-model.test-support.js";

const buckets = (values?: readonly [number?, number?]) =>
  values && {
    ephemeral_5m_input_tokens: values[0],
    ephemeral_1h_input_tokens: values[1],
  };

describe("Anthropic usage", () => {
  it("keeps a valid bucket when its sibling is absent or malformed", () => {
    expect(
      readAnthropicCacheWriteUsage({
        cache_creation: {
          ephemeral_5m_input_tokens: "malformed",
          ephemeral_1h_input_tokens: 12,
        },
      }),
    ).toEqual({ cacheWrite1h: 12 });
    expect(readAnthropicCacheWriteUsage({})).toEqual({});
  });
  it("rejects a final iteration with incomplete cache usage", () => {
    expect(
      readLastAnthropicIterationUsage({
        iterations: [{ type: "message", input_tokens: 12, output_tokens: 15_104 }],
      }),
    ).toEqual({ state: "invalid" });
  });
  it("settles usage after zero placeholders when the provider never writes cache", () => {
    const usage = createZeroUsage();
    const start = applyAnthropicMessageStartUsage(usage, { input_tokens: 0, output_tokens: 0 });

    applyAnthropicMessageDeltaUsage(
      usage,
      { input_tokens: 1635, output_tokens: 2, cache_read_input_tokens: 128 },
      start,
    );

    expect(usage).toMatchObject({
      totalTokens: 1765,
      contextUsage: { state: "available", promptTokens: 1763, totalTokens: 1765 },
    });
  });
  it("carries both reported buckets through start and delta while omitted breakdowns preserve them", () => {
    const usage = createZeroUsage();
    const start = applyAnthropicMessageStartUsage(usage, {
      input_tokens: 10,
      output_tokens: 0,
      cache_creation_input_tokens: 10,
      cache_creation: buckets([6, 4]),
    });
    expect(usage).toMatchObject({ cacheWrite5m: 6, cacheWrite1h: 4 });
    applyAnthropicMessageDeltaUsage(
      usage,
      {
        cache_creation_input_tokens: 20,
        cache_creation: buckets([12, 8]),
      },
      start,
    );
    applyAnthropicMessageDeltaUsage(usage, { output_tokens: 2 }, start);
    expect(usage).toMatchObject({ cacheWrite: 20, cacheWrite5m: 12, cacheWrite1h: 8 });
    const unreported = createZeroUsage();
    applyAnthropicMessageStartUsage(unreported, { input_tokens: 10, output_tokens: 0 });
    applyAnthropicMessageDeltaUsage(unreported, { output_tokens: 2 }, undefined);
    expect(unreported).not.toHaveProperty("cacheWrite5m");
    expect(unreported).not.toHaveProperty("cacheWrite1h");
  });

  it.each([
    ["inclusive", true, { input: 66, totalTokens: 2117, promptTokens: 2114 }],
    ["disjoint", undefined, { input: 2114, totalTokens: 4165, promptTokens: 4162 }],
  ] as const)("reads %s input_tokens against cache reads", (_name, flag, expected) => {
    const model = { compat: { inputTokensIncludeCacheRead: flag } };
    const usage = createZeroUsage();
    const report = { input_tokens: 2114, cache_read_input_tokens: 2048 };
    const start = applyAnthropicMessageStartUsage(usage, { ...report, output_tokens: 0 }, model);
    expect(usage).toMatchObject({
      contextUsage: {
        state: "available",
        promptTokens: expected.promptTokens,
        totalTokens: expected.promptTokens,
      },
    });

    applyAnthropicMessageDeltaUsage(usage, { ...report, output_tokens: 3 }, start, model);

    expect(usage).toMatchObject({
      input: expected.input,
      output: 3,
      cacheRead: 2048,
      totalTokens: expected.totalTokens,
      contextUsage: {
        state: "available",
        promptTokens: expected.promptTokens,
        totalTokens: expected.totalTokens,
      },
    });
  });
  it.each([
    [undefined, 40],
    [40, 0],
    [40, 80],
  ] as const)(
    "reconciles an inclusive prompt when only the cache read changes from %s to %s",
    (initial, next) => {
      const model = { compat: { inputTokensIncludeCacheRead: true } };
      const usage = createZeroUsage();
      const start = applyAnthropicMessageStartUsage(
        usage,
        {
          input_tokens: 100,
          cache_read_input_tokens: initial,
          output_tokens: 0,
        },
        model,
      );
      applyAnthropicMessageDeltaUsage(usage, { cache_read_input_tokens: next }, start, model);
      applyAnthropicMessageDeltaUsage(usage, { output_tokens: 2 }, start, model);
      expect(usage).toMatchObject({
        input: 100 - next,
        cacheRead: next,
        cacheTelemetry: { state: "available" },
        totalTokens: 102,
        contextUsage: { state: "available", promptTokens: 100, totalTokens: 102 },
      });
    },
  );

  it("keeps an explicit aggregate and requires both lifetimes before deriving a count", () => {
    for (const aggregate of [undefined, 0, 55]) {
      const usage = createZeroUsage();
      const start = applyAnthropicMessageStartUsage(usage, {
        input_tokens: 100,
        output_tokens: 0,
        cache_read_input_tokens: 10,
        cache_creation_input_tokens: aggregate,
        cache_creation: buckets([6]),
      });
      expect(usage.cacheWrite).toBe(aggregate ?? 0);
      applyAnthropicMessageDeltaUsage(
        usage,
        { cache_creation: buckets([undefined, 4]), output_tokens: 1 },
        start,
      );
      expect(usage.cacheWrite).toBe(aggregate ?? 10);
      expect(usage.totalTokens).toBe(111 + (aggregate ?? 10));
    }
  });

  it("combines independently reported lifetime buckets only in the absence of an aggregate", () => {
    const usage = createZeroUsage();
    const start = applyAnthropicMessageStartUsage(usage, {
      input_tokens: 100,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation: buckets([6]),
    });
    applyAnthropicMessageDeltaUsage(
      usage,
      { output_tokens: 2, cache_creation: buckets([undefined, 4]) },
      start,
    );
    expect(usage).toMatchObject({
      cacheWrite: 10,
      cacheWrite5m: 6,
      cacheWrite1h: 4,
      totalTokens: 112,
      contextUsage: { state: "available", promptTokens: 110, totalTokens: 112 },
    });
    applyAnthropicMessageDeltaUsage(
      usage,
      { cache_creation_input_tokens: 0, output_tokens: 3 },
      start,
    );
    applyAnthropicMessageDeltaUsage(usage, { output_tokens: 4 }, start);
    expect(usage).toMatchObject({ cacheWrite: 0, totalTokens: 104 });
  });

  it("subtracts the last cache read when an inclusive delta omits it", () => {
    const usage = createZeroUsage();
    const inclusive = { compat: { inputTokensIncludeCacheRead: true } };
    const start = applyAnthropicMessageStartUsage(
      usage,
      { input_tokens: 2114, output_tokens: 0, cache_read_input_tokens: 2048 },
      inclusive,
    );

    applyAnthropicMessageDeltaUsage(
      usage,
      { input_tokens: 2114, output_tokens: 3 },
      start,
      inclusive,
    );

    expect(usage).toMatchObject({
      input: 66,
      cacheRead: 2048,
      contextUsage: { state: "available", promptTokens: 2114, totalTokens: 2117 },
    });
  });

  describe("cache read presence", () => {
    const zeroUsage = (): Usage => createZeroUsage();
    const start = (cacheRead?: unknown) => ({
      input_tokens: 6050,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      ...(cacheRead === undefined ? {} : { cache_read_input_tokens: cacheRead }),
    });

    it.each<[string, unknown]>([
      ["omitted", undefined],
      ["null", null],
      ["negative", -1],
      ["non-numeric", "6000"],
      ["non-finite", Number.POSITIVE_INFINITY],
      ["NaN", Number.NaN],
    ])("leaves an %s read unmeasured through an output-only delta", (_label, read) => {
      const usage = zeroUsage();
      const prompt = applyAnthropicMessageStartUsage(usage, start(read));
      expect(usage.cacheTelemetry).toEqual({ state: "unavailable" });
      applyAnthropicMessageDeltaUsage(usage, { output_tokens: 8 }, prompt);
      expect(usage).toMatchObject({
        input: 6050,
        cacheRead: 0,
        cacheWrite: 0,
        output: 8,
        totalTokens: 6058,
        cacheTelemetry: { state: "unavailable" },
      });
    });

    it.each([0, 6000])(
      "keeps a valid start read of %s measured through an output-only delta",
      (read) => {
        const usage = zeroUsage();
        const prompt = applyAnthropicMessageStartUsage(usage, start(read));
        applyAnthropicMessageDeltaUsage(usage, { output_tokens: 8 }, prompt);
        expect(usage.cacheTelemetry).toEqual({ state: "available" });
        expect(usage).toMatchObject({ cacheRead: read, input: 6050, output: 8 });
      },
    );

    it("keeps a valid start read measured when the delta repeats it malformed", () => {
      const usage = zeroUsage();
      const prompt = applyAnthropicMessageStartUsage(usage, start(0));
      applyAnthropicMessageDeltaUsage(
        usage,
        { output_tokens: 8, cache_read_input_tokens: "x" },
        prompt,
      );
      expect(usage.cacheTelemetry).toEqual({ state: "available" });
      expect(usage.cacheRead).toBe(0);
    });

    it("measures a read reported only by the delta", () => {
      const usage = zeroUsage();
      const prompt = applyAnthropicMessageStartUsage(usage, start());
      expect(usage.cacheTelemetry).toEqual({ state: "unavailable" });
      applyAnthropicMessageDeltaUsage(
        usage,
        { output_tokens: 8, cache_read_input_tokens: 0 },
        prompt,
      );
      expect(usage.cacheTelemetry).toEqual({ state: "available" });
      expect(usage).toMatchObject({ cacheRead: 0, input: 6050, output: 8 });
    });

    it("leaves a delta-only stream without a read unmeasured", () => {
      const usage = zeroUsage();
      applyAnthropicMessageDeltaUsage(usage, { input_tokens: 50, output_tokens: 8 }, undefined);
      expect(usage.cacheTelemetry).toEqual({ state: "unavailable" });
      const measured = zeroUsage();
      applyAnthropicMessageDeltaUsage(
        measured,
        { input_tokens: 50, output_tokens: 8, cache_read_input_tokens: 6000 },
        undefined,
      );
      expect(measured.cacheTelemetry).toEqual({ state: "available" });
      expect(measured.cacheRead).toBe(6000);
    });

    it("keeps a valid read measured when the delta omits output", () => {
      const usage = zeroUsage();
      const prompt = applyAnthropicMessageStartUsage(usage, start(6000));
      applyAnthropicMessageDeltaUsage(usage, { input_tokens: 50 }, prompt);
      expect(usage.cacheTelemetry).toEqual({ state: "available" });
      expect(usage.cacheRead).toBe(6000);
    });

    const iteration = {
      input_tokens: 50,
      output_tokens: 8,
      cache_read_input_tokens: 6000,
      cache_creation_input_tokens: 0,
    };
    it.each<[string, unknown]>([
      ["valid", [iteration]],
      ["non-array", { iteration }],
      ["empty", []],
      ["invalid entry", [{ type: "message", input_tokens: 12 }]],
    ])(
      "leaves cumulative cache counts beside %s iterations without telemetry",
      (_label, iterations) => {
        for (const where of ["start", "delta"] as const) {
          const usage = zeroUsage();
          const prompt = applyAnthropicMessageStartUsage(usage, {
            ...start(6000),
            ...(where === "start" ? { iterations } : {}),
          });
          applyAnthropicMessageDeltaUsage(
            usage,
            { output_tokens: 8, ...(where === "delta" ? { iterations } : {}) },
            prompt,
          );
          expect(usage).not.toHaveProperty("cacheTelemetry");
          expect(usage.cacheRead).toBe(6000);
        }
      },
    );

    it.each([
      ["measured zero", 0, 70],
      ["omitted", undefined, 58],
      ["null", null, 58],
      ["invalid", -1, 58],
    ] as const)(
      "distinguishes %s from a defaulted zero in a split iteration",
      (_, read, expected) => {
        const usage = zeroUsage();
        const single = { ...iteration, cache_read_input_tokens: 0 };
        const prompt = applyAnthropicMessageStartUsage(usage, {
          input_tokens: 50,
          cache_creation_input_tokens: 0,
          ...(read === undefined ? {} : { cache_read_input_tokens: read }),
        });
        applyAnthropicMessageDeltaUsage(usage, { output_tokens: 8, iterations: [single] }, prompt);
        applyAnthropicMessageDeltaUsage(usage, { output_tokens: 20 }, prompt);
        expect(usage.contextUsage).toEqual({
          state: "available",
          promptTokens: 50,
          totalTokens: expected,
        });
        expect(usage.totalTokens).toBe(70);
      },
    );

    it.each([
      { input_tokens: 51 },
      { cache_read_input_tokens: 0 },
      { cache_creation_input_tokens: 1 },
      { input_tokens: -1 },
    ])("rejects stale split iteration evidence after %j until a fresh replacement", (change) => {
      const usage = zeroUsage();
      const prompt = applyAnthropicMessageStartUsage(usage, iteration);
      const delta = (report: Parameters<typeof applyAnthropicMessageDeltaUsage>[1]) =>
        applyAnthropicMessageDeltaUsage(usage, report, prompt);
      delta(change);
      delta({ iterations: [iteration] });
      delta({ output_tokens: 20 });
      expect(usage.contextUsage).toMatchObject({ totalTokens: 6058 });
      delta(iteration);
      delta({ iterations: [iteration] });
      delta({ output_tokens: 20 });
      expect(usage.contextUsage).toMatchObject({ totalTokens: 6070 });
    });

    it("waits for missing prompt evidence and freezes attribution on a conflicting update", () => {
      const usage = zeroUsage();
      const prompt = applyAnthropicMessageStartUsage(usage, {
        input_tokens: 50,
        output_tokens: 8,
        iterations: [iteration],
      });
      const delta = (report: Parameters<typeof applyAnthropicMessageDeltaUsage>[1]) =>
        applyAnthropicMessageDeltaUsage(usage, report, prompt);
      delta({ cache_read_input_tokens: 6000 });
      delta({ cache_creation_input_tokens: 0 });
      delta({ output_tokens: 20 });
      expect(usage.contextUsage).toMatchObject({ totalTokens: 6070 });
      delta({ cache_read_input_tokens: "invalid" });
      delta({ cache_read_input_tokens: 6000, output_tokens: 30 });
      expect(usage.contextUsage).toMatchObject({ totalTokens: 6070 });
      expect(usage).toMatchObject({ totalTokens: 6080, cacheRead: 6000 });
    });

    it("replaces output attribution whenever explicit iterations change", () => {
      const usage = zeroUsage();
      const prompt = applyAnthropicMessageStartUsage(usage, {
        ...iteration,
        iterations: [iteration],
      });
      for (const iterations of [[], [iteration, iteration], [iteration]]) {
        applyAnthropicMessageDeltaUsage(usage, { ...iteration, iterations }, prompt);
        applyAnthropicMessageDeltaUsage(usage, { output_tokens: 20 }, prompt);
        expect(usage.contextUsage).toEqual(
          iterations.length
            ? {
                state: "available",
                promptTokens: 6050,
                totalTokens: iterations.length === 1 ? 6070 : 6058,
              }
            : { state: "unavailable" },
        );
        expect(usage).not.toHaveProperty("cacheTelemetry");
        expect(usage).toMatchObject({ cacheRead: 6000, output: 20, totalTokens: 6070 });
      }
    });

    it.each([
      { input_tokens: undefined },
      { output_tokens: undefined },
      { output_tokens: 12 },
      { cache_creation_input_tokens: undefined },
      { cache_read_input_tokens: undefined },
      { input_tokens: 51 },
      { input_tokens: 6050, cache_read_input_tokens: 0 },
    ])(
      "does not attribute cumulative output with conflicting or missing counts %j",
      (overrides) => {
        const usage = zeroUsage();
        const prompt = applyAnthropicMessageStartUsage(usage, {
          ...iteration,
          ...overrides,
          iterations: [iteration],
        });
        applyAnthropicMessageDeltaUsage(usage, { output_tokens: 20 }, prompt);
        expect(usage.contextUsage).toEqual({
          state: "available",
          promptTokens: 6050,
          totalTokens: 6058,
        });
      },
    );

    it("normalizes inclusive input and stops attributing output after a prompt change", () => {
      const usage = zeroUsage();
      const model = { compat: { inputTokensIncludeCacheRead: true } };
      const inclusive = { ...iteration, input_tokens: 6050 };
      const prompt = applyAnthropicMessageStartUsage(
        usage,
        { ...inclusive, iterations: [inclusive] },
        model,
      );
      for (const delta of [
        undefined,
        {},
        { output_tokens: -1 },
        { output_tokens: 20 },
        { output_tokens: 10 },
        { output_tokens: 15 },
        { input_tokens: 6051 },
        { output_tokens: 30 },
      ]) {
        applyAnthropicMessageDeltaUsage(usage, delta, prompt, model);
      }
      expect(usage.contextUsage).toEqual({
        state: "available",
        promptTokens: 6050,
        totalTokens: 6070,
      });
      expect(usage).toMatchObject({ input: 51, output: 30, totalTokens: 6081 });
    });

    it("leaves a stream with iterations but no read unmeasured", () => {
      const usage = zeroUsage();
      const prompt = applyAnthropicMessageStartUsage(usage, start());
      applyAnthropicMessageDeltaUsage(usage, { output_tokens: 8, iterations: [iteration] }, prompt);
      expect(usage.cacheTelemetry).toEqual({ state: "unavailable" });
    });

    it("keeps billed buckets unchanged when the read is unmeasured", () => {
      const omitted = zeroUsage();
      const explicit = zeroUsage();
      for (const [usage, read] of [
        [omitted, undefined],
        [explicit, 0],
      ] as const) {
        const prompt = applyAnthropicMessageStartUsage(usage, {
          ...start(read),
          input_tokens: 50,
          cache_creation_input_tokens: 6000,
        });
        applyAnthropicMessageDeltaUsage(usage, { output_tokens: 8 }, prompt);
      }
      const { cacheTelemetry: omittedMarker, ...omittedBuckets } = omitted;
      const { cacheTelemetry: explicitMarker, ...explicitBuckets } = explicit;
      expect(omittedBuckets).toEqual(explicitBuckets);
      expect(omittedMarker).toEqual({ state: "unavailable" });
      expect(explicitMarker).toEqual({ state: "available" });
    });
  });

  it("preserves unpriced cost coverage when scaling Anthropic fast-mode pricing", () => {
    const cost = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 0 };
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const model = makeProviderModel("anthropic-messages", "anthropic", "claude-opus-5", {
      cost: {
        ...cost,
        unpriced: ["cacheWrite"],
        tieredPricing: [
          { range: [0, 200_000], ...cost },
          { range: [200_000, Infinity], ...cost, input: 10 },
        ],
      },
    });
    const fast = applyAnthropicFastModePricing(model);
    expect(fast.cost.unpriced).toEqual(["cacheWrite"]);
    expect(fast.cost.unpriced).not.toBe(model.cost.unpriced);
    const usage: Usage = { ...createZeroUsage(), input: 1_000, cacheRead: 250_000 };
    Object.assign(usage, { cacheWrite: 20_000, cacheWrite1h: 5_000 });
    const partial = calculateCost(fast, usage);
    expect([partial.cacheWrite, partial.total, partial.status]).toEqual([0, 0.27, "partial"]);
    const all = applyAnthropicFastModePricing({
      ...model,
      cost: { ...zero, unpriced: ["input", "output", "cacheRead", "cacheWrite"] },
    });
    const unavailable = calculateCost(all, { ...createZeroUsage(), input: 1_000 });
    expect([unavailable.total, unavailable.status]).toEqual([0, "unavailable"]);
    const empty = applyAnthropicFastModePricing({ ...model, cost: { ...cost, unpriced: [] } });
    expect(empty.cost).not.toHaveProperty("unpriced");
  });
});
