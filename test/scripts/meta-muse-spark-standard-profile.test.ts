import { beforeAll, expect, it } from "vitest";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import { resolveThinkingSelection } from "../../src/agents/model-thinking-default.js";
import { registerSingleProviderPlugin } from "../../src/plugin-sdk/plugin-test-runtime.js";
import type { ProviderPlugin } from "../../src/plugins/types.js";
import accountRows from "../fixtures/model-catalog/muse-meta-expected.json" with { type: "json" };
import { loadBundledProviderPlugin } from "../helpers/media-generation/bundled-provider-builders.js";

const profileId = "openclaw/meta-muse-spark-standard";
const embeddedProfileId = "openclaw/meta-embedded-spark-standard";
const embeddedMaxProfileId = "openclaw/meta-embedded-max-capable";
const high = { requestedLevel: "high", level: "high", supported: true };
const selectedHigh = { ...high, requestedProfileDefault: true };
const off = { requestedLevel: "off", level: "off", supported: true };
const models = [
  { modelId: "muse-spark-1.3-contributor", accountResult: selectedHigh },
  { modelId: "muse-spark-1.2", accountResult: selectedHigh },
  { modelId: "muse-spark-1.2-contributor", accountResult: selectedHigh },
  { modelId: "muse-spark-1.1", accountResult: high },
];
let provider: ProviderPlugin;

beforeAll(async () => {
  provider = await registerSingleProviderPlugin(await loadBundledProviderPlugin("meta"));
});

function nativeRoute(modelId: string) {
  return { provider: "meta", modelId, wireModelId: modelId, runtime: "muse" };
}

it.each(models)("selects the shared Muse reasoning default for $modelId", ({ modelId }) => {
  const route = nativeRoute(modelId);
  const { resolved } = prepareCandidateModelProfile(route).modelProfile;
  expect(resolved.profileId).toBe(profileId);
  expect(resolved.selection.source).toBe("model");
  expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual(["openclaw/base", profileId]);
  expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toStrictEqual({ level: "high" });
  expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
    profileId,
    packIdentity: "openclaw/built-in",
    inherited: false,
  });
});

it.each(models)(
  "respects the native inventory and effort controls for $modelId",
  ({ modelId, accountResult }) => {
    const route = nativeRoute(modelId);
    const row = { provider: "meta", id: modelId, nativeRuntime: "muse" };
    const input = {
      cfg: {},
      provider: "meta",
      model: modelId,
      agentRuntime: "muse",
      catalog: [row],
      providerPolicySource: { providers: [{ provider }] },
    };
    const prepared = { ...input, preparedModelProfile: prepareCandidateModelProfile(route) };
    expect(resolveThinkingSelection(input)).toStrictEqual(high);
    expect(resolveThinkingSelection(prepared)).toStrictEqual(selectedHigh);
    expect(resolveThinkingSelection({ ...prepared, catalog: accountRows })).toStrictEqual(
      accountResult,
    );
    for (const level of ["off", "minimal", "low", "medium", "high", "xhigh"] as const) {
      const alternate = prepareThinkingProfileFixture({ ...route, level });
      expect(resolveThinkingSelection({ ...input, preparedModelProfile: alternate })).toStrictEqual(
        {
          requestedLevel: level,
          level,
          supported: true,
          requestedProfileDefault: true,
        },
      );
    }
    const max = prepareThinkingProfileFixture({ ...route, level: "max" });
    expect(resolveThinkingSelection({ ...input, preparedModelProfile: max })).toStrictEqual(high);
    expect(resolveThinkingSelection({ ...prepared, level: "max" })).toStrictEqual({
      requestedLevel: "max",
      level: "xhigh",
      supported: false,
    });
    expect(resolveThinkingSelection({ ...prepared, level: "off" })).toStrictEqual(off);
    const perModel = { [`meta/${modelId}`]: { params: { thinking: false } } };
    const cfg = { agents: { defaults: { models: perModel } } };
    expect(resolveThinkingSelection({ ...prepared, cfg })).toStrictEqual(off);
    const noPolicy = { ...prepared, providerPolicySource: { providers: [] } };
    expect(resolveThinkingSelection(noPolicy)).toStrictEqual(off);
    for (const [overrides, expected] of [
      [{ reasoning: false }, off],
      [{ compat: { supportedReasoningEfforts: ["medium"] } }, high],
      [
        { compat: { defaultThinkingLevel: "low" } },
        { requestedLevel: "low", level: "low", supported: true },
      ],
    ] as const) {
      const catalog = [{ ...row, ...overrides }];
      expect(resolveThinkingSelection({ ...input, catalog })).toStrictEqual(expected);
      expect(resolveThinkingSelection({ ...prepared, catalog })).toStrictEqual(expected);
    }
  },
);

