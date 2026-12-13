import { assert, expect, it } from "vitest";
import { COMPACTION_ATTEMPT_CUSTOM_TYPE } from "../sessions/compaction-attempt-receipt.js";
import {
  applyUsageCostEstimate,
  needsUsageCostEstimate,
  parseUsageCostTranscriptRecord,
  readLargeUsageCostTranscriptRecord,
} from "./session-cost-usage-pricing.js";
import { usageEntryTotals } from "./session-cost-usage-rollup-scan.js";

const flatPricing = { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 };
const tier = (rate: number, range: [number, number]) => ({
  input: rate,
  output: rate * 2,
  cacheRead: rate / 2,
  cacheWrite: 0,
  range,
});
const tieredPricing = {
  ...flatPricing,
  tieredPricing: [tier(1, [0, 1_000]), tier(2, [1_000, 100_000])],
};
const latestCall = { state: "available", promptTokens: 600, totalTokens: 610 };
const call = (type: string, name: string) => ({ type, name });
function tools(
  name: string,
  message: Record<string, unknown> | unknown[],
  toolNames: string[],
  total = 0,
  errors = 0,
) {
  return {
    name,
    message: Array.isArray(message) ? { content: message } : message,
    toolNames,
    toolResultCounts: { total, errors },
  };
}

it.each([
  tools("trimmed primary name wins", { toolName: " weather ", tool_name: "ignored" }, ["weather"]),
  tools("legacy top-level alias", { tool_name: "notes" }, ["notes"]),
  tools(
    "canonical, padded and legacy call types",
    [
      call("tool_use", "read"),
      call("toolcall", "exec"),
      call("tool_call", "write"),
      call(" toolCall ", "padded"),
      call("toolUse", "legacy"),
      call("tool_call", ""),
    ],
    ["read", "exec", "write", "padded", "legacy"],
  ),
  tools("blank name ignores alias", { toolName: " ", tool_name: "ignored", content: [] }, []),
  tools(
    "mixed calls and recognized results with explicit errors",
    [
      null,
      "ignore",
      call("toolCall", "read"),
      { type: "tool_result" },
      { type: " TOOL_RESULT ", is_error: true },
      { type: "tool_result_error" },
      { type: "toolResult", is_error: true },
      { type: "text", text: "ignore" },
    ],
    ["read"],
    3,
    1,
  ),
  tools("non-array content", { content: "nope" }, []),
])("parses tool accounting for $name", ({ message, toolNames, toolResultCounts }) => {
  const event = { message: { role: "assistant", ...message } };
  const entry = parseUsageCostTranscriptRecord(event);
  expect(entry).toMatchObject({ toolNames, toolResultCounts });
  expect(readLargeUsageCostTranscriptRecord(JSON.stringify(event)).usage).toEqual(entry);
});

it("counts a Code Mode inner call as its own tool, not the exec wrapper", () => {
  const wrapper = {
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", id: "c1", name: " exec ", arguments: { code: "await read()" } },
        { type: "toolCall", id: "c2", name: "exec", arguments: { command: "ls" } },
      ],
    },
  };
  const inner = {
    message: {
      role: "custom",
      customType: "openclaw.nested-tool.v1",
      details: { toolName: "read", toolCallId: "n1", parentToolCallId: "c1" },
      timestamp: 1,
    },
  };
  for (const [event, expected] of [
    [wrapper, ["exec"]],
    [inner, ["read"]],
  ] as const) {
    const parsed = parseUsageCostTranscriptRecord(event);
    expect(parsed?.toolNames).toEqual(expected);
    expect(readLargeUsageCostTranscriptRecord(JSON.stringify(event)).usage).toEqual(parsed);
  }
});

function estimate(usage: Record<string, unknown>, cost: typeof flatPricing) {
  const entry = parseUsageCostTranscriptRecord({ message: { role: "assistant", usage } });
  if (!needsUsageCostEstimate(entry)) {
    throw new Error("expected an unpriced usage entry");
  }
  return applyUsageCostEstimate(entry, () => cost).costTotal;
}

