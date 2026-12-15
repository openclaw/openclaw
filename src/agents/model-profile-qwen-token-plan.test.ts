import { beforeAll, describe, expect, it } from "vitest";
import { loadBundledProviderPlugin } from "../../test/helpers/media-generation/bundled-provider-builders.js";
import { resolveThinkingSelectionForModel } from "../auto-reply/thinking.js";
import type { ProviderThinkingRegistry } from "../plugins/provider-thinking.types.js";
import { registerProviderPlugin } from "../test-utils/plugin-registration.js";
import { prepareCandidateModelProfile } from "./model-profile-selection.js";
import { prepareThinkingProfileFixture } from "./model-profile-thinking.test-support.js";
import type { PreparedCandidateModelProfile } from "./model-profile.types.js";

const provider = "qwen-token-plan";
const fallback = { requestedLevel: "high", level: "high", supported: true };
const byProfile = { requestedProfileDefault: true } as const;
let providerPolicySource: ProviderThinkingRegistry;

beforeAll(async () => {
  const plugin = await loadBundledProviderPlugin("qwen");
  const { providers } = await registerProviderPlugin({ plugin, id: "qwen", name: "Qwen" });
  providerPolicySource = { providers: providers.map((entry) => ({ provider: entry })) };
});

describe.each([
  ["glm-5", "openclaw/qwen-token-plan-glm-5", "xhigh"],
  ["glm-5.2", "openclaw/qwen-token-plan-glm-5-2", "max"],
] as const)("Qwen Token Plan %s thinking", (modelId, profileId, max) => {
  const route = { provider, modelId, wireModelId: modelId, runtime: "openclaw" };
  const row = { provider, id: modelId, api: "openai-completions", reasoning: true };

  function select(
    preparedModelProfile: PreparedCandidateModelProfile | undefined,
    options: Parameters<typeof resolveThinkingSelectionForModel>[0] = {},
  ) {
    return resolveThinkingSelectionForModel({
      provider,
      model: modelId,
      agentRuntime: route.runtime,
      catalog: [row],
      providerPolicySource,
      preparedModelProfile,
      ...options,
    });
  }

  it("attributes the ordinary high default to the exact embedded chat leaf", () => {
    const prepared = prepareCandidateModelProfile(route);
    const { resolved, toolSearch } = prepared.modelProfile;
    expect(resolved.profileId).toBe(profileId);
    expect(resolved.selection.source).toBe("model");
    expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level: "high" });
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

  it.each(["low", "off", "high"] as const)("respects an explicit %s over the leaf", (level) => {
    expect(select(prepareCandidateModelProfile(route), { level })).toStrictEqual({
      requestedLevel: level,
      level,
      supported: true,
    });
  });

  it("keeps the model's effort ceiling for an explicit max", () => {
    expect(select(prepareCandidateModelProfile(route), { level: "max" })).toStrictEqual({
      requestedLevel: "max",
      level: max,
      supported: max === "max",
    });
  });

  it("keeps the requested default when the row excludes high", () => {
    const catalog = [{ ...row, thinkingLevelMap: { high: null } }];
    expect(select(prepareCandidateModelProfile(route), { catalog })).toStrictEqual({
      requestedLevel: "high",
      level: "medium",
      supported: false,
      requestedProfileDefault: true,
    });
  });

  it("accepts a matching physical alias and drops the request if the candidate changes", () => {
    const alias = { ...row, id: "proxy/selected-glm" };
    const prepared = prepareCandidateModelProfile({ ...route, wireModelId: alias.id });
    const catalogResolver = () => alias;
    expect(select(prepared, { catalogResolver })).toStrictEqual({
      ...fallback,
      requestedProfileDefault: true,
    });
    const alternate = prepareThinkingProfileFixture({
      provider,
      modelId,
      wireModelId: alias.id,
      level: "low",
    });
    expect(select(alternate, { catalogResolver })).toStrictEqual({
      requestedLevel: "low",
      level: "low",
      supported: true,
      requestedProfileDefault: true,
    });
    expect(select(alternate)).toStrictEqual(fallback);
    expect(select(alternate, { catalog: [] })).toStrictEqual(fallback);
    const canonicalModelId = modelId === "glm-5" ? "glm-5.2" : "glm-5";
    expect(
      select(alternate, {
        catalogResolver: () => ({ ...alias, params: { canonicalModelId } }),
      }),
    ).toStrictEqual(fallback);
  });

  it("defers to the runtime, API and catalog when they preclude the profile default", () => {
    const prepared = prepareCandidateModelProfile(route);
    const runtime = "claude-cli";
    const native = prepareCandidateModelProfile({ ...route, runtime });
    expect(native.modelProfile.resolved.profileId).toBe("openclaw/base");
    expect(select(native, { agentRuntime: runtime })).toStrictEqual(fallback);
    expect(select(prepared, { agentRuntime: runtime })).toStrictEqual(fallback);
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

  it.each(["qwen", "bailian-token-plan"])("does not claim %s", (owner) => {
    const prepared = prepareCandidateModelProfile({ ...route, provider: owner });
    expect(prepared.modelProfile.resolved.profileId).toBe("openclaw/base");
  });
});

describe("Qwen Token Plan sibling routes", () => {
  it.each([
    [provider, "glm-5.1", "openclaw/base", "high", {}],
    [provider, "glm-5.2-preview", "openclaw/base", "high", {}],
    [provider, "GLM-5.2", "openclaw/base", "high", {}],
    [provider, "glm-5.2/gpt-5", "openclaw/gpt-5", "high", {}],
    [provider, "qwen3.8-max", "openclaw/base", "xhigh", {}],
    ["qwen", "qwen3.8-max", "openclaw/qwen-3-8-max", "xhigh", byProfile],
    ["qwen", "qwen3.8-flash", "openclaw/qwen-3-8-flash", "xhigh", byProfile],
  ] as const)("preserves %s/%s ownership", (owner, model, profileId, level, origin) => {
    const candidate = prepareCandidateModelProfile({
      provider: owner,
      modelId: model,
      wireModelId: model,
      runtime: "openclaw",
    });
    expect(candidate.modelProfile.resolved.profileId).toBe(profileId);
    const selection = resolveThinkingSelectionForModel({
      provider: owner,
      model,
      agentRuntime: "openclaw",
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
    const route = { provider: "zai", runtime: "openclaw" };
    const glm5 = prepareCandidateModelProfile({ ...route, modelId: "glm-5", wireModelId: "glm-5" });
    expect(glm5.modelProfile.resolved.profileId).toBe("openclaw/base");
    const glm52 = prepareCandidateModelProfile({
      ...route,
      modelId: "glm-5.2",
      wireModelId: "proxy/selected-glm",
    });
    const { resolved } = glm52.modelProfile;
    expect(resolved.profileId).toBe("openclaw/zai-glm-5-2");
    expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level: "off" });
  });
});
