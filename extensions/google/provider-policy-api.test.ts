import { describe, expect, it, vi } from "vitest";
import {
  normalizeConfig,
  projectRealtimeVoicePublicProjection,
  resolveFastModeSupport,
  resolveModelRoutes,
  resolveThinkingProfile,
} from "./provider-policy-api.js";

vi.mock("openclaw/plugin-sdk/provider-stream-shared", () => {
  throw new Error("Google provider policy must not load the streaming SDK");
});

function createModel(
  id: string,
  name = "Gemini 3 Pro",
): Parameters<typeof normalizeConfig>[0]["providerConfig"]["models"][number] {
  return {
    id,
    name,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 65_536,
  };
}

function thinking(modelId: string) {
  return resolveThinkingProfile({ provider: "google", modelId, reasoning: false });
}

describe("google provider policy public artifact", () => {
  it("normalizes Google provider config without loading the full provider plugin", () => {
    const providerConfig = {
      baseUrl: "https://generativelanguage.googleapis.com",
      api: "google-generative-ai" as const,
      apiKey: "GEMINI_API_KEY",
      models: [createModel("gemini-3-pro")],
    };
    const expected = {
      ...providerConfig,
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      models: [createModel("gemini-3.1-pro-preview")],
    };
    expect(normalizeConfig({ provider: "google", providerConfig })).toEqual(expected);
  });

  it("preserves explicit OpenAI-compatible Google endpoints during normalization", () => {
    expect(
      normalizeConfig({
        provider: "google",
        providerConfig: {
          baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
          api: "openai-completions",
          models: [],
        },
      }),
    ).toEqual({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      api: "openai-completions",
      models: [],
    });
  });

  it("normalizes retired Google model ids even for explicit OpenAI-compatible endpoints", () => {
    expect(
      normalizeConfig({
        provider: "google",
        providerConfig: {
          baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
          api: "openai-completions",
          models: [createModel("google/gemini-3-pro-preview")],
        },
      }),
    ).toEqual({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      api: "openai-completions",
      models: [createModel("google/gemini-3.1-pro-preview")],
    });
  });

  it("normalizes retired Gemini CLI config model ids before emission", () => {
    const baseUrl = "openclaw://google-gemini-cli";
    expect(
      normalizeConfig({
        provider: "google-gemini-cli",
        providerConfig: {
          baseUrl,
          models: [createModel("google/gemini-3-pro-preview", "Gemini CLI 3 Pro")],
        },
      }),
    ).toEqual({
      baseUrl,
      models: [createModel("google/gemini-3.1-pro-preview", "Gemini CLI 3 Pro")],
    });
  });

  it("preserves Gemini 3 thinking levels when catalog reasoning metadata is stale", () => {
    expect(
      resolveThinkingProfile({
        provider: "google",
        modelId: "gemini-3-flash-preview",
        reasoning: false,
      }),
    ).toEqual({
      levels: [
        { id: "off" },
        { id: "minimal" },
        { id: "low" },
        { id: "medium" },
        { id: "adaptive" },
        { id: "high" },
      ],
      preserveWhenCatalogReasoningFalse: true,
    });
  });

  it("preserves provider-prefixed Gemini 3 thinking levels when catalog reasoning metadata is stale", () => {
    expect(
      resolveThinkingProfile({
        provider: "google",
        modelId: "google/gemini-3-flash-preview",
        reasoning: false,
      }),
    ).toMatchObject({
      levels: expect.arrayContaining([{ id: "low" }, { id: "medium" }, { id: "adaptive" }]),
      preserveWhenCatalogReasoningFalse: true,
    });
  });

  it("preserves normalized Gemini 3 aliases when catalog reasoning metadata is stale", () => {
    expect(thinking("google/gemini-3-pro")).toEqual({
      levels: [{ id: "off" }, { id: "low" }, { id: "medium" }, { id: "adaptive" }, { id: "high" }],
      preserveWhenCatalogReasoningFalse: true,
    });
  });

  it.each(["gemini-4-argon", "google/gemini-4-argon"])(
    "keeps the Gemini 4 thinking profile for %s despite stale catalog reasoning",
    (modelId) => {
      expect(thinking(modelId)?.preserveWhenCatalogReasoningFalse).toBe(true);
    },
  );

  it("honors catalog reasoning=false for non-thinking-level Google models", () => {
    expect(thinking("gemma-4-26b-a4b-it")).toBeUndefined();
  });

  const studio = "https://generativelanguage.googleapis.com/v1beta";
  it.each([
    [{ modelId: "gemini-2.5-flash", api: "google-generative-ai", baseUrl: studio }, true],
    [
      {
        modelId: "gemini-2.5-flash",
        api: "google-interactions",
        baseUrl: studio,
        runtimeId: "openclaw",
      },
      true,
    ],
    [{ modelId: "gemini-2.5-flash" }, undefined],
    [{ modelId: "gemma-4-26b-a4b-it", api: "google-generative-ai", baseUrl: studio }, false],
    [
      {
        modelId: "gemini-2.5-flash",
        api: "google-generative-ai",
        baseUrl: "https://us-central1-aiplatform.googleapis.com/v1",
      },
      false,
    ],
    [
      { modelId: "gemini-2.5-flash", api: "google-interactions", runtimeId: "google-gemini-cli" },
      false,
    ],
    [
      { modelId: "gemini-2.5-flash", api: "google-interactions", params: { serviceTier: "flex" } },
      false,
    ],
  ])("resolves Fast support for %o", (ctx, expected) => {
    const requestCapabilities = { endpointClass: "default", allowsAnthropicServiceTier: false };
    expect(resolveFastModeSupport({ provider: "google", requestCapabilities, ...ctx })).toBe(
      expected,
    );
  });
});