it.each([
  ["ambiguous multi-call tier", 1_200, tieredPricing, undefined],
  ["multi-call lowest tier", 900, tieredPricing, 0.00094],
  ["single-call tier", 600, tieredPricing, 0.00064],
])("%s", (_name, input, cost, expected) => {
  const total = estimate({ input, output: 20, contextUsage: latestCall }, cost);
  expect(total).toEqual(expected === undefined ? undefined : expect.closeTo(expected, 8));
});

const summaryUsage = {
  input: 100,
  output: 20,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 120,
  cost: { input: 0.1, output: 0.04, cacheRead: 0, cacheWrite: 0, total: 0.14, status: "complete" },
};

it.each([
  [
    "a committed compaction",
    { type: "compaction", provider: "fixture", model: "summary-model", usage: summaryUsage },
  ],
  [
    "a compaction that committed nothing",
    {
      type: "custom",
      customType: COMPACTION_ATTEMPT_CUSTOM_TYPE,
      data: { provider: "fixture", model: "summary-model", usage: summaryUsage },
    },
  ],
])("bills the summary requests of %s without counting a message", (_name, event) => {
  const record = { id: "entry", timestamp: "2026-01-01T00:00:00.000Z", ...event };
  const parsed = parseUsageCostTranscriptRecord(record);
  expect(parsed?.role).toBeUndefined();
  expect(parsed).toMatchObject({
    provider: "fixture",
    model: "summary-model",
    costTotal: 0.14,
    usage: { input: 100, output: 20 },
    toolNames: [],
    toolResultCounts: { total: 0, errors: 0 },
  });
  const large = { ...record, summary: "s".repeat(300 * 1024) };
  expect(readLargeUsageCostTranscriptRecord(JSON.stringify(large)).usage).toEqual(
    parseUsageCostTranscriptRecord(large),
  );
});

it.each([
  ["a compaction without usage", { type: "compaction", summary: "Prepared summary." }],
  [
    "an attempt receipt without usage",
    { type: "custom", customType: COMPACTION_ATTEMPT_CUSTOM_TYPE, data: { provider: "fixture" } },
  ],
  [
    "another custom entry carrying usage-shaped data",
    { type: "custom", customType: "openclaw.cache-ttl", data: { usage: summaryUsage } },
  ],
])("ignores %s", (_name, event) => {
  expect(parseUsageCostTranscriptRecord(event)).toBeNull();
  const large = { ...event, padding: "p".repeat(300 * 1024) };
  expect(readLargeUsageCostTranscriptRecord(JSON.stringify(large)).usage).toBeNull();
});

it("counts an idle summary without a call price as missing cost, not as free", () => {
  const parsed = parseUsageCostTranscriptRecord({
    type: "compaction",
    provider: "openai",
    model: "gpt-5.6",
    usage: {
      ...summaryUsage,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, status: "unavailable" },
    },
  });
  expect(needsUsageCostEstimate(parsed)).toBe(false);
  assert(parsed);
  expect(usageEntryTotals(parsed)).toMatchObject({
    totalTokens: 120,
    totalCost: 0,
    missingCostEntries: 1,
    missingCostByModel: { "openai/gpt-5.6": 1 },
  });
});

const unbilledCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

it.each([
  [
    "estimates a compaction's cost from the catalog when the provider billed none",
    {
      input: 1_000,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1_020,
      cost: unbilledCost,
    },
    flatPricing,
    0.00104,
  ],
  [
    "keeps a multi-call compaction sum explicitly unpriced across a tier boundary",
    {
      input: 1_200,
      output: 40,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1_240,
      cost: { ...unbilledCost, status: "unavailable" },
    },
    tieredPricing,
    0,
  ],
  [
    "keeps an interrupted compaction's retry price unavailable",
    {
      input: 600,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 620,
      cost: { ...unbilledCost, status: "unavailable" },
    },
    flatPricing,
    0,
  ],
])("%s", (_name, usage, cost, expected) => {
  const entry = parseUsageCostTranscriptRecord({
    type: "compaction",
    provider: "anthropic",
    model: "claude-fixture",
    usage,
  });
  if (needsUsageCostEstimate(entry)) {
    expect(applyUsageCostEstimate(entry, () => cost).costTotal).toBeCloseTo(expected, 8);
  } else {
    expect(entry?.costBreakdown?.status).toBe("unavailable");
    expect(entry?.costTotal).toBe(expected);
  }
});
