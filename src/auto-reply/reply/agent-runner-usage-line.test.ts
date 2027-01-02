import { calculateUsageCost } from "@openclaw/llm-core";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import {
  mergeCompletedAgentUsage,
  buildCompletedAgentUsageMeta,
} from "../../agents/embedded-agent-runner/completed-usage.js";
import { createUsageAccumulator } from "../../agents/embedded-agent-runner/usage-accumulator.js";
import { modelDefinition } from "../../agents/model-auth.fixtures.test-support.js";
import { normalizeUsage } from "../../agents/usage.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureModelCostPricing } from "../../model-catalog/usage-pricing.js";
import { getReplyPayloadMetadata, setReplyPayloadMetadata } from "../reply-payload.js";
import { appendUsageLine, resolveResponseUsageLine } from "./agent-runner-usage-line.js";
import { buildReplyUsageState } from "./reply-usage-state.js";

type Usage = Parameters<typeof resolveResponseUsageLine>[0]["usage"];

it("renders a full footer from a reply usage snapshot", async () => {
  const replyUsageState = {
    provider: "openai",
    model: "claude-opus-4-6",
    reasoningEffort: "medium",
    fastMode: false,
    fallbackUsed: false,
    contextTokenBudget: 272000,
    contextUsedTokens: 204000,
    usage: { input: 204000, output: 15, cacheRead: 0, cacheWrite: 0, total: 204015 },
    turnUsd: 0.03771985,
    durationMs: 45_000,
  };
  const text =
    "{model.display_name}|{model.reasoning}|{state.fast_mode}|{model.is_fallback}|{context.pct_used}|{context.max_tokens}|{cost.turn_usd}|{timing.duration_ms|durms}";
  const line = await resolveResponseUsageLine({
    preparePricing: () => captureModelCostPricing({}, "/synthetic/usage-contract-agent"),
    config: {
      messages: {
        responseUsage: "full",
        usageTemplate: {
          output: { sep: "", surfaces: { discord: [{ text }] } },
        },
      },
    },
    channel: "discord",
    usage: replyUsageState.usage,
    replyUsageState,
  });
  expect(line).toBe("claude-opus-4-6|medium|false|false|75|272000|0.03771985|45s");
});
it.each([
  [{ input: 1000, cacheRead: 0, cacheTelemetry: { state: "unavailable" } }, "unknown"],
  [{ input: 1000 }, "unknown"],
  [{ input: 1000, cacheRead: 0 }, "0"],
  [{ input: 20, cacheRead: 60, cacheWrite: 20 }, "60"],
] as const)(
  "keeps cache coverage separate from context size for the turn and last call (%j)",
  async (lastCallUsage, lastRate) => {
    const usage = {
      input: 1050,
      cacheRead: 900,
      cacheWrite: 50,
      cacheTelemetry: { state: "unavailable" as const },
      cacheUnmeasuredInput: 1000,
    };
    const replyUsageState = buildReplyUsageState({
      config: {},
      agentId: "main",
      sessionId: "usage",
      usage,
      lastCallUsage,
      contextUsedTokens: 2000,
    });
    const text =
      "{usage.cache_hit_pct|unknown}/{usage.last.cache_hit_pct|unknown}/{context.used_tokens}";
    const line = await resolveResponseUsageLine({
      preparePricing: () => captureModelCostPricing({}, "/synthetic/usage-contract-agent"),
      config: {
        messages: {
          responseUsage: "full",
          usageTemplate: { output: { sep: "", surfaces: { discord: [{ text }] } } },
        },
      },
      channel: "discord",
      usage,
      replyUsageState,
    });
    expect(line).toBe(`90/${lastRate}/2000`);
  },
);

