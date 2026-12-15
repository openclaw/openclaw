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
  ["glm-5.1", "openclaw/qwen-token-plan-glm-5-1", "xhigh"],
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
    expect(resolved.context.classes).toBeUndefined();
    expect(resolved.context.canonicalModelId).toBe(modelId);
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
  });

  it.each(["low", "off", "high", "max"] as const)(
    "respects an explicit %s over the leaf",
    (level) => {
      expect(select(prepareCandidateModelProfile(route), { level })).toStrictEqual({
        requestedLevel: level,
        level: level === "max" ? max : level,
        supported: level !== "max" || max !== "xhigh",
      });
    },
  );

  it("keeps the requested default when the row excludes high", () => {
    const catalog = [{ ...row, thinkingLevelMap: { high: null } }];
    expect(select(prepareCandidateModelProfile(route), { catalog })).toStrictEqual({
      requestedLevel: "high",
      level: "medium",
      supported: false,
      requestedProfileDefault: true,
    });
  });

  it.each(["low", "max"] as const)(
    "accepts a matching physical alias and drops the %s request if the candidate changes",
    (level) => {
      const alias = { ...row, id: "proxy/selected-glm" };
      const prepared = prepareCandidateModelProfile({ ...route, wireModelId: alias.id });
      const catalogResolver = () => alias;
      expect(prepared.modelProfile.resolved.profileId).toBe(profileId);
      expect(select(prepared, { catalogResolver })).toStrictEqual({
        ...fallback,
        requestedProfileDefault: true,
      });
      const alternate = prepareThinkingProfileFixture({
        provider,
        modelId,
        wireModelId: alias.id,
        level,
      });
      expect(select(alternate, { catalogResolver })).toStrictEqual({
        requestedLevel: level,
        level: level === "max" ? max : level,
        supported: level !== "max" || max !== "xhigh",
        requestedProfileDefault: true,
      });
      expect(select(alternate)).toStrictEqual(fallback);
      expect(select(alternate, { catalog: [] })).toStrictEqual(fallback);
      expect(
        select(alternate, {
          catalogResolver: () => ({
            ...alias,
            params: { canonicalModelId: modelId === "glm-5" ? "glm-5.2" : "glm-5" },
          }),
        }),
      ).toStrictEqual(fallback);
    },
  );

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

  it.each(["qwen", "zai"])(`does not claim %s/${modelId}`, (owner) => {
    const prepared = prepareCandidateModelProfile({ ...route, provider: owner });
    expect(prepared.modelProfile.resolved.profileId).toBe("openclaw/base");
  });
});

it.each([
  [provider, "glm-5.2", "openclaw/base", "high", {}],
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
  const catalog = [{ provider: owner, id: model, api: "openai-completions", reasoning: true }];
  expect(
    resolveThinkingSelectionForModel({
      provider: owner,
      model,
      catalog,
      agentRuntime: "openclaw",
      providerPolicySource,
      preparedModelProfile: candidate,
    }),
  ).toStrictEqual({
    requestedLevel: level,
    level,
    supported: true,
    ...origin,
  });
});
