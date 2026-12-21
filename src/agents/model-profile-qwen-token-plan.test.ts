import { applyProviderPayloadHook, buildOpenAICompletionsParams } from "@openclaw/ai/transports";
import { assert, beforeAll, describe, expect, it } from "vitest";
import { loadBundledProviderPlugin } from "../../test/helpers/media-generation/bundled-provider-builders.js";
import {
  resolveProviderThinkingLevel,
  resolveThinkingSelectionForModel,
} from "../auto-reply/thinking.js";
import { createAssistantMessageEventStream } from "../llm/utils/event-stream.js";
import type { ProviderThinkingRegistry } from "../plugins/provider-thinking.types.js";
import type { ProviderPlugin } from "../plugins/types.js";
import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "../test-utils/plugin-registration.js";
import { prepareCandidateModelProfile } from "./model-profile-selection.js";
import { prepareThinkingProfileFixture } from "./model-profile-thinking.test-support.js";
import type { PreparedCandidateModelProfile } from "./model-profile.types.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

const provider = "qwen-token-plan";
const runtime = "openclaw";
const byProfile = { requestedProfileDefault: true } as const;
let providerPolicySource: ProviderThinkingRegistry;
let tokenPlan: ProviderPlugin;

beforeAll(async () => {
  const plugin = await loadBundledProviderPlugin("qwen");
  const { providers } = await registerProviderPlugin({ plugin, id: "qwen", name: "Qwen" });
  tokenPlan = requireRegisteredProvider(providers, provider);
  providerPolicySource = { providers: providers.map((entry) => ({ provider: entry })) };
});

