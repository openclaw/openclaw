import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { clampThinkingLevel, resolveOpenAIRequestReasoning } from "openclaw/plugin-sdk/llm";
import type {
  ProviderAuthContext,
  ProviderCatalogContext,
  ProviderRuntimeModel,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  createQueuedWizardPrompter,
  createRuntimeEnv,
  registerProviderPlugin,
  requireRegisteredProvider,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { applyProviderAuthConfigPatch } from "openclaw/plugin-sdk/provider-auth";
import { buildOpenAICompatibleLiveModels } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { runSingleProviderCatalog } from "../test-support/provider-model-test-helpers.js";
import {
  buildQwenTokenPlanProvider,
  QWEN_BASE_URL,
  QWEN_STANDARD_CN_BASE_URL,
  QWEN_TOKEN_PLAN_CN_BASE_URL as CN_URL,
  QWEN_TOKEN_PLAN_GLOBAL_BASE_URL as GLOBAL_URL,
  QWEN_TOKEN_PLAN_LEGACY_PROVIDER_ID as LEGACY,
  QWEN_TOKEN_PLAN_PROVIDER_ID as TOKEN_PLAN,
} from "./api.js";
import qwenPlugin from "./index.js";
import { QWEN_38_FLASH_DEFAULT_THINKING_LEVELS } from "./model-profiles/qwen-3-8-flash.generated.js";
import { QWEN_38_MAX_DEFAULT_THINKING_LEVELS } from "./model-profiles/qwen-3-8-max.generated.js";
import { QWEN_4_MAX_DEFAULT_THINKING_LEVELS } from "./model-profiles/qwen-4-max.generated.js";
import { QWEN_TOKEN_PLAN_QWEN_38_FLASH_DEFAULT_THINKING_LEVELS } from "./model-profiles/token-plan-qwen-3-8-flash.generated.js";
import { QWEN_TOKEN_PLAN_QWEN_38_MAX_DEFAULT_THINKING_LEVELS } from "./model-profiles/token-plan-qwen-3-8-max.generated.js";
import { QWEN_TOKEN_PLAN_QWEN_4_MAX_DEFAULT_THINKING_LEVELS } from "./model-profiles/token-plan-qwen-4-max.generated.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { wrapQwenProviderStream } from "./stream.js";

const legacyConfig = {
  api: "anthropic-messages" as const,
  baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
  apiKey: "legacy-inline-key",
  models: [{ id: "legacy-only" }],
};
const resolveCanonicalKey: ProviderCatalogContext["resolveProviderApiKey"] = (id) =>
  id === TOKEN_PLAN ? { apiKey: "canonical-key" } : { apiKey: undefined };

function listedTokenPlanModel(id: string, baseUrl = GLOBAL_URL): ProviderRuntimeModel {
  const provider = buildQwenTokenPlanProvider({ baseUrl });
  const [row] = buildOpenAICompatibleLiveModels([{ id, reasoning: true }], provider);
  assert(row && provider.api, "Missing Token Plan discovery row");
  return { ...row, api: provider.api, provider: TOKEN_PLAN, baseUrl, input: ["text"] };
}

describe("qwen provider plugin", () => {
  let providers: Awaited<ReturnType<typeof registerProviderPlugin>>["providers"];
  const getProvider = (id = "qwen") => requireRegisteredProvider(providers, id);
  beforeEach(async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ data: [{ id: "qwen3.8-max" }, { id: "qwen3.8-flash" }] })),
    );
    ({ providers } = await registerProviderPlugin({
      plugin: qwenPlugin,
      id: "qwen",
      name: "Qwen Provider",
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  function authenticate(config: OpenClawConfig, providerId: string, methodId: string) {
    const method = getProvider(providerId).auth.find((entry) => entry.id === methodId);
    assert(method, `missing Qwen auth method ${methodId}`);
    const { prompter } = createQueuedWizardPrompter({ textValues: ["qwen-fixture-key"] });
    return method.run({
      config,
      env: {},
      workspaceDir: "/tmp/qwen-auth-fixture",
      prompter,
      runtime: createRuntimeEnv(),
      secretInputMode: "plaintext",
      isRemote: false,
      openUrl: vi.fn<ProviderAuthContext["openUrl"]>(),
      oauth: {
        createVpsAwareHandlers: vi.fn<ProviderAuthContext["oauth"]["createVpsAwareHandlers"]>(),
      },
    });
  }

  async function applySetup(config: OpenClawConfig, providerId: string, methodId: string) {
    const { configPatch } = await authenticate(config, providerId, methodId);
    assert(configPatch, "Qwen auth config patch missing");
    return applyProviderAuthConfigPatch(config, configPatch);
  }

  it("keeps Standard-only models out of Coding Plan normalized catalogs", () => {
    const normalized = getProvider().normalizeConfig?.({
      provider: "qwen",
      providerConfig: {
        baseUrl: QWEN_BASE_URL,
        models: ["qwen3.5-plus", "qwen3.8-max", "qwen3.8-flash"].map((id) => ({ id })),
      },
    } as never);

    expect(normalized?.models?.map((model) => model.id)).toEqual(["qwen3.5-plus"]);
  });
  it("registers canonical and legacy Token Plan owners without catalog aliasing", async () => {
    const provider = getProvider(TOKEN_PLAN);
    expect(provider.aliases).toBeUndefined();
    expect(provider.envVars).toEqual(["QWEN_TOKEN_PLAN_API_KEY"]);

    const runtimeChoiceIds = provider.auth
      .map(({ wizard }) => {
        assert(wizard?.choiceId, "Qwen auth method missing wizard choice");
        return wizard.choiceId;
      })
      .toSorted();
    expect(runtimeChoiceIds).toEqual(["qwen-token-plan", "qwen-token-plan-cn"]);
    expect(
      manifest.providerAuthChoices
        .filter((choice) => choice.provider === TOKEN_PLAN)
        .map((choice) => choice.choiceId)
        .toSorted(),
    ).toEqual(runtimeChoiceIds);

    const catalogProvider = await runSingleProviderCatalog({ catalog: provider.staticCatalog });
    expect(catalogProvider.baseUrl).toBe(GLOBAL_URL);
    expect(catalogProvider.models.map((model) => model.id)).toContain("qwen3.7-plus");

    const legacy = getProvider(LEGACY);
    expect(legacy).toMatchObject({ auth: [], wrapStreamFn: wrapQwenProviderStream });
    expect([legacy.catalog, legacy.staticCatalog, legacy.resolveThinkingProfile]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("prefers the selected Qwen endpoint over an earlier Model Studio entry", async () => {
    const result = await getProvider().catalog?.run({
      config: {
        models: {
          providers: {
            modelstudio: { baseUrl: QWEN_BASE_URL, models: [] },
            qwen: { baseUrl: QWEN_STANDARD_CN_BASE_URL, models: [] },
          },
        },
      },
      env: {},
      resolveProviderApiKey: () => ({ apiKey: "test-key" }),
      resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
    });
    assert(result && "provider" in result);
    expect(result.provider.baseUrl).toBe(QWEN_STANDARD_CN_BASE_URL);
  });

  it.each([
    ["ignores legacy Anthropic configuration", { [LEGACY]: legacyConfig }, GLOBAL_URL],
    [
      "prefers canonical config after a legacy entry",
      { [LEGACY]: legacyConfig, [TOKEN_PLAN]: { baseUrl: CN_URL } },
      CN_URL,
    ],
  ])("%s", async (_name, entries, baseUrl) => {
    const resolveProviderApiKey = vi.fn(resolveCanonicalKey);
    const result = await getProvider(TOKEN_PLAN).catalog?.run({
      config: { models: { providers: entries } },
      env: {},
      resolveProviderApiKey,
    } as never);

    assert(result && "provider" in result, "single provider catalog result missing");
    const catalogProvider = result.provider;
    expect(catalogProvider).toMatchObject({
      api: "openai-completions",
      apiKey: "canonical-key",
      baseUrl,
    });
    expect(catalogProvider.models.map((model) => model.id)).not.toContain("legacy-only");
    expect(resolveProviderApiKey).toHaveBeenCalledWith(TOKEN_PLAN);
  });

  it.each([
    ["glm-5", "xhigh", "xhigh"],
    ["glm-5.1", "xhigh", "xhigh"],
    ["glm-5.2", "max", "xhigh"],
    ["deepseek-v4-pro", "max", "max"],
  ] as const)("admits Token Plan %s upper levels before streaming", (modelId, max, xhigh) => {
    const normalize = getProvider(TOKEN_PLAN).normalizeResolvedModel;
    assert(normalize, "Missing Token Plan model normalization");
    for (const baseUrl of [GLOBAL_URL, CN_URL]) {
      const listed = listedTokenPlanModel(modelId, baseUrl);
      const discovery = { provider: TOKEN_PLAN, modelId, config: {}, model: listed };
      const early = normalize(discovery);
      expect(early).toBeUndefined();
      const discovered = early ?? listed;
      expect(clampThinkingLevel(discovered, "xhigh")).toBe("high");
      expect(clampThinkingLevel(discovered, "max")).toBe("high");
      const context = { ...discovery, phase: "configured" as const, model: discovered };
      const model = normalize(context) ?? discovered;
      const admittedMax = clampThinkingLevel(model, "max");
      const admittedXhigh = clampThinkingLevel(model, "xhigh");
      expect(admittedMax).toBe(max);
      expect(admittedXhigh).toBe("xhigh");
      expect(resolveOpenAIRequestReasoning(model, admittedXhigh).effort).toBe(xhigh);
      expect(resolveOpenAIRequestReasoning(model, admittedMax).effort).toBe(max);
      expect(clampThinkingLevel(model, "high")).toBe("high");
      expect(clampThinkingLevel(model, "off")).toBe("off");
      expect(normalize({ ...context, model })).toBeUndefined();
      const capped = { ...discovered, thinkingLevelMap: { xhigh: null, max: null } };
      expect(normalize({ ...context, model: capped })).toBeUndefined();
      expect(clampThinkingLevel(capped, "xhigh")).toBe("high");
      expect(clampThinkingLevel(capped, "max")).toBe("high");
      expect(listed.thinkingLevelMap).toBeUndefined();
    }
  });

  it("requires matching resolved and canonical IDs on configured Token Plan routes", () => {
    const normalize = getProvider(TOKEN_PLAN).normalizeResolvedModel;
    assert(normalize, "Missing Token Plan model normalization");
    const listed = listedTokenPlanModel("deepseek-v4-pro", "https://example.test/v1");
    const resolve = (id: string, canonicalModelId: string) => {
      const model = { ...listed, id, params: { canonicalModelId } };
      const context = { provider: model.provider, modelId: model.id, model };
      expect(normalize(context)).toBeUndefined();
      return normalize({ ...context, phase: "configured" });
    };
    expect(resolve(listed.id, listed.id)).toStrictEqual({
      ...listed,
      params: { canonicalModelId: listed.id },
      thinkingLevelMap: { xhigh: "max", max: "max" },
    });
    expect(resolve(listed.id, "glm-5")).toBeUndefined();
    expect(resolve("proxy/selected-model", listed.id)).toBeUndefined();
  });

  it("leaves authored Token Plan capabilities and unrelated routes alone", () => {
    const normalize = getProvider(TOKEN_PLAN).normalizeResolvedModel;
    assert(normalize, "Missing Token Plan model normalization");
    const model = listedTokenPlanModel("deepseek-v4-pro");
    const context = { provider: TOKEN_PLAN, modelId: model.id, phase: "configured" as const };
    for (const override of [
      { reasoning: false },
      { api: "anthropic-messages" },
      { provider: LEGACY },
      { id: "deployment" },
      { thinkingLevelMap: { max: null } },
      { thinkingLevelMap: { xhigh: null } },
      { thinkingLevelMap: { xhigh: "low" } },
      { compat: { supportsReasoningEffort: true } },
      { compat: { supportsReasoningEffort: false } },
      { compat: { supportedReasoningEfforts: [] } },
      { compat: { supportedReasoningEfforts: ["low", "high"] } },
      { compat: { reasoningEffortMap: { max: "high" } } },
      { compat: { thinkingFormat: "qwen-chat-template" } },
      { compat: { defaultThinkingLevel: "low" } },
      { compat: { thinkingLevels: ["off", "high"] } },
    ] satisfies Partial<ProviderRuntimeModel>[]) {
      expect(normalize({ ...context, model: { ...model, ...override } })).toBeUndefined();
    }
    for (const modelId of [
      "glm-5.2-preview",
      "glm-6",
      "deepseek-v4-pro-preview",
      "deepseek-v4-flash",
      "qwen4-max",
    ]) {
      expect(normalize({ ...context, modelId, model: { ...model, id: modelId } })).toBeUndefined();
    }
    for (const provider of [LEGACY, "qwen"]) {
      const route = { ...context, provider, model: { ...model, provider } };
      expect(normalize(route)).toBeUndefined();
      expect(getProvider(provider).normalizeResolvedModel?.(route)).toBeUndefined();
    }
  });

  it.each([
    "qwen3.5-plus",
    "qwen3.6-flash",
    "qwen3.7-max",
    "qwen3.8-max-preview",
    "qwen4-max-preview",
  ])("leaves %s outside Qwen Cloud's thinking profiles even with a supplied default", (modelId) => {
    const resolve = getProvider("qwen").resolveThinkingProfile;
    assert(resolve, "Missing Qwen thinking policy");
    expect(
      resolve({ provider: "qwen", modelId, modelProfileDefaultThinkingLevel: "high" }),
    ).toBeUndefined();
  });

  it.each([
    ["qwen", TOKEN_PLAN, "qwen3.8-max", QWEN_38_MAX_DEFAULT_THINKING_LEVELS],
    ["qwen", TOKEN_PLAN, "qwen3.8-flash", QWEN_38_FLASH_DEFAULT_THINKING_LEVELS],
    [TOKEN_PLAN, "qwen", "qwen3.8-max", QWEN_TOKEN_PLAN_QWEN_38_MAX_DEFAULT_THINKING_LEVELS],
    [TOKEN_PLAN, "qwen", "qwen3.8-flash", QWEN_TOKEN_PLAN_QWEN_38_FLASH_DEFAULT_THINKING_LEVELS],
  ] as const)(
    "keeps the generated %s/%s fallback separate from the requested profile",
    (provider, other, modelId, defaults) => {
      const ctx = { provider, modelId, agentRuntime: "openclaw", api: "openai-completions" };
      const resolve = getProvider(provider).resolveThinkingProfile;
      assert(resolve);
      using lookup = vi
        .spyOn(defaults, "get")
        .mockImplementation((id) => (defaults.has(id) ? "low" : undefined));
      expect(resolve(ctx)?.defaultLevel).toBe("low");
      expect(resolve({ ...ctx, api: undefined })?.defaultLevel).toBe("low");
      expect(resolve({ ...ctx, modelProfileDefaultThinkingLevel: "high" })).toMatchObject({
        defaultLevel: "low",
        requestedDefaultLevel: "high",
      });
      expect(resolve({ ...ctx, provider: other })?.defaultLevel).toBe("xhigh");
      expect(resolve({ ...ctx, agentRuntime: "claude-cli" })?.defaultLevel).toBe("xhigh");
      expect(resolve({ ...ctx, api: "anthropic-messages" })?.defaultLevel).toBe("xhigh");
      expect(resolve({ ...ctx, modelId: modelId.toUpperCase() })?.defaultLevel).toBe("xhigh");
      expect(resolve({ ...ctx, modelId: modelId + "-preview" })).toBeUndefined();
      for (const [authored, selected] of [
        ["minimal", "low"],
        ["high", "medium"],
        ["max", "xhigh"],
      ] as const) {
        lookup.mockReturnValue(authored);
        expect(resolve(ctx)?.defaultLevel).toBe(selected);
      }
    },
  );

  it.each([
    ["qwen", TOKEN_PLAN, QWEN_4_MAX_DEFAULT_THINKING_LEVELS],
    [TOKEN_PLAN, "qwen", QWEN_TOKEN_PLAN_QWEN_4_MAX_DEFAULT_THINKING_LEVELS],
  ] as const)(
    "uses the authored Qwen4 default only for the exact embedded %s route",
    (provider, other, defaults) => {
      using lookup = vi
        .spyOn(defaults, "get")
        .mockImplementation((id) => (defaults.has(id) ? "low" : undefined));
      const ctx = {
        provider,
        modelId: "qwen4-max",
        agentRuntime: "openclaw",
        api: "openai-completions",
      };
      const resolve = getProvider(provider).resolveThinkingProfile;
      assert(resolve, "Missing Qwen thinking policy");
      expect(resolve(ctx)).toMatchObject({ defaultLevel: "low" });
      expect(resolve({ ...ctx, modelProfileDefaultThinkingLevel: "off" })).toMatchObject({
        defaultLevel: "low",
        requestedDefaultLevel: "off",
      });
      expect(resolve({ ...ctx, agentRuntime: "claude-cli" })?.defaultLevel).toBe("high");
      expect(resolve({ ...ctx, api: "anthropic-messages" })?.defaultLevel).toBe("high");
      expect(resolve({ ...ctx, modelId: " QWEN4-MAX " })?.defaultLevel).toBe("high");
      expect(resolve({ ...ctx, modelId: "qwen4-max-preview" })).toBeUndefined();
      expect(
        getProvider(other).resolveThinkingProfile?.({ ...ctx, provider: other })?.defaultLevel,
      ).toBe("high");
      expect(lookup.mock.calls).toEqual([["qwen4-max"], ["qwen4-max"], [" QWEN4-MAX "]]);
    },
  );

  it("preserves thinking controls for catalog and uncataloged Token Plan refs", () => {
    const profile = (modelId: string, ownerId = TOKEN_PLAN) =>
      getProvider(ownerId).resolveThinkingProfile?.({ modelId } as never);
    for (const ownerId of ["qwen", TOKEN_PLAN]) {
      expect(profile("qwen4-max", ownerId)).toEqual({
        levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((id) => ({ id })),
        defaultLevel: "high",
      });
      expect(profile("qwen3.8-max", ownerId)).toEqual({
        levels: ["off", "low", "medium", "xhigh"].map((id) => ({ id })),
        defaultLevel: "xhigh",
      });
    }
    const expected = {
      levels: [{ id: "low", label: "on" }],
      defaultLevel: "low",
      preserveWhenCatalogReasoningFalse: true,
    };

    expect(profile("kimi-k2.7-code")).toEqual(expected);
    expect(profile("MiniMax-M2.5")).toEqual(expected);
    expect(profile("qwen3.7-plus")).toBeUndefined();
    const levels = ["off", "minimal", "low", "medium", "high", "xhigh"];
    const full = { levels: [...levels, "max"].map((id) => ({ id })), defaultLevel: "high" };
    const noMax = { levels: levels.map((id) => ({ id })), defaultLevel: "high" };
    const actual = ["deepseek-v4-pro", "glm-5.2", "glm-5.1", "glm-5"].map((id) => profile(id));
    expect(actual).toEqual([full, full, noMax, noMax]);
  });

  it.each([
    { owner: "qwen", modelId: "qwen3.8-flash", level: "xhigh", requested: "xhigh" },
    { owner: "qwen", modelId: " QWEN3.8-FLASH ", level: "low", requested: "low" },
    { owner: "qwen", modelId: "qwen3.8-flash", level: undefined, requested: undefined },
    { owner: "qwen", modelId: "qwen3.8-max", level: "xhigh", requested: "xhigh" },
    { owner: "qwen", modelId: " QWEN3.8-MAX ", level: "low", requested: "low" },
    { owner: TOKEN_PLAN, modelId: "qwen3.8-flash", level: "low", requested: "low" },
    { owner: TOKEN_PLAN, modelId: "QWEN3.8-FLASH", level: "low", requested: undefined },
    { owner: TOKEN_PLAN, modelId: "qwen3.8-max", level: "low", requested: "low" },
    { owner: TOKEN_PLAN, modelId: "QWEN3.8-MAX", level: "low", requested: undefined },
  ] as const)("keeps $owner/$modelId default ownership", ({ owner, modelId, level, requested }) => {
    const resolve = getProvider(owner).resolveThinkingProfile;
    assert(resolve, "Missing Qwen thinking policy");
    expect(resolve({ provider: owner, modelId, modelProfileDefaultThinkingLevel: level })).toEqual({
      levels: ["off", "low", "medium", "xhigh"].map((id) => ({ id })),
      defaultLevel: "xhigh",
      ...(requested === undefined ? {} : { requestedDefaultLevel: requested }),
    });
  });

  it.each([
    { owner: "qwen", modelId: "qwen4-max", level: "high", requested: "high" },
    { owner: "qwen", modelId: " QWEN4-MAX ", level: "low", requested: "low" },
    { owner: "qwen", modelId: "qwen4-max", level: undefined, requested: undefined },
    { owner: TOKEN_PLAN, modelId: "qwen4-max", level: "low", requested: "low" },
  ] as const)(
    "keeps $owner/$modelId Qwen4 default ownership",
    ({ owner, modelId, level, requested }) => {
      const resolve = getProvider(owner).resolveThinkingProfile;
      assert(resolve, "Missing Qwen thinking policy");
      expect(
        resolve({ provider: owner, modelId, modelProfileDefaultThinkingLevel: level }),
      ).toEqual({
        levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((id) => ({ id })),
        defaultLevel: "high",
        ...(requested === undefined ? {} : { requestedDefaultLevel: requested }),
      });
    },
  );

  it.each([
    [TOKEN_PLAN, "qwen4-max", undefined, true],
    [TOKEN_PLAN, "qwen4-max", null, true],
    [TOKEN_PLAN, "qwen4-max", "openai-completions", true],
    [TOKEN_PLAN, "qwen4-max", "anthropic-messages", false],
    [TOKEN_PLAN, "qwen4-max", "openai-responses", false],
    [TOKEN_PLAN, "qwen4-max", "", false],
    [TOKEN_PLAN, " QWEN4-MAX ", "openai-completions", false],
    [TOKEN_PLAN, "qwen4-max-preview", "openai-completions", false],
    [TOKEN_PLAN, "qwen3.8-max", "openai-completions", true],
    [TOKEN_PLAN, "qwen3.8-max", null, true],
    [TOKEN_PLAN, "qwen3.8-max", "anthropic-messages", false],
    [TOKEN_PLAN, "qwen3.8-max", "openai-responses", false],
    [TOKEN_PLAN, "qwen3.8-max", "", false],
    [TOKEN_PLAN, "qwen3.8-max-preview", "openai-completions", false],
    ["qwen", "qwen3.8-max", "openai-completions", false],
    [LEGACY, "qwen3.8-max", "openai-completions", false],
    ["qwen", "qwen4-max", "openai-completions", false],
    [LEGACY, "qwen4-max", "openai-completions", false],
  ] as const)(
    "admits Token Plan Max intent only for %s/%s via %s",
    (provider, modelId, api, accepted) => {
      const resolve = getProvider(TOKEN_PLAN).resolveThinkingProfile;
      assert(resolve, "Missing Token Plan thinking policy");
      const route = { provider, modelId, api };
      const fallback = resolve(route);
      const result = resolve({ ...route, modelProfileDefaultThinkingLevel: "low" });
      expect(result).toStrictEqual(
        accepted ? { ...fallback, requestedDefaultLevel: "low" } : fallback,
      );
    },
  );

  it.each([GLOBAL_URL, CN_URL, "https://example.test/v1", undefined])(
    "keeps Token Plan ladders while forwarding profile defaults on %s",
    (baseUrl) => {
      const resolve = getProvider(TOKEN_PLAN).resolveThinkingProfile;
      assert(resolve, "Missing Token Plan thinking policy");
      for (const [modelId, defaultLevel, levels] of [
        ["glm-5", "high", ["off", "minimal", "low", "medium", "high", "xhigh"]],
        ["qwen3.8-flash", "xhigh", ["off", "low", "medium", "xhigh"]],
      ] as const) {
        const route = { provider: TOKEN_PLAN, modelId, api: "openai-completions", baseUrl };
        const fallback = { levels: levels.map((id) => ({ id })), defaultLevel };
        expect(resolve(route)).toStrictEqual(fallback);
        for (const level of [defaultLevel, "low", "off"] as const) {
          expect(resolve({ ...route, modelProfileDefaultThinkingLevel: level })).toStrictEqual({
            ...fallback,
            requestedDefaultLevel: level,
          });
        }
        expect(
          resolve({ ...route, api: "anthropic-messages", modelProfileDefaultThinkingLevel: "low" }),
        ).toStrictEqual(fallback);
      }
    },
  );

  it("keeps Token Plan GLM requests separate from other provider and model policies", () => {
    const request = { modelId: "glm-5", modelProfileDefaultThinkingLevel: "low" } as const;
    const standard = getProvider().resolveThinkingProfile;
    expect(standard?.({ provider: "qwen", ...request })).toBeUndefined();
    const resolve = getProvider(TOKEN_PLAN).resolveThinkingProfile;
    assert(resolve, "Missing Token Plan thinking policy");
    expect(resolve({ provider: TOKEN_PLAN, ...request })?.requestedDefaultLevel).toBe("low");
    for (const modelId of ["deepseek-v4-pro", "kimi-k2.7-code", "MiniMax-M2.5"]) {
      const route = { provider: TOKEN_PLAN, modelId };
      expect(resolve({ ...route, modelProfileDefaultThinkingLevel: "low" })).toStrictEqual(
        resolve(route),
      );
    }
  });

  describe("Token Plan DeepSeek V4 Pro profile admission", () => {
    const nativeProfile = {
      levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((id) => ({ id })),
      defaultLevel: "high",
    };
    const route = {
      provider: TOKEN_PLAN,
      modelId: "deepseek-v4-pro",
      api: "openai-completions",
      agentRuntime: "openclaw",
    };

    it.each([GLOBAL_URL, CN_URL, "https://proxy.example/v1", undefined])(
      "preserves the native ladder while forwarding exact profile intent on %s",
      (baseUrl) => {
        const resolve = getProvider(TOKEN_PLAN).resolveThinkingProfile;
        assert(resolve, "Missing Token Plan thinking policy");
        expect(resolve({ ...route, baseUrl })).toStrictEqual(nativeProfile);
        for (const level of ["high", "low", "off", "max"] as const) {
          const input = Object.freeze({
            ...route,
            baseUrl,
            modelProfileDefaultThinkingLevel: level,
          });
          expect(resolve(input)).toStrictEqual({ ...nativeProfile, requestedDefaultLevel: level });
          expect(input.modelProfileDefaultThinkingLevel).toBe(level);
        }
        expect(
          resolve({ ...route, api: undefined, modelProfileDefaultThinkingLevel: "low" }),
        ).toStrictEqual({ ...nativeProfile, requestedDefaultLevel: "low" });
      },
    );

    it.each([
      { provider: "qwen" },
      { provider: LEGACY },
      { agentRuntime: undefined },
      { agentRuntime: "claude-cli" },
      { api: "anthropic-messages" },
      { api: "openai-responses" },
      { modelId: "DEEPSEEK-V4-PRO" },
      { modelId: " deepseek-v4-pro " },
      { modelId: "deepseek-v4-pro-preview" },
      { modelId: "deepseek-v4-flash" },
    ])("keeps unprofiled defaults for %j", (override) => {
      const resolve = getProvider(TOKEN_PLAN).resolveThinkingProfile;
      assert(resolve, "Missing Token Plan thinking policy");
      expect(
        resolve({ ...route, ...override, modelProfileDefaultThinkingLevel: "low" }),
      ).toStrictEqual(nativeProfile);
    });

    it("keeps standard Qwen and the legacy custom route outside the new default", () => {
      const input = { ...route, modelProfileDefaultThinkingLevel: "low" as const };
      expect(
        getProvider().resolveThinkingProfile?.({ ...input, provider: "qwen" }),
      ).toBeUndefined();
      expect(getProvider(LEGACY).resolveThinkingProfile).toBeUndefined();
    });
  });

  describe("Token Plan thinking-only profile admission", () => {
    const classId = "openclaw:qwen-token-plan-thinking-only";
    const nativeProfile = {
      levels: [{ id: "low", label: "on" }],
      defaultLevel: "low",
      preserveWhenCatalogReasoningFalse: true,
    };
    const context = {
      provider: TOKEN_PLAN,
      modelId: "MiniMax-M2.5",
      runtime: "embedded",
      task: "chat" as const,
      classes: Object.freeze(["existing:class"]),
    };

    it.each(["MiniMax-M2.5", " MINIMAX-M2.5 ", "kimi-k2.7-code", "KIMI-K2.7-CODE-suffix"])(
      "classifies the existing thinking-only identity %s",
      (modelId) => {
        const resolve = getProvider(TOKEN_PLAN).resolveModelProfileClasses;
        assert(resolve, "Missing Token Plan profile classifier");
        const input = Object.freeze({ ...context, modelId });
        expect(resolve(input)).toEqual([...context.classes, classId]);
        expect(input.classes).toEqual(["existing:class"]);
      },
    );

    it.each([
      { provider: "qwen" },
      { provider: "qwencloud" },
      { provider: LEGACY },
      { runtime: "claude-cli" },
      { task: "decision" },
      { classes: Object.freeze(["openclaw:gpt-5-prompt"]) },
      { modelId: "MiniMax-M2.5-preview" },
      { modelId: "MiniMax-M2.6" },
      { modelId: "kimi-k2.5" },
      { modelId: "kimi-k2.7" },
      { modelId: "qwen3.8-max" },
    ])("does not broaden thinking-only applicability to %j", (override) => {
      const resolve = getProvider(TOKEN_PLAN).resolveModelProfileClasses;
      assert(resolve, "Missing Token Plan profile classifier");
      expect(resolve(Object.assign({ ...context }, override)) ?? []).not.toContain(classId);
    });

    it("reuses an existing class without mutation or duplication", () => {
      const resolve = getProvider(TOKEN_PLAN).resolveModelProfileClasses;
      assert(resolve, "Missing Token Plan profile classifier");
      const classes = Object.freeze([...context.classes, classId]);
      expect(resolve({ ...context, classes })).toBe(classes);
    });

    it.each([
      ["MiniMax-M2.5", GLOBAL_URL],
      ["kimi-k2.7-code", CN_URL],
      [" MINIMAX-M2.5 ", "https://proxy.example/v1"],
    ])("accepts low for the prepared %s route on %s", (modelId, baseUrl) => {
      const resolve = getProvider(TOKEN_PLAN).resolveThinkingProfile;
      assert(resolve, "Missing Token Plan thinking policy");
      const input = Object.freeze({
        provider: TOKEN_PLAN,
        modelId,
        baseUrl,
        api: "openai-completions",
        agentRuntime: "openclaw",
        reasoning: false,
        modelProfileDefaultThinkingLevel: "low" as const,
      });
      expect(resolve(input)).toStrictEqual({ ...nativeProfile, requestedDefaultLevel: "low" });
      expect(resolve({ ...input, modelProfileDefaultThinkingLevel: undefined })).toStrictEqual(
        nativeProfile,
      );
      expect(input.reasoning).toBe(false);
      expect(input.modelProfileDefaultThinkingLevel).toBe("low");
    });

    it.each([
      { provider: "qwen" },
      { provider: LEGACY },
      { agentRuntime: undefined },
      { agentRuntime: "claude-cli" },
      { api: undefined },
      { api: "anthropic-messages" },
      { api: "openai-responses" },
      { modelProfileDefaultThinkingLevel: undefined },
      { modelProfileDefaultThinkingLevel: "off" },
      { modelProfileDefaultThinkingLevel: "minimal" },
      { modelProfileDefaultThinkingLevel: "medium" },
      { modelProfileDefaultThinkingLevel: "high" },
      { modelProfileDefaultThinkingLevel: "xhigh" },
      { modelProfileDefaultThinkingLevel: "max" },
      { modelProfileDefaultThinkingLevel: "adaptive" },
    ] as const)("keeps the mandatory native default for %j", (override) => {
      const resolve = getProvider(TOKEN_PLAN).resolveThinkingProfile;
      assert(resolve, "Missing Token Plan thinking policy");
      for (const modelId of ["MiniMax-M2.5", "kimi-k2.7-code"]) {
        expect(
          resolve({
            provider: TOKEN_PLAN,
            modelId,
            api: "openai-completions",
            agentRuntime: "openclaw",
            modelProfileDefaultThinkingLevel: "low",
            ...override,
          }),
        ).toStrictEqual(nativeProfile);
      }
    });
  });

  it("switches Token Plan regions without replacing custom catalog rows", async () => {
    const global = await applySetup({ models: { mode: "replace" } }, TOKEN_PLAN, "api-key");
    const globalProvider = global.models?.providers?.[TOKEN_PLAN];
    assert(globalProvider, "Token Plan provider missing after onboarding");
    const qwenModel = globalProvider.models.find((model) => model.id === "qwen3.7-plus");
    assert(qwenModel, "Qwen3.7-Plus missing from Token Plan catalog");
    qwenModel.name = "Custom Qwen3.7-Plus";
    globalProvider.models.push({ ...qwenModel, id: "custom-model" });
    const cnFromGlobal = await applySetup(
      { ...global, models: { ...global.models, mode: "merge" } },
      TOKEN_PLAN,
      "api-key-cn",
    );
    const globalAgain = await applySetup(cnFromGlobal, TOKEN_PLAN, "api-key");

    const catalogs = [global, cnFromGlobal, globalAgain].map(
      (config) => config.models?.providers?.[TOKEN_PLAN],
    );
    const rows = catalogs.map((provider) =>
      provider?.models.find((model) => model.id === "qwen3.7-plus"),
    );
    expect(rows.map((row) => row?.contextWindow)).toEqual([1_000_000, 1_000_000, 1_000_000]);
    expect(catalogs.map((provider) => provider?.baseUrl)).toEqual([GLOBAL_URL, CN_URL, GLOBAL_URL]);
    expect(rows[2]?.name).toBe("Custom Qwen3.7-Plus");
    const modelIds = catalogs[2]?.models.map((model) => model.id) ?? [];
    expect(modelIds).toContain("custom-model");
    expect(new Set(modelIds).size).toBe(modelIds.length);
  });

  it.each([
    ["qwen", "api-key", undefined, "coding-intl.dashscope.aliyuncs.com/v1"],
    ["qwen", "api-key-cn", "merge", "coding.dashscope.aliyuncs.com/v1"],
    ["qwen", "standard-api-key", undefined, "dashscope-intl.aliyuncs.com/compatible-mode/v1"],
    ["qwen", "standard-api-key-cn", "merge", "dashscope.aliyuncs.com/compatible-mode/v1"],
    [TOKEN_PLAN, "api-key", undefined, GLOBAL_URL.slice(8)],
    [TOKEN_PLAN, "api-key-cn", "merge", CN_URL.slice(8)],
  ] as const)(
    "%s %s preserves credentials, endpoint, runtime-owned rows and aliases",
    async (provider, method, mode, endpoint) => {
      const authored = { alias: "Authored", params: { temperature: 0.2 } };
      const input: OpenClawConfig = {
        models: { mode },
        agents: { defaults: { models: { "qwen/qwen3.5-plus": authored } } },
      };
      const result = await authenticate(input, provider, method);
      expect(result.defaultModel).toBe(
        `${provider}/${provider === "qwen" ? "qwen3.5-plus" : "qwen3.7-plus"}`,
      );
      expect(result.profiles).toEqual([
        {
          profileId: `${provider}:default`,
          credential: { type: "api_key", provider, key: "qwen-fixture-key" },
        },
      ]);
      assert(result.configPatch, "Qwen auth config patch missing");
      const config = applyProviderAuthConfigPatch(input, result.configPatch);
      expect(config.models?.providers?.[provider]).toMatchObject({
        baseUrl: `https://${endpoint}`,
        models: [],
      });
      expect(config.agents?.defaults?.models?.["qwen/qwen3.5-plus"]).toEqual(authored);
      expect(config.agents?.defaults?.models?.[`${provider}/qwen3.7-plus`]).toBeDefined();
      if (provider === "qwen") {
        expect(config.agents?.defaults?.models?.["modelstudio/qwen3.7-plus"]).toBeDefined();
      }
      expect(await applySetup(config, provider, method)).toEqual(config);
    },
  );
  it.each([
    { name: "coding", provider: "qwen", method: "api-key", rows: 10 },
    { name: "standard", provider: "qwen", method: "standard-api-key", rows: 14 },
    { name: "Token Plan", provider: TOKEN_PLAN, method: "api-key", rows: 7 },
  ])("retains the shipped $name replace catalog", async ({ provider, method, rows }) => {
    const config = await applySetup({ models: { mode: "replace" } }, provider, method);
    expect(config.models?.providers?.[provider]?.models).toHaveLength(rows);
  });
});