it.each([
  {
    name: "known subtotal",
    tokens: { input: 1_008_000, cacheWrite: 3 },
    suffix: " · cache 0 cached / 3 new · est ≥$1.50",
  },
  {
    name: "no known price",
    tokens: { cacheWrite: 3 },
    suffix: " · cache 0 cached / 3 new · est ≥$0.50",
  },
])("reports a turn with unpriced tokens and $name", async ({ tokens, suffix }) => {
  const rates = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 };
  const unpriced = normalizeUsage({
    ...tokens,
    cost: calculateUsageCost(tokens, { ...rates, unpriced: ["cacheWrite"] }),
  });
  const billed = normalizeUsage({
    input: 10,
    cost: { total: 0.5, totalOrigin: "provider-billed" },
  });
  const usage = createUsageAccumulator();
  const diagnosticUsage = createUsageAccumulator();
  await mergeCompletedAgentUsage({
    usage,
    diagnosticUsage,
    config: {},
    agentMetas: [unpriced, billed].map((call) => ({
      sessionId: "test",
      provider: "minimax",
      model: "MiniMax-M4",
      usage: call,
    })),
  });
  const completed = buildCompletedAgentUsageMeta(usage, diagnosticUsage);
  expect(completed.costUsd).toBeUndefined();
  const line = await resolveResponseUsageLine({
    config: { messages: { responseUsage: "full" } },
    usage: completed.usage,
    preparePricing: () => {
      throw new Error("already priced");
    },
  });
  expect(line?.split(" out")[1]).toBe(suffix);
});

it.each([
  { name: "some", unpriced: ["cacheWrite" as const], cost: " · est ≥$1.50" },
  { name: "all", unpriced: ["input" as const, "cacheWrite" as const], cost: "" },
])("prices raw usage when $name of its rates are unknown", async ({ unpriced, cost }) => {
  const rates = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, unpriced };
  const config: OpenClawConfig = {
    messages: { responseUsage: "full" },
    models: {
      providers: {
        fixture: {
          baseUrl: "https://fixture.example/v1",
          models: [modelDefinition("raw", { cost: rates })],
        },
      },
    },
  };
  const line = await resolveResponseUsageLine({
    config,
    provider: "fixture",
    model: "raw",
    usage: { input: 1_508_000, output: 0, cacheWrite: 3 },
    preparePricing: () => captureModelCostPricing(config, "/synthetic/usage-raw-agent"),
  });
  expect(line).toBe(`Usage: 1.5m in / 0 out · cache 0 cached / 3 new${cost}`);
});

it("shows a lower bound when one call in a completed turn has an unpriced search", async () => {
  const search = normalizeUsage({ input: 10, output: 2, cost: { total: 0.25, status: "partial" } });
  const priced = normalizeUsage({
    input: 10,
    output: 2,
    cost: { total: 0.5, totalOrigin: "provider-billed" },
  });
  for (const calls of [
    [search, priced],
    [priced, search],
  ]) {
    const usage = createUsageAccumulator();
    const diagnosticUsage = createUsageAccumulator();
    await mergeCompletedAgentUsage({
      usage,
      diagnosticUsage,
      config: {},
      agentMetas: calls.map((call) => ({
        sessionId: "test",
        provider: "clawrouter",
        model: "anthropic/team-sonnet",
        usage: call,
      })),
    });
    const completed = buildCompletedAgentUsageMeta(usage, diagnosticUsage);
    expect(completed.costUsd).toBeUndefined();
    const footer = {
      config: { messages: { responseUsage: "full" as const } },
      usage: completed.usage,
      preparePricing: () => {
        throw new Error("already priced");
      },
    };
    const line = await resolveResponseUsageLine(footer);
    expect(line).toBe("Usage: 20 in / 4 out · est ≥$0.75");
    const templated = await resolveResponseUsageLine({
      ...footer,
      replyUsageState: { turnUsd: completed.costUsd },
    });
    expect(templated).toContain("💰≥0.7500");
    expect(templated).not.toContain("💰0.7500");
  }
});

const usageLine = "Usage: 12 in / 3 out";

