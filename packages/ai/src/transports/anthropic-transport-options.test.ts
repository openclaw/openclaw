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

it("keeps undeclared compatible output budgets conservative", () => {
  const selected = { ...model("custom-model"), provider: "custom", maxTokens: 65_536 };
  expect(resolveAnthropicTransportOptions(selected, { reasoning: "off" }).maxTokens).toBe(32_000);
  expect(resolveAnthropicTransportOptions(selected, { reasoning: "max" }).maxTokens).toBe(48_384);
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