it.each([
  ...models.map(({ modelId }) => ({ modelId, expectedProfile: embeddedProfileId })),
  ...["muse-spark-1.3", "muse-wonder-1.0"].map((modelId) => ({
    modelId,
    expectedProfile: embeddedMaxProfileId,
  })),
])("selects the registered embedded default for $modelId", ({ modelId, expectedProfile }) => {
  const route = { ...nativeRoute(modelId), runtime: "openclaw" };
  const preparedModelProfile = prepareCandidateModelProfile(route);
  expect(preparedModelProfile.modelProfile.resolved).toMatchObject({
    profileId: expectedProfile,
    selection: { source: "model" },
    origins: {
      "/behavior/chat/defaults/reasoning/level": { profileId: expectedProfile, inherited: false },
    },
  });
  const row = { provider: route.provider, id: modelId, reasoning: true, api: "openai-responses" };
  const input = {
    cfg: {},
    provider: route.provider,
    model: modelId,
    agentRuntime: route.runtime,
    catalog: [row],
    providerPolicySource: { providers: [{ provider }] },
  };
  const prepared = { ...input, preparedModelProfile };
  expect(resolveThinkingSelection(input)).toStrictEqual(high);
  expect(resolveThinkingSelection(prepared)).toStrictEqual(selectedHigh);
  for (const [named, expected] of [
    [embeddedProfileId, selectedHigh],
    [embeddedMaxProfileId, selectedHigh],
    ["openclaw/base", high],
  ] as const) {
    const config = { agents: { defaults: { modelProfile: named } } };
    const chosen = prepareCandidateModelProfile({ ...route, config });
    expect(chosen.modelProfile.resolved).toMatchObject({
      profileId: named,
      selection: { source: "defaults-explicit" },
    });
    expect(
      resolveThinkingSelection({ ...input, cfg: config, preparedModelProfile: chosen }),
    ).toStrictEqual(expected);
  }
  expect(resolveThinkingSelection({ ...prepared, level: "off" })).toStrictEqual(off);
  const cfg = { agents: { defaults: { thinkingDefault: "low" as const } } };
  expect(resolveThinkingSelection({ ...prepared, cfg })).toStrictEqual({
    requestedLevel: "low",
    level: "low",
    supported: true,
  });
  const alternate = prepareThinkingProfileFixture({ ...route, runtime: "embedded", level: "low" });
  const max = prepareThinkingProfileFixture({ ...route, runtime: "embedded", level: "max" });
  expect(resolveThinkingSelection({ ...input, preparedModelProfile: max })).toStrictEqual(
    expectedProfile === embeddedMaxProfileId
      ? { requestedLevel: "max", level: "max", supported: true, requestedProfileDefault: true }
      : high,
  );
  expect(
    resolveThinkingSelection({
      ...input,
      preparedModelProfile: max,
      catalog: [{ ...row, thinkingLevelMap: { max: null } }],
    }),
  ).toStrictEqual(high);
  const adapted = { ...input, preparedModelProfile: alternate };
  const compat = { reasoningEffortMap: { low: "medium" }, supportedReasoningEfforts: ["medium"] };
  expect(resolveThinkingSelection({ ...adapted, catalog: [{ ...row, compat }] })).toStrictEqual({
    requestedLevel: "low",
    level: "low",
    supported: true,
    requestedProfileDefault: true,
  });
  for (const overrides of [
    { compat: { supportsReasoningEffort: false } },
    { compat: { reasoningEffortMap: { low: "medium" }, supportedReasoningEfforts: ["low"] } },
    { compat: { supportedReasoningEfforts: ["medium"] } },
    { thinkingLevelMap: { low: null } },
    { api: "openai-completions" },
    { params: { canonicalModelId: "another-model" } },
  ] as const) {
    const catalog = [{ ...row, ...overrides }];
    const expected = resolveThinkingSelection({ ...input, catalog });
    expect(expected).not.toHaveProperty("requestedProfileDefault");
    expect(resolveThinkingSelection({ ...adapted, catalog })).toStrictEqual(expected);
  }
});

it("keeps account-only and unknown embedded rows on their existing fallback", () => {
  for (const id of ["muse-wonder-full-1.0", "muse-spark-1.2-preview"]) {
    const route = { ...nativeRoute(id), runtime: "openclaw" };
    expect(prepareCandidateModelProfile(route).modelProfile.resolved.profileId).toBe(
      "openclaw/base",
    );
    const input = {
      cfg: {},
      provider: route.provider,
      model: id,
      agentRuntime: route.runtime,
      catalog: [{ provider: route.provider, id, reasoning: true }],
      providerPolicySource: { providers: [{ provider }] },
    };
    // A named resource can apply to embedded chat even when no automatic model
    // selector matches. Only the registered model owner can admit its default.
    const config = { agents: { defaults: { modelProfile: embeddedProfileId } } };
    const named = prepareCandidateModelProfile({ ...route, config });
    expect(named.modelProfile.resolved).toMatchObject({
      profileId: embeddedProfileId,
      selection: { source: "defaults-explicit" },
    });
    expect(
      resolveThinkingSelection({ ...input, cfg: config, preparedModelProfile: named }),
    ).toStrictEqual(high);
    const alternate = prepareThinkingProfileFixture({
      ...route,
      runtime: "embedded",
      level: "low",
    });
    expect(resolveThinkingSelection({ ...input, preparedModelProfile: alternate })).toStrictEqual(
      high,
    );
  }
});

it("keeps the Muse login model, Wonder and unrelated routes separate", () => {
  expect(provider.auth.find(({ id }) => id === "muse-code")?.starterModel).toBe(
    "meta/muse-spark-1.3",
  );
  for (const [modelId, expected] of [
    ["muse-spark-1.3", "openclaw/meta-muse-spark-1-3"],
    ["muse-wonder-1.0", "openclaw/meta-muse-wonder-1-0"],
  ] as const) {
    expect(prepareCandidateModelProfile(nativeRoute(modelId)).modelProfile.resolved.profileId).toBe(
      expected,
    );
  }
  const route = nativeRoute("muse-spark-1.2");
  for (const other of [
    nativeRoute("muse-spark-1.1-contributor"),
    nativeRoute("muse-spark-1.2-preview"),
    nativeRoute("MUSE-SPARK-1.2"),
    { ...route, modelId: "spark", modelParams: { canonicalModelId: route.modelId } },
    { ...route, provider: "openrouter" },
  ]) {
    const { resolved } = prepareCandidateModelProfile(other).modelProfile;
    expect(resolved.profileId, JSON.stringify(other)).toBe("openclaw/base");
  }
});
