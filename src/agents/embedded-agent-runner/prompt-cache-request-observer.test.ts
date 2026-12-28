import { hash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  applyAnthropicMessageDeltaUsage,
  applyAnthropicMessageStartUsage,
} from "@openclaw/ai/internal/anthropic";
import { mapResponsesTerminalUsage } from "@openclaw/ai/internal/openai";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "@openclaw/ai/internal/shared";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runNodeScript } from "../../../test/helpers/run-node-script.js";
import { latestRunCacheHitRate } from "../../shared/prompt-cache-hit-rate.js";
import { restoreMocksAndEnvs } from "../../test-utils/mock-cleanup.js";
import { createZeroUsageFixture } from "../test-helpers/usage-fixtures.js";
import { deriveSessionTotalTokens, normalizeUsage } from "../usage.js";
import {
  declarePromptHistoryRewrite,
  declarePromptSystemPromptRebuild,
  declarePromptToolPin,
} from "./prompt-cache-observability.js";
import {
  createPromptCacheRequestObserver,
  shouldWarnPromptCacheDrop,
} from "./prompt-cache-request-observer.js";
import { prepareProviderPrompt } from "./provider-prompt-serialization.js";

let testScope = 0;
let currentTestScope = "";
const model = { provider: "openai", id: "test-model", api: "openai-responses" } as const;

function createObserver(
  sessionId: string,
  onObservation: Parameters<typeof createPromptCacheRequestObserver>[1] = () => {},
  promptCacheKey?: string,
) {
  return createPromptCacheRequestObserver(
    { sessionId, promptCacheKey, streamStrategy: "test" },
    onObservation,
  );
}

type Observer = ReturnType<typeof createObserver>;
const requestContext = (observer: Observer, systemPrompt = "original system") =>
  observer.onModelRequest(model, { systemPrompt, messages: [] });

const requestWithTools = (observer: Observer, systemPrompt: string, toolNames: string[]) =>
  observer.onModelRequest(model, {
    systemPrompt,
    tools: toolNames.map((name) => ({
      name,
      description: `Use ${name}`,
      parameters: Type.Object({}),
    })),
    messages: [],
  });

const inputChange = (fields: Record<string, unknown>) => ({
  input: [{ role: "user", content: "first", ...fields }],
});

function scopedKey(value: string): string {
  return `request-observer:${value}:${currentTestScope}`;
}

function fingerprint(payload: unknown) {
  const { encoded: _encoded, ...result } = prepareProviderPrompt({ payload, encode: true });
  expect(JSON.stringify(result)).not.toContain("private");
  return { scopeDigest: "same-scope", ...result };
}

async function measure(observer: Observer, body: unknown, cacheRead?: number) {
  await requestContext(observer);
  observer.onModelUsage(
    cacheRead === undefined
      ? undefined
      : {
          cacheRead,
          contextUsage: { state: "available", promptTokens: 30_000, totalTokens: 30_100 },
        },
    fingerprint(body),
    { responseId: "resp-cache-fixture" },
  );
  return observer.getObservation();
}

