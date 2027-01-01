import type { Model } from "@openclaw/llm-core";
import { expect, it } from "vitest";
import {
  applyAnthropicThinkingOptions,
  resolveAnthropicTransportOptions,
} from "./anthropic-transport-options.js";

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

it.each([undefined, Number.NaN, 0, -10, -Infinity, Infinity])(
  "preserves the provider budget for manual thinking with capacity %s",
  (maxTokens) => {
    const selected = Object.assign(model("claude-3-7-sonnet-20250219"), { maxTokens });
    const resolved = { maxTokens: 360 };
    applyAnthropicThinkingOptions(selected, resolved, { reasoning: "low" }, "provider");
    expect(resolved).toMatchObject({ maxTokens: 360, thinkingEnabled: false });
  },
);
