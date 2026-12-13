import { clampThinkingLevel, type Model } from "openclaw/plugin-sdk/llm";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { describeVllmProviderDiscoveryContract } from "openclaw/plugin-sdk/provider-test-contracts";
import { describe, expect, it } from "vitest";
import vllmPlugin from "./index.js";

describeVllmProviderDiscoveryContract({
  load: () => import("./index.js"),
});

describe("vLLM provider registration", () => {
  it("keeps refresh advice without mistaking setup metadata for a discovery key", async () => {
    const provider = await registerSingleProviderPlugin(vllmPlugin);
    const context = { provider: "vllm", modelId: "typo", env: { VLLM_API_KEY: " " } };
    for (const config of [
      {},
      { auth: { profiles: { "vllm:default": { provider: "vllm", mode: "api_key" as const } } } },
      { models: { providers: { vllm: { baseUrl: "http://localhost:8000/v1", models: [] } } } },
    ]) {
      const hint = provider.buildUnknownModelHint?.({ ...context, config });
      expect(hint).toContain("models list --refresh --provider vllm");
      expect(hint).toContain("If no key is configured");
    }
    expect(
      provider.buildUnknownModelHint?.({ ...context, env: { VLLM_API_KEY: "vllm-local" } }),
    ).toBeUndefined();
  });

  it.each([
    ["xhigh", "HIGH"],
    ["max", "MAX"],
  ] as const)("preserves mapped %s through session capability clamping", async (level, effort) => {
    const provider = await registerSingleProviderPlugin(vllmPlugin);
    const model: Model<"openai-completions"> = {
      id: "qwen3:8b",
      name: "Qwen",
      provider: "vllm",
      api: "openai-completions",
      baseUrl: "http://localhost:8000/v1",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      maxTokens: 1024,
      compat: {
        thinkingFormat: "qwen-chat-template",
        supportedReasoningEfforts: ["LOW", "HIGH", "MAX"],
        reasoningEffortMap: { low: "LOW", xhigh: "HIGH", max: "MAX" },
      },
    };
    const normalized = provider.normalizeResolvedModel?.({
      provider: "vllm",
      modelId: model.id,
      model,
    });
    const prepared = { ...model, thinkingLevelMap: normalized?.thinkingLevelMap };
    const selected = clampThinkingLevel(prepared, level);
    expect(selected).toBe(level);
    expect(prepared.thinkingLevelMap?.[level]).toBe(effort);
  });

  // Proves that the plugin registers the hook. The direct policy tests in
  // provider-policy-api.test.ts do not prove registration.
  it("exposes the binary thinking profile hook", async () => {
    const provider = await registerSingleProviderPlugin(vllmPlugin);

    expect(
      provider.resolveThinkingProfile?.({
        provider: "vllm",
        modelId: "Qwen/Qwen3-8B",
        reasoning: true,
        compat: { thinkingFormat: "qwen-chat-template" },
      }),
    ).toEqual({
      levels: [{ id: "off" }, { id: "low", label: "on" }],
      defaultLevel: "off",
    });
  });
});