describe.each([
  {
    modelId: "glm-5",
    profileId: "openclaw/qwen-token-plan-glm-5",
    defaultLevel: "high",
    wireAlias: "proxy/selected-glm",
    sibling: "glm-5.2",
  },
  {
    modelId: "glm-5.1",
    profileId: "openclaw/qwen-token-plan-glm-5-1",
    defaultLevel: "high",
    wireAlias: "proxy/selected-glm",
    sibling: "glm-5",
  },
  {
    modelId: "glm-5.2",
    profileId: "openclaw/qwen-token-plan-glm-5-2",
    defaultLevel: "high",
    wireAlias: "proxy/selected-glm",
    sibling: "glm-5",
  },
  {
    modelId: "qwen3.8-flash",
    profileId: "openclaw/qwen-token-plan-qwen-3-8-flash",
    defaultLevel: "xhigh",
    wireAlias: "proxy/selected-flash",
    sibling: "qwen3.8-max",
  },
] as const)("Qwen Token Plan $modelId thinking", (fixture) => {
  const { modelId, profileId, defaultLevel } = fixture;
  const route = { provider, modelId, wireModelId: modelId, runtime };
  const row = { provider, id: modelId, api: "openai-completions", reasoning: true };
  const fallback = { requestedLevel: defaultLevel, level: defaultLevel, supported: true };

  function select(
    preparedModelProfile: PreparedCandidateModelProfile | undefined,
    options: Parameters<typeof resolveThinkingSelectionForModel>[0] = {},
  ) {
    return resolveThinkingSelectionForModel({
      provider,
      model: modelId,
      agentRuntime: runtime,
      catalog: [row],
      providerPolicySource,
      preparedModelProfile,
      ...options,
    });
  }

  it("attributes the ordinary default to the exact embedded chat leaf", () => {
    const prepared = prepareCandidateModelProfile(route);
    const { resolved, toolSearch } = prepared.modelProfile;
    expect(resolved.profileId).toBe(profileId);
    expect(resolved.selection.source).toBe("model");
    expect(resolved.context.classes).toBeUndefined();
    expect(resolved.context.canonicalModelId).toBe(modelId);
    expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level: defaultLevel });
    expect(resolved.ancestry.map((entry) => entry.profileId)).toStrictEqual([
      "openclaw/base",
      profileId,
    ]);
    expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
      profileId,
      packIdentity: "openclaw/built-in",
      inherited: false,
    });
    expect(toolSearch?.origins.searchDefaultLimit).toMatchObject({
      profileId: "openclaw/base",
      inherited: true,
    });
    expect(select(prepared)).toStrictEqual({ ...fallback, ...byProfile });
    expect(select(undefined)).toStrictEqual(fallback);
    const catalog = [{ provider, id: modelId, reasoning: true }];
    expect(select(prepared, { catalog })).toStrictEqual({ ...fallback, ...byProfile });
  });

  it.each(["low", "off", defaultLevel] as const)("respects an explicit %s", (level) => {
    expect(select(prepareCandidateModelProfile(route), { level })).toStrictEqual({
      requestedLevel: level,
      level,
      supported: true,
    });
  });

  it("keeps the model's effort ceiling for an explicit max", () => {
    const max = modelId === "glm-5.2" ? "max" : "xhigh";
    expect(select(prepareCandidateModelProfile(route), { level: "max" })).toStrictEqual({
      requestedLevel: "max",
      level: max,
      supported: max === "max",
    });
  });

  it("keeps the requested default when the row excludes that level", () => {
    const catalog = [{ ...row, thinkingLevelMap: { [defaultLevel]: null } }];
    expect(select(prepareCandidateModelProfile(route), { catalog })).toStrictEqual({
      requestedLevel: defaultLevel,
      level: "medium",
      supported: false,
      requestedProfileDefault: true,
    });
  });

  it("sends both selected profile levels through the registered wrapper on an alias", async () => {
    const alias = { ...row, id: fixture.wireAlias };
    const catalogResolver = () => alias;
    const prepared = prepareCandidateModelProfile({ ...route, wireModelId: alias.id });
    expect(prepared.modelProfile.resolved.profileId).toBe(profileId);
    const ordinary = select(prepared, { catalogResolver });
    expect(ordinary).toStrictEqual({ ...fallback, requestedProfileDefault: true });
    const alternate = prepareThinkingProfileFixture({
      provider,
      modelId,
      wireModelId: alias.id,
      level: "low",
    });
    const selected = select(alternate, { catalogResolver });
    expect(selected).toStrictEqual({
      requestedLevel: "low",
      level: "low",
      supported: true,
      requestedProfileDefault: true,
    });

    const model = makeProviderModelFixture<"openai-completions">({
      ...alias,
      baseUrl: "https://example.test/v1",
    });
    const requests: unknown[] = [];
    for (const { level } of [ordinary, selected]) {
      const wrapped = tokenPlan.wrapStreamFn?.({
        provider,
        modelId,
        model,
        thinkingLevel: resolveProviderThinkingLevel({ provider, model: modelId, level }),
        streamFn: async (wireModel, context, options) => {
          const payload = buildOpenAICompletionsParams(wireModel, context, undefined);
          requests.push(await applyProviderPayloadHook(options, payload, wireModel));
          return createAssistantMessageEventStream();
        },
      });
      assert(wrapped);
      await wrapped(model, { messages: [{ role: "user", content: "hello", timestamp: 0 }] });
    }
    expect(requests).toMatchObject([
      { model: alias.id, enable_thinking: true, reasoning_effort: defaultLevel },
      { model: alias.id, enable_thinking: true, reasoning_effort: "low" },
    ]);
  });

  it.each(["low", "max"] as const)(
    "drops the %s profile request if the aliased candidate changes",
    (level) => {
      const alias = { ...row, id: fixture.wireAlias };
      const alternate = prepareThinkingProfileFixture({
        provider,
        modelId,
        wireModelId: alias.id,
        level,
      });
      const effective = level === "max" && modelId !== "glm-5.2" ? "xhigh" : level;
      expect(select(alternate, { catalogResolver: () => alias })).toStrictEqual({
        requestedLevel: level,
        level: effective,
        supported: effective === level,
        requestedProfileDefault: true,
      });
      expect(select(alternate)).toStrictEqual(fallback);
      expect(select(alternate, { catalog: [] })).toStrictEqual(fallback);
      expect(
        select(alternate, {
          catalogResolver: () => ({ ...alias, params: { canonicalModelId: fixture.sibling } }),
        }),
      ).toStrictEqual(fallback);
    },
  );

  it("defers to the runtime, API and catalog when they preclude the profile default", () => {
    const prepared = prepareCandidateModelProfile(route);
    const nativeRuntime = "claude-cli";
    const native = prepareCandidateModelProfile({ ...route, runtime: nativeRuntime });
    expect(native.modelProfile.resolved.profileId).toBe("openclaw/base");
    expect(select(native, { agentRuntime: nativeRuntime })).toStrictEqual(fallback);
    expect(select(prepared, { agentRuntime: nativeRuntime })).toStrictEqual(fallback);
    expect(select(prepared, { catalog: [{ ...row, api: "anthropic-messages" }] })).toStrictEqual(
      fallback,
    );
    expect(select(prepared, { catalog: [{ ...row, reasoning: false }] })).toStrictEqual({
      requestedLevel: "off",
      level: "off",
      supported: true,
    });
    const compat = { defaultThinkingLevel: "medium", thinkingLevels: ["off", "medium", "high"] };
    expect(select(prepared, { catalog: [{ ...row, compat }] })).toStrictEqual({
      requestedLevel: "medium",
      level: "medium",
      supported: true,
    });
  });
});