it("marks a standalone usage footer as non-terminal status", () => {
  const mediaUrl = "file:///tmp/result.png";
  expect(appendUsageLine([{ mediaUrl }], usageLine)).toEqual([
    { mediaUrl },
    { text: usageLine, isStatusNotice: true },
  ]);
});

const completeUsage = { input: 1_000_000, output: 0 };
it.each<
  [name: string, usage: Usage, tiered: boolean, expected: string | undefined, preparations: number]
>([
  ["costless flat-price runtime", completeUsage, false, "est $1.00", 1],
  ["one token at $1 per million", { input: 1, output: 0 }, false, "est $0.000001", 1],
  ["placeholder zero total", { ...completeUsage, cost: { total: 0 } }, false, "est $1.00", 1],
  ["placeholder zero tiered total", { ...completeUsage, cost: { total: 0 } }, true, undefined, 1],
  ["incomplete tiered cost", completeUsage, true, undefined, 1],
  ["input-only usage without a price", { input: 1_000_000 }, false, undefined, 0],
  ["output-only usage without a price", { output: 50 }, false, undefined, 0],
  ["priced partial usage", { input: 1000, cost: { total: 0.25 } }, true, "est $0.25", 0],
  ["cost-only zero total", { cost: { total: 0 } }, true, "Usage: ? in / ? out · est $0.0000", 0],
])(
  "formats %s for the selected agent in an explicit fleet",
  async (_name, usage, tiered, expected, preparations) => {
    const cost = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
    const model = modelDefinition("priced", {
      cost: {
        ...cost,
        tieredPricing: tiered
          ? [
              { ...cost, range: [0, 200_000] },
              { ...cost, input: 2, output: 0, range: [200_000] },
            ]
          : undefined,
      },
    });
    const config = {
      agents: { ownership: "explicit", entries: { main: {}, other: {} } },
      messages: { responseUsage: "full" },
      models: { providers: { fixture: { baseUrl: "https://fixture.invalid", models: [model] } } },
    } satisfies OpenClawConfig;
    const preparePricing = vi.fn(() => captureModelCostPricing(config, "/tmp/openclaw-main-agent"));
    const line = await resolveResponseUsageLine({
      config,
      preparePricing,
      usage,
      provider: "fixture",
      model: "priced",
    });

    expect(preparePricing).toHaveBeenCalledTimes(preparations);
    expect(line).toContain("Usage:");
    if (expected) {
      expect(line).toContain(expected);
    } else {
      expect(line).not.toContain("est $");
    }
  },
);

it.each(["off", "tokens"] as const)("hides cost-only usage in %s mode", async (mode) => {
  expect(
    await resolveResponseUsageLine({
      preparePricing: () => captureModelCostPricing({}, "/tmp/openclaw-main-agent"),
      config: { messages: { responseUsage: mode } },
      usage: { cost: { total: 0.25 } },
    }),
  ).toBeUndefined();
});

it("decorates a completed source reply and keeps its private final separate", () => {
  const mirror = {
    sessionKey: "agent:main:telegram:direct:123",
    agentId: "main",
    text: "message tool reply",
    idempotencyKey: "run-1:internal-source-reply:0",
  };
  const payload = setReplyPayloadMetadata(
    { text: "message tool reply" },
    { deliverDespiteSourceReplySuppression: true, sourceReplyTranscriptMirror: mirror },
  );

  const privateFinal = { text: "private final" };
  const [updated, untouchedPrivateFinal] = appendUsageLine([payload, privateFinal], usageLine, {
    completedSourceReply: true,
  });

  expect(updated).toEqual({ text: "message tool reply\nUsage: 12 in / 3 out" });
  expect(untouchedPrivateFinal).toBe(privateFinal);
  expect(getReplyPayloadMetadata(privateFinal)).toBeUndefined();
  expect(getReplyPayloadMetadata(expectDefined(updated, "updated test invariant"))).toMatchObject({
    deliverDespiteSourceReplySuppression: true,
    sourceReplyTranscriptMirror: { ...mirror, text: "message tool reply\nUsage: 12 in / 3 out" },
  });
});
