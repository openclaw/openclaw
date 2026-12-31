import { expect, it } from "vitest";
import { COMPACTION_ATTEMPT_CUSTOM_TYPE } from "../agents/usage.js";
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

it("bills a compaction summary receipt at its charge time without counting a message", () => {
  const receipt = (cost: Record<string, unknown>) =>
    parseUsageCostTranscriptRecord({
      type: "custom",
      customType: COMPACTION_ATTEMPT_CUSTOM_TYPE,
      timestamp: "2026-12-12T00:00:00.000Z",
      data: {
        usage: { input: 600, output: 20, totalTokens: 620, cost },
        provider: "openai",
        model: "summary-model",
        timestamp: Date.UTC(2026, 11, 10),
      },
    });
  expect(receipt({ input: 0.0006, output: 0.00004, total: 0.00064 })).toMatchObject({
    role: undefined,
    timestamp: new Date(Date.UTC(2026, 11, 10)),
    provider: "openai",
    model: "summary-model",
    costTotal: 0.00064,
    usage: { input: 600, output: 20, total: 620 },
  });
  expect(needsUsageCostEstimate(receipt({ total: 0, status: "unavailable" }))).toBe(false);
});

it("projects compaction receipts and omits other custom data in large records", () => {
  const make = (total: number, extra?: Record<string, unknown>) => ({
    type: "custom",
    customType: COMPACTION_ATTEMPT_CUSTOM_TYPE,
    timestamp: "2026-12-12T00:00:00.000Z",
    data: {
      usage: { input: 600, output: 20, totalTokens: 620, cost: { total } },
      provider: "openai",
      model: "summary-model",
      timestamp: Date.UTC(2026, 11, 10),
      ...extra,
    },
  });
  const read = (event: unknown, includeTools = true) =>
    readLargeUsageCostTranscriptRecord(JSON.stringify(event), includeTools);
  const large = make(0.00064, { summary: "x".repeat(20_000) });
  const got = read(large);
  expect(got).toStrictEqual({ event: make(0.00064), usage: parseUsageCostTranscriptRecord(large) });
  expect(read(large, false)).toStrictEqual(got);
  expect(JSON.stringify(got)).toBe(JSON.stringify(read(make(0.00064, { summary: "y" }))));
  expect(JSON.stringify(got)).not.toBe(JSON.stringify(read(make(0.001, { summary: "y" }))));
  for (const data of [null, []]) {
    const malformed = { type: "custom", customType: COMPACTION_ATTEMPT_CUSTOM_TYPE, data };
    expect(parseUsageCostTranscriptRecord(malformed)).toBeNull();
    expect(read(malformed)).toStrictEqual({
      event: { type: "custom", customType: COMPACTION_ATTEMPT_CUSTOM_TYPE },
      usage: null,
    });
  }
  const other = read({ type: "custom", customType: "other", data: { blob: "x".repeat(20_000) } });
  expect(other).toStrictEqual({ event: { type: "custom", customType: "other" }, usage: null });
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
