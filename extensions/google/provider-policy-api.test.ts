import { describe, expect, it, vi } from "vitest";
import { buildGoogleStaticCatalogProvider } from "./provider-catalog.js";
import {
  normalizeConfig,
  resolveFastModeSupport,
  resolveModelRoutes,
  supportsNativeAudioInput,
  supportsNativeVideoInput,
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
  it("offers recording for Gemini text models on official AI Studio and Vertex routes", () => {
    const gemini = {
      provider: "google",
      modelId: "gemini-2.5-flash",
      api: "google-interactions",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    };
    expect(supportsNativeAudioInput(gemini)).toBe(true);
    expect(supportsNativeVideoInput(gemini)).toBe(true);
    expect(supportsNativeVideoInput({ ...gemini, mimeType: "video/mp4" })).toBe(true);
    expect(supportsNativeVideoInput({ ...gemini, mimeType: "video/x-msvideo" })).toBe(false);
    expect(
      supportsNativeVideoInput({ ...gemini, provider: "google-vertex", api: "google-vertex" }),
    ).toBe(false);
    expect(supportsNativeAudioInput({ ...gemini, api: "google-generative-ai" })).toBe(true);
    expect(
      supportsNativeAudioInput({
        provider: "google-vertex",
        modelId: "gemini-2.5-flash",
        api: "google-vertex",
        baseUrl: "https://us-central1-aiplatform.googleapis.com",
      }),
    ).toBe(true);
    expect(
      supportsNativeAudioInput({
        provider: "google-vertex",
        modelId: "gemini-2.5-flash",
        api: "google-vertex",
      }),
    ).toBe(true);
    for (const override of [
      { provider: "google-vertex" },
      { provider: "google-vertex", api: "google-vertex", baseUrl: "https://proxy.example.test" },
      { modelId: "gemma-4-26b-a4b-it" },
      { modelId: "gemini-2.5-flash-image" },
      { api: "openai-completions" },
      { baseUrl: "https://proxy.example.test/v1beta" },
    ]) {
      expect(supportsNativeAudioInput({ ...gemini, ...override })).toBe(false);
    }
  });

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

  it.each([
    { provider: "google", modelId: "gemini-4-hydrogen" },
    { provider: "google-vertex", modelId: "gemini-4-hydrogen" },
    { provider: "google-gemini-cli", modelId: "gemini-4-hydrogen" },
    { provider: "google", modelId: "gemini-helium" },
    { provider: "google-vertex", modelId: "gemini-helium" },
    { provider: "google-gemini-cli", modelId: "gemini-helium" },
    { provider: "google", modelId: "gemini-4-helium" },
  ])("defaults $provider/$modelId to high thinking", (row) => {
    const profile = resolveThinkingProfile({ ...row, reasoning: true });
    expect(profile).toBeDefined();
    expect(profile?.defaultLevel).toBe("high");
  });

  it.each([
    { provider: "google", modelId: "gemini-4-neon" },
    { provider: "google-vertex", modelId: "gemini-4-neon" },
    { provider: "google", modelId: "gemini-4-carbon" },
    { provider: "google", modelId: "gemini-4-hydrogen", thinkingLevelMap: { high: null } },
    { provider: "google", modelId: "gemini-helium", thinkingLevelMap: { high: null } },
    { provider: "openrouter", modelId: "gemini-4-hydrogen" },
  ])("keeps the existing default for $provider/$modelId outside the High profile", (row) => {
    const profile = resolveThinkingProfile({ ...row, reasoning: true });
    expect(profile).toBeDefined();
    expect(profile?.defaultLevel).toBeUndefined();
  });

  it.each([
    ["gemini-4-hydrogen", "off"],
    ["gemini-helium", "minimal"],
    ["gemini-4-hydrogen", "low"],
    ["gemini-3.5-flash", "medium"],
    ["gemini-3.5-flash", "high"],
    ["gemini-2.5-flash", "adaptive"],
    ["gemini-helium", "xhigh"],
  ] as const)("admits the prepared %s default at %s", (modelId, level) => {
    const context = { provider: "google", modelId, reasoning: true };
    const baseline = resolveThinkingProfile(context);
    expect(resolveThinkingProfile({ ...context, modelProfileDefaultThinkingLevel: level })).toEqual(
      {
        ...baseline,
        requestedDefaultLevel: level,
      },
    );
  });

  it.each([
    ["gemini-4-carbon", "minimal", undefined],
    ["gemini-4-hydrogen", "low", { low: null }],
    ["gemini-3.5-flash", "medium", { medium: null }],
    ["gemini-helium", "high", { high: null }],
    ["gemini-3.1-pro-preview", "minimal", undefined],
    ["gemini-3.1-pro-preview", "adaptive", undefined],
    ["gemini-4-carbon", "xhigh", undefined],
    ["gemini-helium", "max", { max: "max" }],
  ] as const)("ignores the excluded %s default at %s", (modelId, level, thinkingLevelMap) => {
    const context = { provider: "google", modelId, reasoning: true, thinkingLevelMap };
    expect(resolveThinkingProfile({ ...context, modelProfileDefaultThinkingLevel: level })).toEqual(
      resolveThinkingProfile(context),
    );
  });

  it.each([false, undefined])("ignores prepared defaults when reasoning is %s", (reasoning) => {
    const context = { provider: "google", modelId: "gemini-4-hydrogen", reasoning };
    expect(resolveThinkingProfile({ ...context, modelProfileDefaultThinkingLevel: "low" })).toEqual(
      resolveThinkingProfile(context),
    );
  });

  it("offers each thinking level a catalog row maps, minimal and xhigh included", () => {
    const row = buildGoogleStaticCatalogProvider().models.find(
      (model) => model.id === "gemini-helium",
    );
    expect(
      resolveThinkingProfile({
        provider: "google",
        modelId: "gemini-helium",
        reasoning: true,
        thinkingLevelMap: row?.thinkingLevelMap,
      })?.levels.map(({ id }) => id),
    ).toEqual(["off", "minimal", "low", "medium", "high", "xhigh"]);
    expect(
      resolveThinkingProfile({
        provider: "google",
        modelId: "gemini-4-carbon",
        reasoning: true,
        thinkingLevelMap: { minimal: null, xhigh: null },
      })?.levels.map(({ id }) => id),
    ).not.toContain("xhigh");
  });

  it("preserves Gemini 3 thinking levels when catalog reasoning metadata is stale", () => {
    expect(
      resolveThinkingProfile({
        provider: "google",
        modelId: "gemini-3-flash-preview",
        reasoning: false,
      }),
    ).toEqual({
      levels: [{ id: "off" }, { id: "minimal" }, { id: "low" }, { id: "medium" }, { id: "high" }],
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
      levels: expect.arrayContaining([{ id: "low" }, { id: "medium" }, { id: "high" }]),
      preserveWhenCatalogReasoningFalse: true,
    });
  });

  it("preserves normalized Gemini 3 aliases when catalog reasoning metadata is stale", () => {
    expect(thinking("google/gemini-3-pro")).toEqual({
      levels: [{ id: "off" }, { id: "low" }, { id: "medium" }, { id: "high" }],
      preserveWhenCatalogReasoningFalse: true,
    });
  });

  it.each([
    ["gemini-2.5-pro", true],
    ["gemini-2.5-flash", true],
    ["gemini-2.5-flash-lite", true],
    ["google/gemini-2.5-flash", true],
    ["models/gemini-2.5-pro", true],
    ["gemini-3-flash-preview", false],
    ["gemini-3.1-pro-preview", false],
    ["gemini-3.1-flash-lite", false],
    ["gemini-3.5-flash", false],
    ["gemini-3.5-flash-lite", false],
    ["gemini-3.6-flash", false],
    ["gemini-3.7-flash", false],
    ["gemini-3.8-flash", false],
    ["gemini-flash-latest", false],
    ["gemini-flash-lite-latest", false],
    ["gemini-pro-latest", false],
    ["gemini-4-carbon", false],
    ["gemini-4-neon", false],
    ["gemini-4-hydrogen", false],
    ["gemini-4-argon", false],
    ["gemini-helium", false],
    ["gemma-4-26b-a4b-it", false],
  ] as const)(
    "advertises adaptive thinking for %s only when supported (%s)",
    (modelId, expectedAdaptive) => {
      const levels = resolveThinkingProfile({
        provider: "google",
        modelId,
        reasoning: true,
      })?.levels.map(({ id }) => id);
      expect(levels?.includes("adaptive")).toBe(expectedAdaptive);
    },
  );

  it.each([
    "gemini-4-argon",
    "google/gemini-4-argon",
    "gemini-helium",
    "google/gemini-helium",
    "gemini-4-helium",
    "google/gemini-4-helium",
  ])(
    "keeps the mapped Gemini thinking profile for %s despite stale catalog reasoning",
    (modelId) => {
      expect(thinking(modelId)?.preserveWhenCatalogReasoningFalse).toBe(true);
    },
  );

  it.each([
    {
      modelId: "gemini-4-hydrogen",
      thinkingLevelMap: { minimal: null, xhigh: "xhigh" },
      offered: true,
    },
    {
      modelId: "gemini-4-carbon",
      thinkingLevelMap: { minimal: null, xhigh: null },
      offered: false,
    },
    { modelId: "gemini-4-argon", thinkingLevelMap: { minimal: null }, offered: false },
    { modelId: "gemini-4-argon", thinkingLevelMap: undefined, offered: false },
  ] as const)(
    "$modelId offers xhigh only when thinkingLevelMap.xhigh maps to xhigh ($offered)",
    ({ modelId, thinkingLevelMap, offered }) => {
      const levels = resolveThinkingProfile({
        provider: "google-vertex",
        modelId,
        reasoning: true,
        thinkingLevelMap,
      })?.levels.map(({ id }) => id);
      expect(levels?.includes("xhigh")).toBe(offered);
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
    "gemini-helium",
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

it.each(["google-generative-ai", "openclaw-google-generative-ai-transport"])(
  "retains a description without disabling native input for %s",
  (api) => {
    const model = {
      provider: "google",
      modelId: "gemini-2.5-flash",
      api,
      mimeType: "video/mp4",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    };
    expect(supportsNativeVideoInput(model)).toBe(true);
    expect(supportsNativeVideoInput({ ...model, forDescriptionSkip: true })).toBe(false);
  },
);

it("resolves Helium catalog hints but honors an explicit GenerateContent route", () => {
  const ctx = {
    provider: "google",
    modelId: "gemini-helium",
    api: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    mimeType: "video/mp4",
    forDescriptionSkip: true,
  };
  expect(supportsNativeVideoInput({ ...ctx, catalogRoute: {} })).toBe(true);
  expect(
    supportsNativeVideoInput({
      ...ctx,
      catalogRoute: {
        providerConfig: { api: "google-generative-ai", baseUrl: ctx.baseUrl, models: [] },
      },
    }),
  ).toBe(false);
});