describe("Qwen Token Plan route ownership", () => {
  it.each([
    ["qwen", "qwen3.6-flash"],
    ["qwen", "qwen3.6-plus"],
    ["qwen", "qwen3.7-max"],
    ["qwen", "qwen3.7-plus"],
    ["qwen", "MiniMax-M2.5"],
    [provider, "qwen3.7-plus"],
    [provider, "qwen3.6-plus"],
    [provider, "kimi-k2.5"],
    ["qwen", "qwen3.8-max-preview"],
    [provider, "qwen3.8-max-preview"],
  ] as const)("drops the previous profile when %s/%s shares its wire alias", (owner, modelId) => {
    for (const wireModelId of ["proxy/shared", "qwen3.8-max"]) {
      const route = {
        provider: owner,
        runtime,
        wireModelId,
        policy: owner === provider ? tokenPlan : undefined,
      };
      const previous = prepareCandidateModelProfile({
        ...route,
        modelId: "qwen3.8-max",
      });
      expect(previous.modelProfile.resolved.profileId).toBe(
        owner === provider ? "openclaw/qwen-token-plan-qwen-3-8-max" : "openclaw/qwen-3-8-max",
      );
      const prepared = prepareCandidateModelProfile({ ...route, modelId, previous });
      expect(prepared.modelProfile.resolved.profileId).toBe("openclaw/base");
      const params = {
        provider: owner,
        model: modelId,
        agentRuntime: runtime,
        providerPolicySource,
        preparedModelProfile: prepared,
        catalogResolver: () => ({
          provider: owner,
          id: wireModelId,
          api: "openai-completions",
          baseUrl: "https://example.test/v1",
          reasoning: true,
        }),
      };
      expect(resolveThinkingSelectionForModel(params)).toStrictEqual({
        requestedLevel: "medium",
        level: "medium",
        supported: true,
      });
      expect(resolveThinkingSelectionForModel({ ...params, level: "off" })).toStrictEqual({
        requestedLevel: "off",
        level: "off",
        supported: true,
      });
    }
  });

  it.each([
    [provider, "glm-5.1", "openclaw/qwen-token-plan-glm-5-1", "high", byProfile],
    [provider, "glm-5.1-preview", "openclaw/base", "high", {}],
    [provider, "GLM-5.1", "openclaw/base", "high", {}],
    [provider, "glm-5.2-preview", "openclaw/base", "high", {}],
    [provider, "GLM-5.2", "openclaw/base", "high", {}],
    [provider, "glm-5.2/gpt-5", "openclaw/gpt-5", "high", {}],
    [provider, "qwen3.8-max", "openclaw/qwen-token-plan-qwen-3-8-max", "xhigh", byProfile],
    ["qwen", "qwen3.8-max", "openclaw/qwen-3-8-max", "xhigh", byProfile],
    ["qwen", "qwen3.8-flash", "openclaw/qwen-3-8-flash", "xhigh", byProfile],
  ] as const)("preserves %s/%s ownership", (owner, model, profileId, level, origin) => {
    const candidate = prepareCandidateModelProfile({
      provider: owner,
      modelId: model,
      wireModelId: model,
      runtime,
    });
    expect(candidate.modelProfile.resolved.profileId).toBe(profileId);
    const selection = resolveThinkingSelectionForModel({
      provider: owner,
      model,
      agentRuntime: runtime,
      catalog: [{ provider: owner, id: model, api: "openai-completions", reasoning: true }],
      providerPolicySource,
      preparedModelProfile: candidate,
    });
    expect(selection).toStrictEqual({
      requestedLevel: level,
      level,
      supported: true,
      ...origin,
    });
  });

  it("keeps Z.AI's GLM-5.2 default separate from Token Plan", () => {
    const route = { provider: "zai", runtime };
    const glm52 = prepareCandidateModelProfile({
      ...route,
      modelId: "glm-5.2",
      wireModelId: "proxy/selected-glm",
    });
    const { resolved } = glm52.modelProfile;
    expect(resolved.profileId).toBe("openclaw/zai-glm-5-2");
    expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level: "off" });
  });

  it.each(["glm-5", "glm-5.1", "glm-5.2"])(
    "keeps %s outside other Token Plan providers",
    (modelId) => {
      for (const owner of ["qwen", "bailian-token-plan"]) {
        const prepared = prepareCandidateModelProfile({
          provider: owner,
          modelId,
          wireModelId: modelId,
          runtime,
        });
        expect(prepared.modelProfile.resolved.profileId).toBe("openclaw/base");
      }
    },
  );

  it.each([
    ["qwen", "glm-5", "openclaw/base"],
    ["zai", "glm-5", "openclaw/base"],
    ["zai", "glm-5.1", "openclaw/zai-glm-binary"],
    ["zai", "glm-4.7", "openclaw/base"],
  ])("does not claim %s/%s", (owner, modelId, expected) => {
    const prepared = prepareCandidateModelProfile({
      provider: owner,
      modelId,
      wireModelId: modelId,
      runtime,
    });
    expect(prepared.modelProfile.resolved.profileId).toBe(expected);
  });
});
