import type { Model } from "@openclaw/llm-core";
import { expect, it } from "vitest";
import { resolveAnthropicTransportOptions } from "./anthropic-transport-options.js";
import { modelRequestBodyState } from "./model-request-body.js";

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

it("inherits the same request-body state without enabling generic encoding", () => {
  const options = {};
  const state = modelRequestBodyState(options);
  state.runPolicyValidation = (prepare) => prepare();
  const resolved = resolveAnthropicTransportOptions(model("claude-sonnet-4-6"), options);
  expect(modelRequestBodyState(resolved)).toBe(state);
  expect(state.enabled).toBeUndefined();
});

it.each([
  ["claude-fable-5-2", 128_000],
  ["claude-zzz-9-9", 128_000],
  ["claude-opus-5-5", 128_000],
  ["claude-sonnet-4-6", 32_000],
])("uses the catalog output cap for %s", (id, expected) => {
  expect(resolveAnthropicTransportOptions(model(id), {}).maxTokens).toBe(expected);
});
