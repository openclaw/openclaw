import { expect, it } from "vitest";
import type { ModelCatalogEntry } from "../../src/agents/model-catalog.types.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import { resolveThinkingSelection } from "../../src/agents/model-thinking-default.js";
import type { ThinkLevel } from "../../src/auto-reply/thinking.shared.js";
import { registerSingleProviderPlugin } from "../../src/plugin-sdk/plugin-test-runtime.js";
import { loadBundledProviderPlugin } from "../helpers/media-generation/bundled-provider-builders.js";

const modelId = "muse-wonder-1.0";
const route = { provider: "meta", modelId, wireModelId: modelId, runtime: "muse" };

it("binds the native Muse Wonder default by exact model identity", () => {
  const { resolved } = prepareCandidateModelProfile(route).modelProfile;
  const profileId = "openclaw/meta-muse-wonder-1-0";
  expect(resolved.profileId).toBe(profileId);
  expect(resolved.selection.source).toBe("model");
  expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual(["openclaw/base", profileId]);
  expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level: "high" });
  expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
    profileId,
    packIdentity: "openclaw/built-in",
    inherited: false,
  });

  for (const id of [
    "muse-wonder-1.0-contributor",
    "muse-wonder-full-1.0",
    "muse-wonder-full-1.0-contributor",
    "muse-wonder-2.0",
    "muse-spark-1.2-preview",
  ]) {
    const other = prepareCandidateModelProfile({ ...route, modelId: id, wireModelId: id });
    expect(other.modelProfile.resolved.profileId, id).toBe("openclaw/base");
  }
  for (const other of [
    { ...route, provider: "other" },
    { ...route, runtime: "openclaw" },
    { ...route, modelId: "wonder", modelParams: { canonicalModelId: modelId } },
  ]) {
    const candidate = prepareCandidateModelProfile(other);
    expect(candidate.modelProfile.resolved.profileId).toBe("openclaw/base");
  }
  for (const [spark, expected] of [
    ["muse-spark-1.3", "openclaw/meta-muse-spark-1-3"],
    ["muse-spark-1.2", "openclaw/meta-muse-spark-standard"],
  ] as const) {
    const sibling = prepareCandidateModelProfile({ ...route, modelId: spark, wireModelId: spark });
    expect(sibling.modelProfile.resolved.profileId, spark).toBe(expected);
  }
});

it.each(["muse-spark-1.3", "muse-wonder-1.0"])(
  "marks only native defaults accepted by the registered policy for %s",
  async (id) => {
    const provider = await registerSingleProviderPlugin(await loadBundledProviderPlugin("meta"));
    const model: ModelCatalogEntry = { provider: "meta", id, name: id, nativeRuntime: "muse" };
    const input = {
      cfg: {},
      provider: model.provider,
      model: id,
      agentRuntime: "muse",
      catalog: [model],
      providerPolicySource: { providers: [{ provider }] },
    };
    for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
      const preparedModelProfile = prepareThinkingProfileFixture({
        ...route,
        modelId: id,
        wireModelId: id,
        level,
      });
      expect(resolveThinkingSelection({ ...input, preparedModelProfile })).toStrictEqual({
        requestedLevel: level,
        level,
        supported: true,
        requestedProfileDefault: true,
      });
    }
    const preparedModelProfile = prepareCandidateModelProfile({
      ...route,
      modelId: id,
      wireModelId: id,
    });
    expect(
      resolveThinkingSelection({
        ...input,
        preparedModelProfile,
        catalog: [{ ...model, compat: { supportedReasoningEfforts: ["medium"] } }],
      }),
    ).toStrictEqual({
      requestedLevel: "high",
      level: "high",
      supported: true,
    });
  },
);

it("honors the registered Meta policy and existing Wonder thinking precedence", async () => {
  const provider = await registerSingleProviderPlugin(await loadBundledProviderPlugin("meta"));
  const row: ModelCatalogEntry = {
    provider: "meta",
    id: modelId,
    name: "Muse Wonder",
    nativeRuntime: "muse",
  };
  const input = {
    cfg: {},
    provider: "meta",
    model: modelId,
    agentRuntime: "muse",
    catalog: [row],
    providerPolicySource: { providers: [{ provider }] },
  };
  const preparedModelProfile = prepareCandidateModelProfile(route);
  const high = { requestedLevel: "high", level: "high", supported: true };
  expect(resolveThinkingSelection(input)).toEqual(high);
  expect(resolveThinkingSelection({ ...input, preparedModelProfile })).toEqual({
    ...high,
    requestedProfileDefault: true,
  });
  const alternate = prepareThinkingProfileFixture({ ...route, level: "max" });
  expect(resolveThinkingSelection({ ...input, preparedModelProfile: alternate })).toEqual({
    requestedLevel: "max",
    level: "max",
    supported: true,
    requestedProfileDefault: true,
  });

  const cases: Array<[Partial<ModelCatalogEntry>, ThinkLevel]> = [
    [{ reasoning: false }, "off"],
    [{ reasoning: true, thinkingLevelMap: { high: null } }, "medium"],
    [{ compat: { supportedReasoningEfforts: ["medium"] } }, "high"],
    [{ compat: { defaultThinkingLevel: "low", thinkingLevels: ["off", "low", "high"] } }, "low"],
  ];
  for (const [overrides, level] of cases) {
    const candidate = { ...input, catalog: [{ ...row, ...overrides }] };
    const expected = { requestedLevel: level, level, supported: true };
    expect(resolveThinkingSelection(candidate)).toEqual(expected);
    expect(resolveThinkingSelection({ ...candidate, preparedModelProfile })).toEqual(expected);
  }
  for (const level of ["off", "high", "max"] as const) {
    expect(resolveThinkingSelection({ ...input, preparedModelProfile, level })).toEqual({
      requestedLevel: level,
      level,
      supported: true,
    });
  }
  expect(resolveThinkingSelection({ ...input, preparedModelProfile, level: "adaptive" })).toEqual({
    requestedLevel: "adaptive",
    level: "high",
    supported: false,
  });
  const models = { [`meta/${modelId}`]: { params: { thinking: false } } };
  const cfg = { agents: { defaults: { models } } };
  expect(resolveThinkingSelection({ ...input, preparedModelProfile, cfg })).toEqual({
    requestedLevel: "off",
    level: "off",
    supported: true,
  });
});
