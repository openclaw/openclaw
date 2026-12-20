import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it } from "vitest";
import plugin from "./index.js";

describe("vercel ai gateway thinking profile", () => {
  async function registerGateway() {
    const { providers } = await registerProviderPlugin({
      plugin,
      id: "vercel-ai-gateway",
      name: "Vercel AI Gateway Provider",
    });
    return requireRegisteredProvider(providers, "vercel-ai-gateway");
  }

  async function resolveThinkingProfile(modelId: string) {
    return (await registerGateway()).resolveThinkingProfile?.({
      provider: "vercel-ai-gateway",
      modelId,
    });
  }

  it("exposes Codex xhigh through the OpenAI upstream prefix", async () => {
    expect(await resolveThinkingProfile("openai/gpt-5.3-codex-spark")).toStrictEqual({
      levels: ["off", "minimal", "low", "medium", "high", "xhigh"].map((id) => ({ id })),
    });
  });

  it("reads OpenAI upstream efforts from the vendor row", async () => {
    expect(await resolveThinkingProfile("openai/gpt-6.2-sol")).toStrictEqual({
      levels: ["off", "low", "medium", "high", "xhigh"].map((id) => ({ id })),
      defaultLevel: "medium",
    });
  });

  it("reuses Claude thinking defaults for trusted Anthropic upstream refs", async () => {
    expect(await resolveThinkingProfile("anthropic/claude-opus-4.6")).toStrictEqual({
      levels: ["off", "minimal", "low", "medium", "high", "adaptive"].map((id) => ({ id })),
      defaultLevel: "adaptive",
    });
  });

  it("accepts the selected default only on the direct embedded Opus 4.6 route", async () => {
    const provider = await registerGateway();
    const route = {
      provider: provider.id,
      modelId: "anthropic/claude-opus-4.6",
      api: "anthropic-messages",
      baseUrl: "https://ai-gateway.vercel.sh/",
      agentRuntime: "openclaw",
      reasoning: true,
      modelProfileDefaultThinkingLevel: "low",
    } as const;
    for (const baseUrl of [
      route.baseUrl,
      "https://ai-gateway.vercel.sh/v1",
      " https://ai-gateway.vercel.sh/v1/ ",
    ]) {
      expect(provider.resolveThinkingProfile?.({ ...route, baseUrl })).toMatchObject({
        defaultLevel: "adaptive",
        requestedDefaultLevel: "low",
      });
    }
    expect(
      provider.resolveThinkingProfile?.({
        ...route,
        params: { canonicalModelId: "claude-opus-4-6" },
      }),
    ).toMatchObject({ requestedDefaultLevel: "low" });
    expect(
      provider.resolveThinkingProfile?.({
        ...route,
        params: { canonicalModelId: "claude-haiku-4-5" },
      }),
    ).toBeUndefined();
    for (const change of [
      { params: { canonicalModelId: "claude-sonnet-4-6" } },
      { provider: "anthropic" },
      { modelId: "anthropic/claude-opus-4-6" },
      { modelId: "anthropic/claude-opus-4.6-preview" },
      { modelId: "anthropic/claude-sonnet-4.6" },
      { api: "openai-completions" },
      { api: undefined },
      { baseUrl: "https://ai-gateway.vercel.sh.example/v1" },
      { baseUrl: "http://ai-gateway.vercel.sh/v1" },
      { baseUrl: "https://ai-gateway.vercel.sh:8443/v1" },
      { baseUrl: "https://ai-gateway.vercel.sh/proxy/v1" },
      { baseUrl: "https://ai-gateway.vercel.sh/v1/messages" },
      { baseUrl: "https://ai-gateway.vercel.sh/v1/v1" },
      { baseUrl: "https://ai-gateway.vercel.sh/v1?route=other" },
      { baseUrl: "https://ai-gateway.vercel.sh/v1#other" },
      { baseUrl: undefined },
      { agentRuntime: "claude-cli" },
      { reasoning: false },
      { modelProfileDefaultThinkingLevel: undefined },
    ]) {
      const result = provider.resolveThinkingProfile?.({ ...route, ...change });
      expect(result).toMatchObject({ defaultLevel: "adaptive" });
      expect(result).not.toHaveProperty("requestedDefaultLevel");
    }
  });

  it("falls through for unsupported OpenAI or untrusted namespaced refs", async () => {
    expect(await resolveThinkingProfile("openai/gpt-4.1")).toBeUndefined();
    expect(await resolveThinkingProfile("anthropic/claude-3-5-sonnet")).toBeUndefined();
    expect(await resolveThinkingProfile("acme/gpt-5.4")).toBeUndefined();
  });
});
