import { beforeAll, expect, it } from "vitest";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import { resolveThinkingSelection } from "../../src/agents/model-thinking-default.js";
import { registerSingleProviderPlugin } from "../../src/plugin-sdk/plugin-test-runtime.js";
import type { ProviderPlugin } from "../../src/plugins/types.js";
import accountRows from "../fixtures/model-catalog/muse-meta-expected.json" with { type: "json" };
import { loadBundledProviderPlugin } from "../helpers/media-generation/bundled-provider-builders.js";

const profileId = "openclaw/meta-muse-spark-standard";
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
    { ...route, runtime: "openclaw" },
  ]) {
    const { resolved } = prepareCandidateModelProfile(other).modelProfile;
    expect(resolved.profileId, JSON.stringify(other)).toBe("openclaw/base");
  }
});