describe("Google AI Ultra plan routes", () => {
  const authRequirements = (modelId: string) => {
    const resolution = resolveModelRoutes({ provider: "google", modelId });
    return resolution?.kind === "routes"
      ? { ...resolution, routes: resolution.routes.map((route) => route.authRequirement) }
      : resolution;
  };

  it.each([
    "gemini-4-hydrogen",
    "gemini-4-neon",
    "gemini-4-carbon",
    "gemini-3.5-flash-lite",
    "gemini-flash-lite-latest",
  ])("serves plan model %s on the plan first and on a Gemini API key", (modelId) => {
    expect(authRequirements(modelId)).toEqual({
      kind: "routes",
      routes: ["subscription", "api-key"],
      preferredAuthRequirement: "subscription",
      keepAuthRequirement: true,
    });
  });

  it.each([
    ["gemini-4-argon", "google-interactions"],
    ["gemini-2.5-pro", "google-interactions"],
    ["gemma-4-26b-a4b-it", "google-generative-ai"],
  ])("serves non-plan model %s only with a Gemini API key", (modelId, api) => {
    const resolution = resolveModelRoutes({ provider: "google", modelId });
    expect(resolution).toEqual({
      kind: "routes",
      routes: [expect.objectContaining({ authRequirement: "api-key", api })],
    });
  });

  it("leaves authored endpoints on their single configured route", () => {
    expect(
      resolveModelRoutes({
        provider: "google",
        modelId: "gemini-4-hydrogen",
        configuredProvider: { baseUrl: "https://proxy.example.com/v1beta" },
      }),
    ).toBeNull();
  });

  it("keeps an authored API on the Gemini API key route", () => {
    const resolution = resolveModelRoutes({
      provider: "google",
      modelId: "gemini-3.5-flash-lite",
      configuredProvider: { api: "google-generative-ai" },
    });
    expect(resolution?.kind === "routes" && resolution.routes.map((route) => route.api)).toEqual([
      "google-interactions",
      "google-generative-ai",
    ]);
  });
});

describe("Google Fast mode", () => {
  it("is not offered on the Google AI Ultra plan, which ignores the service tier", () => {
    const request = {
      provider: "google",
      modelId: "gemini-4-hydrogen",
      api: "google-interactions",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      requestCapabilities: {
        endpointClass: "google-generative-ai",
        allowsAnthropicServiceTier: false,
      },
    };
    expect(resolveFastModeSupport({ ...request, authMode: "api_key" })).toBe(true);
    expect(resolveFastModeSupport({ ...request, authMode: "oauth" })).toBe(false);
  });
});

describe("Google realtime voice public projection", () => {
  it.each(["voice_stored_example", "voicekey_stateless_example", "voicekey_AbCd+Ef/Gh=="])(
    "keeps replicated voice ID %s out of public config",
    (voice) => {
      expect(
        projectRealtimeVoicePublicProjection({
          providerConfig: { voice },
          config: { model: "gemini-4-live", voice, speakerVoice: voice, speakerVoiceId: voice },
        }),
      ).toEqual({ config: { model: "gemini-4-live" } });
    },
  );

  it("strips whitespace-padded replicated voice aliases", () => {
    const config = {
      model: "gemini-4-live",
      speakerVoice: "  voice_AbCd+Ef/Gh==\n",
      speakerVoiceId: "\tvoicekey_AbCd+Ef/Gh==  ",
    };
    expect(
      projectRealtimeVoicePublicProjection({
        providerConfig: { voice: " voicekey_AbCd+Ef/Gh== " },
        config,
      }),
    ).toEqual({ config: { model: "gemini-4-live" } });
  });

  it("strips a replicated top-level speakerVoiceId while preserving preset names", () => {
    const config = {
      model: "gemini-4-live",
      speakerVoice: "Kore",
      speakerVoiceId: " voicekey_AbCd+Ef/Gh== ",
    };
    expect(projectRealtimeVoicePublicProjection({ providerConfig: config, config })).toEqual({
      config: { model: "gemini-4-live", speakerVoice: "Kore" },
    });
  });

  it("preserves preset voice names", () => {
    const config = {
      model: "gemini-4-live",
      voice: "Sadachbia",
      speakerVoice: "Kore",
      speakerVoiceId: "Sadachbia",
    };
    expect(projectRealtimeVoicePublicProjection({ providerConfig: config, config })).toEqual({
      config,
    });
  });
});
