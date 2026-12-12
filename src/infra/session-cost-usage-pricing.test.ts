import { expect, it } from "vitest";
import {
  applyUsageCostEstimate,
  needsUsageCostEstimate,
  parseUsageCostTranscriptRecord,
  readLargeUsageCostTranscriptRecord,
} from "./session-cost-usage-pricing.js";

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

it("prices a committed compaction's persisted summary usage without a message row", () => {
  const entry = parseUsageCostTranscriptRecord({
    type: "compaction",
    timestamp: "2026-01-01T00:00:00.000Z",
    provider: "anthropic",
    model: "claude-fixture",
    usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 0, total: 125 },
  });
  expect(entry).toMatchObject({
    role: undefined,
    provider: "anthropic",
    model: "claude-fixture",
    toolNames: [],
    toolResultCounts: { total: 0, errors: 0 },
  });
  expect(entry?.usage).toMatchObject({ input: 100, output: 20, cacheRead: 5, total: 125 });
});

it("ignores a compaction row that persisted no summary usage", () => {
  expect(
    parseUsageCostTranscriptRecord({
      type: "compaction",
      timestamp: "2026-01-01T00:00:00.000Z",
      summary: "Prepared summary.",
    }),
  ).toBeNull();
});

it("counts a large compaction record's persisted usage without a message row", () => {
  const event = {
    type: "compaction",
    timestamp: "2026-01-01T00:00:00.000Z",
    provider: "anthropic",
    model: "claude-fixture",
    summary: "s".repeat(300 * 1024),
    usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 0, total: 125 },
  };
  const parsed = parseUsageCostTranscriptRecord(event);
  expect(parsed?.usage).toMatchObject({ input: 100, output: 20, cacheRead: 5, total: 125 });
  expect(readLargeUsageCostTranscriptRecord(JSON.stringify(event)).usage).toEqual(parsed);
});

it.each([
  [
    "estimates a compaction's cost from the catalog when the provider billed none",
    { input: 1_000, output: 20, total: 1_020 },
    flatPricing,
    0.00104,
  ],
  [
    "keeps a multi-call compaction sum explicitly unpriced across a tier boundary",
    { input: 1_200, output: 40, total: 1_240, cost: { total: 0, status: "unavailable" } },
    tieredPricing,
    0,
  ],
  [
    "keeps an interrupted compaction's retry price unavailable",
    { input: 600, output: 20, total: 620, cost: { total: 0, status: "unavailable" } },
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