describe("prompt cache request observer", () => {
  beforeEach(() => {
    currentTestScope = String(++testScope);
  });
  afterEach(restoreMocksAndEnvs);

  it("pairs a drop with the last measured wire request across missing usage and run boundaries", async () => {
    const sessionId = scopedKey("wire-pair");
    const request = (key: string, cacheRead?: number) =>
      measure(
        createObserver(sessionId),
        {
          prompt_cache_key: key,
          previous_response_id: "private-response",
          input: [],
        },
        cacheRead,
      );
    expect((await request("private-first", 9_000))?.broke).toBe(false);
    await request("private-unmeasured");
    const dropped = await request("private-final", 2_000);
    expect(dropped).toMatchObject({
      broke: true,
      requests: {
        previous: {
          cacheKeyPresent: true,
          cacheKeyHash: hash("sha256", '"private-first"').slice(0, 16),
        },
        current: {
          cacheKeyPresent: true,
          cacheKeyHash: hash("sha256", '"private-final"').slice(0, 16),
        },
      },
    });
    expect(JSON.stringify(dropped)).not.toContain("private-");
    expect((await request("private-first", 0))?.requests?.previous?.cacheKeyHash).toBe(
      dropped?.requests?.current?.cacheKeyHash,
    );
  });

  it("keeps concurrent review and foreground usage in their own diagnostic sessions", async () => {
    const promptCacheKey = scopedKey("shared-provider-affinity");
    const foreground = createObserver(scopedKey("foreground"), undefined, promptCacheKey);
    const review = createObserver(scopedKey("review"), undefined, promptCacheKey);
    await requestContext(review, "stable");
    await requestContext(foreground, "stable");
    foreground.onModelUsage({ cacheRead: 9_000 });
    review.onModelUsage({ cacheRead: 0, input: 1_000 });
    expect(review.getObservation()).toMatchObject({ broke: false });
    await requestContext(foreground, "stable");
    foreground.onModelUsage({ cacheRead: 2_000 });
    expect(foreground.getObservation()).toMatchObject({
      broke: true,
      previousCacheRead: 9_000,
      cacheRead: 2_000,
      dropCause: "unattributed:provider-prompt-unavailable",
    });
  });

  it("retains the input change when a request has no usage callback", async () => {
    vi.stubEnv("OPENCLAW_PROMPT_CACHE_ASSERT", "0");
    const observer = createObserver(scopedKey("unfinished-request"));
    await requestContext(observer, "before");
    observer.onModelUsage({ cacheRead: 8_000 });
    await requestContext(observer, "after");
    await requestContext(observer, "after");
    observer.onModelUsage({ cacheRead: 2_000 });
    expect(observer.getObservation()).toMatchObject({
      broke: true,
      dropCause: "tracked-input-change",
      changes: [{ code: "systemPrompt", detail: "system prompt digest changed" }],
    });
  });

  it("reports the measured baseline age when an unmeasured request intervenes", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    const observer = createObserver(scopedKey("baseline-gap"));
    await requestContext(observer);
    observer.onModelUsage({ cacheRead: 9_000 });
    clock.mockReturnValue(600_000);
    await requestContext(observer);
    observer.onModelUsage(undefined);
    clock.mockReturnValue(610_000);
    await requestContext(observer);
    observer.onModelUsage({ cacheRead: 2_000 });
    expect(observer.getObservation()).toMatchObject({
      broke: true,
      requestGapMs: 10_000,
      baselineGapMs: 610_000,
    });
    clock.mockReturnValue(620_000);
    await requestContext(observer);
    observer.onModelUsage({ cacheRead: 2_000 });
    expect(observer.getObservation()?.baselineGapMs).toBeUndefined();
  });

  it("marks declared rebuild and repin changes in a drop warning", async () => {
    const sessionId = scopedKey("declared-changes");
    const observer = createObserver(sessionId);
    const suffix = (modelName: string) =>
      `stable prefix${SYSTEM_PROMPT_CACHE_BOUNDARY}## Runtime\nmodel: ${modelName}\n`;
    await requestWithTools(observer, suffix("a"), ["read", "write"]);
    observer.onModelUsage({ cacheRead: 9_000 });
    declarePromptSystemPromptRebuild({ sessionId });
    declarePromptToolPin({ sessionId });
    await requestWithTools(observer, suffix("b"), ["read"]);
    observer.onModelUsage({ cacheRead: 2_000 });
    const changes = observer.getObservation()?.changes ?? [];
    expect(changes.find((change) => change.code === "tools")?.detail).toMatch(
      /\(declared repin\)$/,
    );
    expect(changes.find((change) => change.code === "systemPromptSuffix")?.detail).toMatch(
      /facts:.*Runtime.*\(declared rebuild\)$/,
    );
  });

  it("reports the baseline age when measured and unmeasured requests share a timestamp", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const observer = createObserver(scopedKey("baseline-equal-timestamps"));
    await requestContext(observer);
    observer.onModelUsage({ cacheRead: 9_000 });
    await requestContext(observer);
    observer.onModelUsage(undefined);
    clock.mockReturnValue(1_100);
    await requestContext(observer);
    observer.onModelUsage({ cacheRead: 2_000 });
    expect(observer.getObservation()).toMatchObject({
      broke: true,
      requestGapMs: 100,
      baselineGapMs: 100,
    });
  });

  it("keeps a declared mark across an unmeasured request with no further change", async () => {
    const sessionId = scopedKey("declared-unmeasured");
    const observer = createObserver(sessionId);
    await requestWithTools(observer, "original system", ["read", "write"]);
    observer.onModelUsage({ cacheRead: 9_000 });
    declarePromptToolPin({ sessionId });
    await requestWithTools(observer, "original system", ["read"]);
    observer.onModelUsage(undefined);
    await requestWithTools(observer, "original system", ["read"]);
    observer.onModelUsage({ cacheRead: 2_000 });
    const changes = observer.getObservation()?.changes ?? [];
    expect(changes.find((change) => change.code === "tools")?.detail).toMatch(
      /\(declared repin\)$/,
    );
  });

  it("withholds the declared mark when an undeclared change intervened", async () => {
    vi.stubEnv("OPENCLAW_PROMPT_CACHE_ASSERT", "0");
    const sessionId = scopedKey("undeclared-then-declared");
    const observer = createObserver(sessionId);
    await requestWithTools(observer, "original system", ["read", "write"]);
    observer.onModelUsage({ cacheRead: 9_000 });
    await requestWithTools(observer, "original system", ["read"]);
    observer.onModelUsage(undefined);
    declarePromptToolPin({ sessionId });
    await requestWithTools(observer, "original system", ["exec", "read"]);
    observer.onModelUsage({ cacheRead: 2_000 });
    const changes = observer.getObservation()?.changes ?? [];
    expect(changes.find((change) => change.code === "tools")?.detail).not.toContain("declared");
  });

  it("withholds declared marks when an aborted attempt's undeclared change crosses observers", async () => {
    vi.stubEnv("OPENCLAW_PROMPT_CACHE_ASSERT", "0");
    const sessionId = scopedKey("aborted-then-declared-new-observer");
    const first = createObserver(sessionId);
    await requestWithTools(first, "original system", ["read", "write"]);
    first.onModelUsage({ cacheRead: 9_000 });
    // Undeclared change, then the attempt aborts before any usage callback,
    // so the change stays unsettled in the shared tracker.
    await requestWithTools(first, "changed system", ["read"]);
    const second = createObserver(sessionId);
    declarePromptSystemPromptRebuild({ sessionId });
    declarePromptToolPin({ sessionId });
    await requestWithTools(second, "rebuilt system", ["exec", "read"]);
    second.onModelUsage({ cacheRead: 2_000 });
    const changes = second.getObservation()?.changes ?? [];
    expect(changes.find((change) => change.code === "tools")?.detail).not.toContain("declared");
    expect(changes.find((change) => change.code === "systemPrompt")?.detail).not.toContain(
      "declared",
    );
  });

  it("keeps an unsettled change from promoting an unattributed partial drop to warn", async () => {
    vi.stubEnv("OPENCLAW_PROMPT_CACHE_ASSERT", "0");
    const sessionId = scopedKey("aborted-then-same-tools-new-observer");
    const first = createObserver(sessionId);
    await requestWithTools(first, "original system", ["read", "write"]);
    first.onModelUsage({ cacheRead: 9_000 });
    // Changed tool set, then the attempt aborts before terminal usage.
    await requestWithTools(first, "original system", ["read"]);
    // Fresh attempt repeats the aborted request's tool set: no immediate
    // change and no final wire comparison, so the partial drop stays
    // unattributed at debug (#219137), exactly as on base.
    const second = createObserver(sessionId);
    await requestWithTools(second, "original system", ["read"]);
    second.onModelUsage({ cacheRead: 2_000 });
    const observation = second.getObservation()!;
    expect(observation).toMatchObject({
      broke: true,
      previousCacheRead: 9_000,
      cacheRead: 2_000,
      dropCause: "unattributed:provider-prompt-unavailable",
    });
    expect(observation.changes ?? []).toEqual([]);
    expect(shouldWarnPromptCacheDrop(observation)).toBe(false);
  });

  it("withholds a declared mark after repeated aborted attempts", async () => {
    vi.stubEnv("OPENCLAW_PROMPT_CACHE_ASSERT", "0");
    const sessionId = scopedKey("aborted-twice-then-declared");
    const first = createObserver(sessionId);
    await requestWithTools(first, "original system", ["read", "write"]);
    first.onModelUsage({ cacheRead: 9_000 });
    await requestWithTools(first, "original system", ["read"]);
    const second = createObserver(sessionId);
    await requestWithTools(second, "original system", ["read"]);
    const third = createObserver(sessionId);
    declarePromptToolPin({ sessionId });
    await requestWithTools(third, "original system", ["exec", "read"]);
    third.onModelUsage({ cacheRead: 2_000 });
    const changes = third.getObservation()?.changes ?? [];
    expect(changes.find((change) => change.code === "tools")?.detail).not.toContain("declared");
  });

  it("strips a declared suffix mark when an undeclared prefix change follows", async () => {
    vi.stubEnv("OPENCLAW_PROMPT_CACHE_ASSERT", "0");
    const sessionId = scopedKey("declared-suffix-then-undeclared-prefix");
    const observer = createObserver(sessionId);
    const prompt = (prefix: string, modelName: string) =>
      `${prefix}${SYSTEM_PROMPT_CACHE_BOUNDARY}## Runtime\nmodel: ${modelName}\n`;
    await requestContext(observer, prompt("stable prefix", "a"));
    observer.onModelUsage({ cacheRead: 9_000 });
    declarePromptSystemPromptRebuild({ sessionId });
    await requestContext(observer, prompt("stable prefix", "b"));
    observer.onModelUsage(undefined);
    await requestContext(observer, prompt("changed prefix", "b"));
    observer.onModelUsage({ cacheRead: 2_000 });
    const changes = observer.getObservation()?.changes ?? [];
    expect(changes.find((change) => change.code === "systemPromptSuffix")?.detail).not.toContain(
      "declared",
    );
    expect(changes.find((change) => change.code === "systemPrompt")?.detail).not.toContain(
      "declared",
    );
  });

  it.each([
    ["system", { instructions: "provider rewritten system" }, "provider-input-change:system"],
    ["tools", { tools: [{ type: "function", name: "changed" }] }],
    ["message:0.content", inputChange({ content: "private rewritten history" })],
    ["message:0.encrypted_content", inputChange({ encrypted_content: "private-ciphertext" })],
    ["message:0.order", { input: [{ content: "first", role: "user" }] }],
    ["message:0.other", inputChange({ "private-field-name": "private-value" })],
    ["message:0.removed", { input: [] }],
    ["parameters:service_tier", { service_tier: "default" }],
    ["parameters:other", { "private-parameter-name": "private-value" }],
    [
      "continuation:parameters:previous_response_id",
      { previous_response_id: "private-response" },
      "unattributed:continuation-wire-input",
    ],
    [
      "continuation:wire-input:0.content,parameters:previous_response_id",
      {
        previous_response_id: "private-response",
        input: [{ role: "user", content: "private-delta" }],
      },
    ],
    [
      "prefix-match",
      {
        input: [
          { role: "user", content: "first" },
          { role: "user", content: "appended" },
        ],
      },
      "provider-cache-reuse-lost:unchanged-prefix",
    ],
  ] as const)(
    "identifies final encoded %s changes despite unchanged assembled context",
    async (expected, replacement, dropCause?: string) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
      const observer = createObserver(scopedKey(`wire-${expected}`));
      const payload = {
        instructions: "original system",
        tools: [{ type: "function", name: "read" }],
        input: [{ role: "user", content: "first" }],
      };
      await measure(observer, payload, 9_000);
      clock.mockReturnValue(3_000);
      const observation = await measure(observer, { ...payload, ...replacement }, 2_000);
      expect(observation).toMatchObject({
        broke: true,
        changes: null,
        providerPrefix: expected,
        requestGapMs: 2_000,
        promptTokens: 30_000,
        responseId: "resp-cache-fixture",
      });
      if (dropCause) {
        expect(observation?.dropCause).toBe(dropCause);
      }
      if (expected === "parameters:service_tier") {
        expect(observation?.requests?.current?.serviceTier).toBe("default");
      }
      expect(JSON.stringify(observation)).not.toContain("private");
    },
  );

  it.each([
    ["max_tokens", {}, "prefix-match"],
    ["max_completion_tokens", {}, "prefix-match"],
    ["max_output_tokens", {}, "prefix-match"],
    ["max_completion_tokens", { temperature: 0.2 }, "parameters:temperature"],
    ["max_completion_tokens", { instructions: "provider rewritten system" }, "system"],
  ] as const)(
    "does not attribute a drop to a re-clamped %s output cap (with %j: %s)",
    async (cap, replacement, expected) => {
      const observer = createObserver(scopedKey(`output-cap-${cap}-${expected}`));
      const payload = {
        instructions: "original system",
        tools: [{ type: "function", name: "read" }],
        input: [{ role: "user", content: "first" }],
        temperature: 1,
      };
      await measure(observer, { ...payload, [cap]: 32_000 }, 22_560);
      const observation = await measure(observer, { ...payload, ...replacement, [cap]: 31_304 }, 0);
      expect(observation).toMatchObject({
        broke: true,
        changes: null,
        providerPrefix: expected,
        dropCause:
          expected === "prefix-match"
            ? "provider-cache-reuse-lost:unchanged-prefix"
            : `provider-input-change:${expected}`,
      });
    },
  );

  it("flags zero reuse of a prefix the previous request wrote, then accepts recovery and appends", async () => {
    const observer = createObserver(scopedKey("cold-write"));
    const payload = {
      instructions: "original system",
      input: [{ role: "user", content: "first" }],
    };
    const observed: Array<ReturnType<Observer["getObservation"]>> = [];
    for (const [cacheRead, cacheWrite] of [
      [0, 6_000],
      [0, 6_200],
      [6_200, 300],
      [6_500, 300],
    ]) {
      await requestContext(observer);
      observer.onModelUsage({ input: 50, cacheRead, cacheWrite }, fingerprint(payload));
      observed.push(observer.getObservation());
    }
    expect(observed.map((observation) => observation?.broke)).toEqual([false, true, false, false]);
    expect(observed[1]).toMatchObject({
      previousCacheRead: 0,
      previousCacheWrite: 6_000,
      previousReusable: 6_000,
      cacheRead: 0,
      providerPrefix: "prefix-match",
      dropCause: "provider-cache-reuse-lost:unchanged-prefix",
    });
  });

  it("does not compare against cumulative multi-iteration cache totals", async () => {
    const observer = createObserver(scopedKey("iterations"));
    const usage = (input: number, cacheRead: number, cacheWrite: number, promptTokens: number) => ({
      input,
      cacheRead,
      cacheWrite,
      contextUsage: { state: "available" as const, promptTokens, totalTokens: promptTokens + 10 },
    });
    await requestContext(observer);
    // Iteration 1 wrote 6,000; the final iteration read them with 3,000 uncached tokens.
    observer.onModelUsage(usage(3_100, 6_000, 6_000, 9_050));
    await requestContext(observer);
    observer.onModelUsage(usage(3_100, 6_000, 0, 9_100));
    expect(observer.getObservation()?.broke).toBe(false);
    await requestContext(observer);
    observer.onModelUsage(usage(9_150, 0, 0, 9_150));
    expect(observer.getObservation()).toMatchObject({ broke: true, previousReusable: 6_000 });
  });

  const nullPrompt = {
    input_tokens: null,
    cache_read_input_tokens: null,
    cache_creation_input_tokens: null,
  };
  it.each([
    [false, {}],
    [true, {}],
    [false, nullPrompt],
    [true, nullPrompt],
  ] as const)(
    "derives the same session total across Anthropic counter partitions (inclusive: %s, absent: %j)",
    (inclusive, absent) => {
      const anthropicModel = { compat: { inputTokensIncludeCacheRead: inclusive } };
      const iteration = {
        input_tokens: inclusive ? 6050 : 50,
        cache_read_input_tokens: 6000,
        cache_creation_input_tokens: 0,
        output_tokens: 8,
      };
      const counters = Object.entries(iteration);
      for (let mask = 0; mask < 2 ** counters.length; mask++) {
        const usage = createZeroUsageFixture();
        const start = Object.fromEntries(counters.filter((_, i) => mask & (1 << i)));
        const delta = Object.fromEntries(counters.filter((_, i) => !(mask & (1 << i))));
        const prompt = applyAnthropicMessageStartUsage(
          usage,
          { output_tokens: 0, ...start },
          anthropicModel,
        );
        applyAnthropicMessageDeltaUsage(
          usage,
          { ...absent, ...delta, iterations: [iteration] },
          prompt,
          anthropicModel,
        );
        const total = () => deriveSessionTotalTokens({ lastCallUsage: normalizeUsage(usage) });
        expect(total(), `partition ${mask}`).toBe(6058);
        for (const output of [20, 20, 25]) {
          applyAnthropicMessageDeltaUsage(
            usage,
            { ...absent, output_tokens: output },
            prompt,
            anthropicModel,
          );
          expect(total(), `partition ${mask}`).toBe(6050 + output);
        }
      }
    },
  );

  it.each<[string, unknown]>([
    ["invalid", []],
    [
      "smaller",
      [
        {
          input_tokens: 50,
          output_tokens: 8,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      ],
    ],
  ])("ignores cumulative writes after a %s Anthropic iteration at start", async (_, iterations) => {
    const observer = createObserver(scopedKey("anthropic-iterations"));
    const observe = async (read: number, write: number, startIterations?: unknown) => {
      await observer.onModelRequest(
        { provider: "anthropic", id: "test-model", api: "anthropic-messages" },
        { systemPrompt: "original system", messages: [] },
      );
      const usage = createZeroUsageFixture();
      const prompt = applyAnthropicMessageStartUsage(usage, {
        input_tokens: 50,
        cache_read_input_tokens: read,
        cache_creation_input_tokens: write,
        iterations: startIterations,
      });
      applyAnthropicMessageDeltaUsage(usage, { output_tokens: 8 }, prompt);
      expect(usage).toMatchObject({ input: 50, output: 8, cacheRead: read, cacheWrite: write });
      observer.onModelUsage(usage);
      const observation = observer.getObservation()!;
      return { ...observation, warn: observation.broke && shouldWarnPromptCacheDrop(observation) };
    };
    await observe(0, 6_000, iterations);
    expect(await observe(0, 6_200)).toMatchObject({ broke: false });
    expect(await observe(0, 6_300)).toMatchObject({ warn: true, previousReusable: 6_200 });
    expect(await observe(6_300, 0)).toMatchObject({ broke: false });
  });

  it("keeps cold-write loss visible but unattributed when no final wire prefix was compared", async () => {
    // Transports that do not encode their own body, or whose payload a hook rewrote, record none.
    const observer = createObserver(scopedKey("unfingerprinted"));
    const observe = async (cacheRead: number, cacheWrite: number) => {
      await requestContext(observer);
      observer.onModelUsage({ input: 50, cacheRead, cacheWrite });
      const observation = observer.getObservation()!;
      return { ...observation, warn: observation.broke && shouldWarnPromptCacheDrop(observation) };
    };
    await observe(0, 6_000);
    expect(await observe(0, 6_200)).toMatchObject({
      broke: true,
      warn: true,
      dropCause: "unattributed:provider-prompt-unavailable",
      previousReusable: 6_000,
    });
    expect(await observe(6_200, 300)).toMatchObject({ broke: false });
    // A partial unattributed drop keeps its existing debug level.
    expect(await observe(2_000, 4_500)).toMatchObject({
      broke: true,
      warn: false,
      dropCause: "unattributed:provider-prompt-unavailable",
    });
  });

  const blank = { input: 0, cacheRead: 0, cacheWrite: 0 };
  const noTelemetry = {
    input: 6_000,
    cacheRead: 0,
    cacheWrite: 0,
    cacheTelemetry: { state: "unavailable" as const },
  };
  const used = (input: number, cacheRead: number, cacheWrite: number) => ({
    input,
    cacheRead,
    cacheWrite,
  });
  it.each([
    [
      "read baseline, blank report, input-only miss, healthy return",
      [used(50, 9_000, 0), blank, used(9_050, 0, 0), used(50, 0, 9_000), used(50, 9_000, 100)],
      [false, false, true, false, false],
    ],
    [
      "write baseline, blank report, write-only miss, healthy return",
      [used(50, 0, 6_000), blank, used(0, 0, 6_000), used(50, 6_000, 100)],
      [false, false, true, false],
    ],
    [
      "drop just below the token threshold",
      [used(50, 0, 6_000), used(50, 5_100, 900)],
      [false, false],
    ],
    [
      "drop just above the token threshold",
      [used(50, 0, 6_000), used(50, 4_900, 1_100)],
      [false, true],
    ],
    [
      "small complete miss below the threshold, then reuse",
      [used(0, 0, 500), used(0, 0, 500), used(0, 500, 20), blank],
      [false, true, false, false],
    ],
    [
      "omitted cache read is unmeasured, explicit zero is a miss",
      [used(50, 9_000, 0), { input: 9_050 }, used(9_050, 0, 0)],
      [false, false, true],
    ],
    [
      "baseline kept across a report without cache telemetry",
      [used(50, 0, 6_000), noTelemetry, used(0, 0, 6_000)],
      [false, false, true],
    ],
  ])("measures %s", async (name, usages, expected) => {
    const observer = createObserver(scopedKey(`matrix-${name}`));
    const broke: Array<boolean | undefined> = [];
    for (const usage of usages) {
      await requestContext(observer);
      observer.onModelUsage(usage);
      broke.push(observer.getObservation()?.broke);
    }
    expect(broke).toEqual(expected);
  });

  it("keeps cause evidence across a blank usage report", async () => {
    vi.stubEnv("OPENCLAW_PROMPT_CACHE_ASSERT", "0");
    const observer = createObserver(scopedKey("blank-evidence"));
    await requestContext(observer, "before");
    observer.onModelUsage(used(50, 9_000, 0));
    await requestContext(observer, "after");
    observer.onModelUsage(blank);
    await requestContext(observer, "after");
    observer.onModelUsage(used(9_050, 0, 0));
    expect(observer.getObservation()).toMatchObject({
      broke: true,
      previousReusable: 9_000,
      dropCause: "tracked-input-change",
      changes: [{ code: "systemPrompt" }],
    });
  });

  it.each([
    // Anthropic Messages: an unreadable final iteration keeps cumulative billing totals.
    ["anthropic-messages", {}, false],
    // OpenAI Responses without total or output counts still reports its read count.
    ["openai-responses", { cacheTelemetry: { state: "available" as const } }, true],
    // OpenAI-compatible completions: explicit cache telemetry without total_tokens.
    ["openai-completions", { cacheTelemetry: { state: "available" as const } }, true],
  ] as const)(
    "with unavailable context totals on %s, keeps a baseline only with explicit cache telemetry",
    async (api, telemetry, keepsBaseline) => {
      const observer = createObserver(scopedKey(`context-unavailable-${api}`));
      const observe = async (usage: Parameters<Observer["onModelUsage"]>[0]) => {
        await observer.onModelRequest(
          { ...model, api },
          { systemPrompt: "original system", messages: [] },
        );
        observer.onModelUsage(usage);
        return observer.getObservation();
      };
      await observe({
        input: 50,
        cacheRead: 9_000,
        cacheWrite: 0,
        ...telemetry,
        contextUsage: { state: "unavailable" },
      });
      expect((await observe({ input: 9_050, cacheRead: 0, cacheWrite: 0 }))?.broke).toBe(
        keepsBaseline,
      );
      await observe({ input: 50, cacheRead: 0, cacheWrite: 9_000 });
      // Comparison resumes after the next measured request on every API.
      expect(await observe({ input: 9_050, cacheRead: 0, cacheWrite: 0 })).toMatchObject({
        broke: true,
        previousReusable: 9_000,
      });
    },
  );

  it("keeps an OpenAI-compatible write without a read count out of cold-miss comparisons", async () => {
    // Usage as the Completions parser reports it: a write alone leaves the read unmeasured.
    const observer = createObserver(scopedKey("completions-write-only"));
    const observe = async (usage: Parameters<Observer["onModelUsage"]>[0]) => {
      await observer.onModelRequest(
        { ...model, api: "openai-completions" },
        { systemPrompt: "original system", messages: [] },
      );
      observer.onModelUsage(usage);
      return observer.getObservation();
    };
    const coherent = (input: number, cacheRead: number, cacheWrite: number) => ({
      input,
      cacheRead,
      cacheWrite,
      contextUsage: {
        state: "available" as const,
        promptTokens: input + cacheRead + cacheWrite,
        totalTokens: input + cacheRead + cacheWrite + 20,
      },
    });
    await observe({ ...coherent(50, 0, 6_000), cacheTelemetry: { state: "available" } });
    expect(
      (await observe({ ...coherent(50, 0, 6_200), cacheTelemetry: { state: "unavailable" } }))
        ?.broke,
    ).toBe(false);
    expect(
      await observe({ ...coherent(6_250, 0, 0), cacheTelemetry: { state: "available" } }),
    ).toMatchObject({ broke: true, previousReusable: 6_000 });
    await observe({ ...coherent(50, 0, 6_000), cacheTelemetry: { state: "available" } });
    // A split larger than the prompt carries no telemetry and unavailable context.
    expect(
      (
        await observe({
          input: 0,
          cacheRead: 6_000,
          cacheWrite: 300,
          contextUsage: { state: "unavailable" },
        })
      )?.broke,
    ).toBe(false);
    // Its 6,300 tokens do not seed the baseline, so a following zero read is not compared.
    expect(
      (await observe({ ...coherent(6_350, 0, 0), cacheTelemetry: { state: "available" } }))?.broke,
    ).toBe(false);
  });

  describe("OpenAI Responses usage through the terminal mapper", () => {
    type Payload = NonNullable<Parameters<typeof mapResponsesTerminalUsage>[0]>;
    const responses = (input: number, details?: Record<string, unknown> | null): Payload => ({
      input_tokens: input,
      output_tokens: 20,
      ...(details === undefined
        ? {}
        : { input_tokens_details: details as Payload["input_tokens_details"] }),
    });
    const terminalUsage = (payload: Payload) => ({
      ...mapResponsesTerminalUsage(payload)!,
      usageReport: { state: "available" as const },
    });

    it.each([
      ["absent input_tokens_details", responses(6_250), false],
      ["null input_tokens_details", responses(6_250, null), false],
      ["missing cached_tokens", responses(6_250, {}), false],
      ["null cached_tokens", responses(6_250, { cached_tokens: null }), false],
      ["negative cached_tokens", responses(6_250, { cached_tokens: -1 }), false],
      ["non-numeric cached_tokens", responses(6_250, { cached_tokens: "6000" }), false],
      ["explicit zero cached_tokens", responses(6_250, { cached_tokens: 0 }), true],
      ["a write without a read count", responses(6_250, { cache_write_tokens: 6_200 }), false],
      [
        "explicit zero read with a positive write",
        responses(6_250, { cached_tokens: 0, cache_write_tokens: 6_200 }),
        true,
      ],
    ] as const)("after a cold write, %s", async (_label, payload, measured) => {
      const observer = createObserver(scopedKey(`responses-${_label}`));
      const observe = async (next: Payload) => {
        await requestContext(observer);
        observer.onModelUsage(terminalUsage(next));
        return observer.getObservation();
      };
      await observe(responses(6_050, { cached_tokens: 0, cache_write_tokens: 6_000 }));
      expect((await observe(payload))?.broke).toBe(measured);
      if (!measured) {
        // An unmeasured report keeps the cold-write baseline for the next measured request.
        expect(await observe(responses(6_250, { cached_tokens: 0 }))).toMatchObject({
          broke: true,
          previousReusable: 6_000,
        });
      }
    });

    it("keeps a valid read as the baseline beside a malformed write", async () => {
      const observer = createObserver(scopedKey("responses-string-write"));
      const observe = async (next: Payload) => {
        await requestContext(observer);
        observer.onModelUsage(terminalUsage(next));
        return observer.getObservation();
      };
      await observe(responses(6_050, { cached_tokens: 0, cache_write_tokens: 6_000 }));
      expect(
        (await observe(responses(6_050, { cached_tokens: 6_000, cache_write_tokens: "0" })))?.broke,
      ).toBe(false);
      expect(await observe(responses(6_050, { cached_tokens: 0 }))).toMatchObject({
        broke: true,
        previousReusable: 6_000,
      });
    });

    it("keeps reads with and without writes measured and recovers after an unmeasured report", async () => {
      const observer = createObserver(scopedKey("responses-read-only"));
      const observe = async (next: Payload) => {
        await requestContext(observer);
        observer.onModelUsage(terminalUsage(next));
        return observer.getObservation();
      };
      await observe(responses(6_050, { cached_tokens: 0, cache_write_tokens: 6_000 }));
      expect((await observe(responses(6_100, { cached_tokens: 6_000 })))?.broke).toBe(false);
      expect(
        (await observe(responses(6_450, { cached_tokens: 6_000, cache_write_tokens: 300 })))?.broke,
      ).toBe(false);
      expect((await observe(responses(6_450)))?.broke).toBe(false);
      expect((await observe(responses(6_450, { cached_tokens: 6_300 })))?.broke).toBe(false);
      expect(await observe(responses(6_450, { cached_tokens: 0 }))).toMatchObject({
        broke: true,
        previousReusable: 6_300,
      });
    });

    it("keeps a reported read as the baseline when output and total counts are missing", async () => {
      const observer = createObserver(scopedKey("responses-read-without-totals"));
      const observe = async (next: Payload) => {
        await requestContext(observer);
        observer.onModelUsage(terminalUsage(next));
        return observer.getObservation();
      };
      await observe(responses(6_050, { cached_tokens: 0, cache_write_tokens: 6_000 }));
      expect(
        (await observe({ input_tokens: 6_050, input_tokens_details: { cached_tokens: 6_000 } }))
          ?.broke,
      ).toBe(false);
      expect(await observe(responses(6_050, { cached_tokens: 0 }))).toMatchObject({
        broke: true,
        previousReusable: 6_000,
      });
    });

    it("does not seed a baseline from a split larger than the reported prompt", async () => {
      const observer = createObserver(scopedKey("responses-oversized-split"));
      const observe = async (next: Payload) => {
        await requestContext(observer);
        observer.onModelUsage(terminalUsage(next));
        return observer.getObservation();
      };
      await observe(responses(6_050, { cached_tokens: 0, cache_write_tokens: 6_000 }));
      // The oversized split is still compared against the measured baseline it follows...
      expect(
        (await observe(responses(100, { cached_tokens: 6_000, cache_write_tokens: 300 })))?.broke,
      ).toBe(false);
      // ...but its own 6,300 tokens are not the reusable prefix for the next request.
      expect((await observe(responses(6_350, { cached_tokens: 0 })))?.broke).toBe(false);
      await observe(responses(6_350, { cached_tokens: 0, cache_write_tokens: 6_300 }));
      expect(await observe(responses(6_350, { cached_tokens: 0 }))).toMatchObject({
        broke: true,
        previousReusable: 6_300,
      });
    });

    it("leaves unmeasured reads out of the cache hit rate", () => {
      const assistant = (payload: Payload) => ({
        role: "assistant",
        usage: terminalUsage(payload),
      });
      expect(
        latestRunCacheHitRate([
          { role: "user" },
          assistant(responses(1_000, { cached_tokens: 900 })),
          assistant(responses(1_000, { cache_write_tokens: 1_000 })),
          assistant(responses(1_000)),
        ]),
      ).toBe(0.9);
    });
  });

  it("attributes a drop after a declared compaction to compaction", async () => {
    const sessionId = scopedKey("compaction");
    const observer = createObserver(sessionId);
    await requestContext(observer);
    observer.onModelUsage({ input: 50, cacheRead: 9_000, cacheWrite: 300 });
    declarePromptHistoryRewrite({ sessionId, reason: "compaction" });
    await requestContext(observer);
    observer.onModelUsage({ input: 50, cacheRead: 0, cacheWrite: 2_000 });
    expect(observer.getObservation()).toMatchObject({
      broke: true,
      dropCause: "compaction",
      changes: [{ code: "compaction" }],
    });
  });

  it("observes a miss and subsequent hits with per-turn request indices", async () => {
    const turns = [[10_000], [0, 10_000, 10_000]];
    const sessionId = scopedKey("request-usage");
    const observed: Array<{ request: string; cacheRead: number | undefined; broke: boolean }> = [];
    for (const [turnIndex, reads] of turns.entries()) {
      const observer = createPromptCacheRequestObserver(
        { sessionId, streamStrategy: "test" },
        (observation) =>
          observed.push({
            request: `${turnIndex + 1}:${observation.requestIndex}`,
            cacheRead: observation.cacheRead,
            broke: observation.broke,
          }),
      );
      for (const cacheRead of reads) {
        await requestContext(observer, "stable prefix");
        observer.onModelUsage({ input: 10_000 - cacheRead, cacheRead, cacheWrite: 0 });
      }
    }
    expect(observed.map((entry) => entry.cacheRead)).toEqual(turns.flat());
    expect(observed.filter((entry) => entry.broke).map((entry) => entry.request)).toEqual(["2:1"]);
  });
});

it("bounds diagnostic retention for resident hydrated histories across requests", async ({
  signal,
}) => {
  const result = await runNodeScript(
    [
      "--expose-gc",
      "--import",
      "./scripts/tsx.mjs",
      "scripts/perf/prompt-cache-observation-measure.ts",
      "--sessions",
      "4",
      "--messages",
      "512",
      "--rounds",
      "20",
    ],
    process.env,
    undefined,
    { cwd: fileURLToPath(new URL("../../../", import.meta.url)), signal },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  const measured = JSON.parse(result.stdout.trim().split("\n").at(-1)!) as {
    retainedFirst: number;
    retainedFinal: number;
    residentMessages: number;
    sessionCount: number;
  };
  expect(measured.retainedFinal).toBeLessThan(measured.residentMessages * 1024 + 128 * 1024);
  expect(measured.retainedFinal - measured.retainedFirst).toBeLessThan(
    measured.sessionCount * 64 * 1024,
  );
});
