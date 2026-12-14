import assert from "node:assert/strict";
import * as llm from "openclaw/plugin-sdk/llm";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolveAgentModelPrimaryValue } from "openclaw/plugin-sdk/provider-onboard";
import { buildOpenAICompletionsParams } from "openclaw/plugin-sdk/provider-transport-runtime";
import { expect, it } from "vitest";
import plugin from "./index.js";
import { UPSTAGE_DEFAULT_MODEL_REF } from "./models.js";
import { applyUpstageConfig } from "./onboard.js";
import { buildUpstageProvider } from "./provider-catalog.js";

it("applies the Upstage catalog without replacing an existing primary model", () => {
  const result = applyUpstageConfig({
    agents: { defaults: { model: { primary: "openai/gpt-5.5" } } },
  });

  expect(resolveAgentModelPrimaryValue(result.agents?.defaults?.model)).toBe("openai/gpt-5.5");
  expect(result.agents?.defaults?.models?.[UPSTAGE_DEFAULT_MODEL_REF]).toEqual({
    alias: "Solar Pro 4",
  });
});

it("uses Upstage's reasoning effort mapping on registered catalog models", async () => {
  const provider = await registerSingleProviderPlugin(plugin);
  expect(provider.id).toBe("upstage");
  expect(provider.docsPath).toBe("/providers/upstage");

  const catalog = buildUpstageProvider();
  expect(catalog.baseUrl).toBe("https://api.upstage.ai/v1");
  const definition = catalog.models.find((model) => model.id === "solar-pro-4");
  assert(definition, "Upstage catalog did not provide solar-pro-4");
  const model = {
    ...definition,
    api: "openai-completions",
    baseUrl: catalog.baseUrl,
    provider: "upstage",
  } as llm.Model<"openai-completions">;
  const context = {
    systemPrompt: "system",
    messages: [{ role: "user", content: "hi", timestamp: 1 }],
  } as llm.Context;

  const high = buildOpenAICompletionsParams(model, context, {
    maxTokens: 2048,
    reasoning: "high",
  } as never) as Record<string, unknown>;
  expect(high.reasoning_effort).toBe("high");

  const off = buildOpenAICompletionsParams(model, context, {
    maxTokens: 2048,
    reasoning: "off",
  } as never) as Record<string, unknown>;
  expect(off.reasoning_effort).toBe("none");
  expect(off.max_tokens).toBe(2048);
});
