import type { Model } from "@openclaw/llm-core";
import { expect, it } from "vitest";
import { resolveAnthropicTransportOptions } from "./anthropic-transport-options.js";

const model = (id: string): Model<"anthropic-messages"> => ({
  id,
  name: id,
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 128_000,
});

it.each([
  ["claude-fable-5-2", 128_000],
  ["claude-zzz-9-9", 128_000],
  ["claude-opus-5-5", 128_000],
  ["claude-sonnet-4-6", 32_000],
])("uses the catalog output cap for %s", (id, expected) => {
  expect(resolveAnthropicTransportOptions(model(id), {}).maxTokens).toBe(expected);
});

it.each([
  ["declared", "configured", 65_536, 65_536],
  ["listed", "discovered", 65_536, 65_536],
  ["small", "configured", 8192, 8192],
  ["default", undefined, 65_536, 32_000],
] as const)(
  "uses %s output limits without expanding a declaration for thinking",
  (id, source, maxTokens, off) => {
    const selected = { ...model(id), provider: "custom", maxTokens, maxTokensSource: source };
    expect(resolveAnthropicTransportOptions(selected, { reasoning: "off" }).maxTokens).toBe(off);
    const thinking = resolveAnthropicTransportOptions(selected, { reasoning: "max" });
    expect(thinking.maxTokens).toBe(source ? maxTokens : 48_384);
    expect(thinking.thinkingBudgetTokens).toBe(maxTokens === 8192 ? 7168 : 16_384);
  },
);

it.each([
  ["claude-sonnet-4-6", undefined, 32_000],
  ["routed", "anthropic/claude-sonnet-4-6", 32_000],
  ["routed", "anthropic/claude-opus-5-5", 65_536],
  ["sonnet", undefined, 65_536],
] as const)("keeps the Claude contract for %s / %s", (id, canonicalModelId, expected) => {
  const selected = {
    ...model(id),
    maxTokens: 65_536,
    maxTokensSource: "configured",
    params: { canonicalModelId },
  };
  expect(resolveAnthropicTransportOptions(selected, { reasoning: "off" }).maxTokens).toBe(expected);
});

it("preserves an explicit override and its legacy thinking expansion", () => {
  const selected = { ...model("custom-model"), maxTokens: 65_536, maxTokensSource: "configured" };
  expect(
    resolveAnthropicTransportOptions(selected, { maxTokens: 4096, reasoning: "off" }).maxTokens,
  ).toBe(4096);
  expect(
    resolveAnthropicTransportOptions(selected, { maxTokens: 4096, reasoning: "low" }).maxTokens,
  ).toBe(6144);
});
