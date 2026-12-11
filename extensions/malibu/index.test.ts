import assert from "node:assert/strict";
import {
  createRuntimeEnv,
  registerSingleProviderPlugin,
  resolveProviderPluginChoice,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolveAgentModelPrimaryValue } from "openclaw/plugin-sdk/provider-onboard";
import { buildOpenAICompletionsParams } from "openclaw/plugin-sdk/provider-transport-runtime";
import { expect, it, vi } from "vitest";
import plugin from "./index.js";
import { buildMalibuProvider, MALIBU_DEFAULT_MODEL_REF } from "./models.js";

it("registers API-key onboarding with the default model and connection", async () => {
  const provider = await registerSingleProviderPlugin(plugin);
  expect(provider.id).toBe("malibu");
  expect(provider.envVars).toEqual(["MALIBU_API_KEY"]);
  const method = resolveProviderPluginChoice({
    providers: [provider],
    choice: "malibu-api-key",
  })?.method;
  expect(method?.starterModel).toBe(MALIBU_DEFAULT_MODEL_REF);
  assert(method?.runNonInteractive, "Missing Malibu API-key onboarding");
  const resolveApiKey = vi.fn(async () => ({ key: "synthetic-key", source: "profile" as const }));
  const config = await method.runNonInteractive({
    authChoice: "malibu-api-key",
    opts: { malibuApiKey: "synthetic-key" },
    config: {},
    baseConfig: {},
    runtime: createRuntimeEnv(),
    resolveApiKey,
    toApiKeyCredential: () => null,
  });
  expect(resolveApiKey).toHaveBeenCalledWith({
    provider: "malibu",
    flagValue: "synthetic-key",
    flagName: "--malibu-api-key",
    envVar: "MALIBU_API_KEY",
  });
  expect(config?.models?.providers?.malibu).toMatchObject({
    baseUrl: "https://api.malibu.tech/v1",
    api: "openai-completions",
  });
  expect(resolveAgentModelPrimaryValue(config?.agents?.defaults?.model)).toBe(
    MALIBU_DEFAULT_MODEL_REF,
  );
  expect(config?.agents?.defaults?.models?.[MALIBU_DEFAULT_MODEL_REF]?.alias).toBe(
    "DeepSeek V4.1 Flash",
  );
});

it("publishes the default model in the static catalog without credentials", async () => {
  const provider = await registerSingleProviderPlugin(plugin);
  const catalog = await provider.staticCatalog?.run({} as never);
  assert(catalog && "provider" in catalog, "Missing static Malibu catalog");
  expect(catalog.provider.models[0]?.id).toBe("deepseek/deepseek-v4.1-flash");
});

it("sends native reasoning efforts through Chat Completions", () => {
  const provider = buildMalibuProvider();
  for (const [id, reasoning, effort] of [
    ["Solstice-AI/GLM-5.3-Flash-UNCENSORED-mlx-oQ4e-DFlash2", "off", "none"],
    ["Solstice-AI/GLM-5.3-Flash-UNCENSORED-mlx-oQ4e-DFlash2", "high", "high"],
    ["deepseek/deepseek-v4.1-flash", "high", "high"],
    ["deepseek/deepseek-v4.1-flash", "off", "low"],
    ["moonshotai/kimi-k3.1-pro-uncensored", "off", "low"],
    ["moonshotai/kimi-k3.1-pro-uncensored", "high", "high"],
  ] as const) {
    const model = provider.models.find((entry) => entry.id === id);
    assert(model, `Missing Malibu model ${id}`);
    const payload = buildOpenAICompletionsParams(
      {
        ...model,
        input: model.input.filter((input) => input === "text" || input === "image"),
        provider: "malibu",
        baseUrl: provider.baseUrl,
        api: "openai-completions",
      },
      { messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
      { reasoning, sessionId: "synthetic-session", maxTokens: 1024 },
    );
    expect(payload.reasoning_effort).toBe(effort);
    expect(payload).not.toHaveProperty("store");
  }
});
