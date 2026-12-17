import assert from "node:assert/strict";
import * as llm from "openclaw/plugin-sdk/llm";
import {
  createRuntimeEnv,
  registerSingleProviderPlugin,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  resolveAgentModelPrimaryValue,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/provider-onboard";
import { buildOpenAICompletionsParams } from "openclaw/plugin-sdk/provider-transport-runtime";
import { expect, it } from "vitest";
import plugin from "./index.js";
import { UPSTAGE_DEFAULT_MODEL_REF } from "./models.js";
import { applyUpstageConfig } from "./onboard.js";
import { buildUpstageProvider } from "./provider-catalog.js";

async function runNonInteractiveSetup(config: OpenClawConfig) {
  const provider = await registerSingleProviderPlugin(plugin);
  const method = provider.auth.find((entry) => entry.id === "api-key");
  assert(method?.runNonInteractive, "expected Upstage non-interactive API-key auth");
  const result = await method.runNonInteractive({
    authChoice: "upstage-api-key",
    config,
    baseConfig: config,
    opts: {},
    runtime: createRuntimeEnv(),
    resolveApiKey: async () => ({ key: "synthetic-upstage-key", source: "profile" }),
    toApiKeyCredential: () => null,
  });
  assert(result, "Upstage non-interactive setup returned no config");
  return result;
}

it("applies the Upstage catalog without replacing an existing primary model", () => {
  const result = applyUpstageConfig({
    agents: { defaults: { model: { primary: "openai/gpt-5.5" } } },
  });

  expect(resolveAgentModelPrimaryValue(result.agents?.defaults?.model)).toBe("openai/gpt-5.5");
  expect(result.agents?.defaults?.models?.[UPSTAGE_DEFAULT_MODEL_REF]).toEqual({
    alias: "Solar Pro 4",
  });
});

it("preserves the existing primary and custom Upstage endpoint during non-interactive setup", async () => {
  const existingRow = {
    id: "solar-pro-4-custom",
    name: "Solar Pro 4 (Proxy)",
    reasoning: true,
    input: ["text"],
    contextWindow: 524288,
    maxTokens: 131072,
    cost: { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0 },
  };
  const config: OpenClawConfig = {
    agents: {
      defaults: {
        model: { primary: "openai/gpt-5.5" },
        models: { "openai/gpt-5.5": {} },
      },
    },
    models: {
      mode: "replace",
      providers: {
        upstage: {
          baseUrl: "https://solar-proxy.example.test/v1",
          api: "openai-completions",
          models: [existingRow],
        },
      },
    },
  };

  const result = await runNonInteractiveSetup(config);

  expect(resolveAgentModelPrimaryValue(result.agents?.defaults?.model)).toBe("openai/gpt-5.5");
  expect(result.models?.providers?.upstage?.baseUrl).toBe("https://solar-proxy.example.test/v1");
  expect(result.models?.providers?.upstage?.models).toEqual([existingRow]);
});

it("does not materialize manifest catalog rows into saved config during setup", async () => {
  const config: OpenClawConfig = { models: { mode: "replace" } };
  const result = await runNonInteractiveSetup(config);

  expect(result.models?.providers?.upstage?.baseUrl).toBe("https://api.upstage.ai/v1");
  expect(result.models?.providers?.upstage?.models ?? []).toEqual([]);
  expect(resolveAgentModelPrimaryValue(result.agents?.defaults?.model)).toBe(
    UPSTAGE_DEFAULT_MODEL_REF,
  );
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
