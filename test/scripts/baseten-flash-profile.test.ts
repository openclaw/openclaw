import { assert, beforeAll, expect, it } from "vitest";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import { resolveThinkingSelection } from "../../src/agents/model-thinking-default.js";
import { runProviderStaticCatalog } from "../../src/plugins/provider-discovery.js";
import { resolveProviderModelProfilePolicy } from "../../src/plugins/provider-model-profiles.js";
import { registerSingleProviderPlugin } from "../../src/test-utils/plugin-registration.js";
import { loadBundledProviderPlugin } from "../helpers/media-generation/bundled-provider-builders.js";

const provider = "baseten";
const modelId = "deepseek-ai/DeepSeek-V4.1-Flash";
const profileId = "openclaw/baseten-deepseek-v4-1-flash";
const identity = { provider, modelId, wireModelId: modelId };
const route = { ...identity, runtime: "openclaw" };
const high = { requestedLevel: "high", level: "high", supported: true };

async function loadBaseten() {
  const policy = resolveProviderModelProfilePolicy({ provider });
  const params = { canonicalModelId: modelId };
  const backed = prepareCandidateModelProfile({ ...route, policy, modelParams: params });
  const plugin = await registerSingleProviderPlugin(await loadBundledProviderPlugin(provider));
  const activePolicy = resolveProviderModelProfilePolicy({
    provider,
    runtimeHandle: { provider, plugin },
  });
  assert(activePolicy === plugin);
  const result = await runProviderStaticCatalog({ provider: plugin });
  assert(result && "provider" in result);
  const { api, baseUrl, models } = result.provider;
  assert(api === "openai-completions");
  const catalog = models.map((row) => Object.assign({}, row, { provider, api, baseUrl }));
  const flash = catalog.find(({ id }) => id === modelId);
  assert(flash);
  const query = {
    cfg: {},
    provider,
    model: modelId,
    agentRuntime: route.runtime,
    catalog,
    providerPolicySource: { providers: [{ provider: plugin }] },
    preparedModelProfile: prepareCandidateModelProfile({ ...route, policy: activePolicy }),
  };
  const carried = {
    ...query,
    preparedModelProfile: prepareThinkingProfileFixture({ ...identity, level: "low" }),
  };
  return { plugin, flash, query, backed, params, carried };
}

let baseten: Awaited<ReturnType<typeof loadBaseten>>;
beforeAll(async () => {
  baseten = await loadBaseten();
});

it("attributes Baseten Flash through the source policy and the registered runtime", () => {
  const { query, flash, backed, params } = baseten;
  for (const prepared of [backed, query.preparedModelProfile]) {
    const { resolved } = prepared.modelProfile;
    expect(resolved.context.classes).toContain("openclaw:baseten-deepseek-v4-1-flash");
    expect(resolved.selection.source).toBe("class");
    expect(resolved.profileId).toBe(profileId);
    expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual(["openclaw/base", profileId]);
    expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level: "high" });
    expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
      profileId,
      packIdentity: "openclaw/built-in",
      inherited: false,
    });
  }
  const fallback = resolveThinkingSelection({ ...query, preparedModelProfile: undefined });
  expect(fallback).toStrictEqual(high);
  const selected = resolveThinkingSelection(query);
  expect(selected).toStrictEqual({ ...high, requestedProfileDefault: true });
  expect(
    resolveThinkingSelection({
      ...query,
      preparedModelProfile: backed,
      catalog: [{ ...flash, api: undefined, params }],
    }),
  ).toStrictEqual(selected);
});

it("carries a different default while preserving configured and explicit intent", () => {
  const { query, flash, carried } = baseten;
  expect(resolveThinkingSelection(carried)).toStrictEqual({
    requestedLevel: "low",
    level: "low",
    supported: true,
    requestedProfileDefault: true,
  });
  const cfg = { agents: { defaults: { thinkingDefault: "max" } } } as const;
  expect(resolveThinkingSelection({ ...carried, cfg })).toStrictEqual({
    requestedLevel: "max",
    level: "max",
    supported: true,
  });
  for (const level of ["off", "low", "high"] as const) {
    expect(resolveThinkingSelection({ ...carried, cfg, level })).toStrictEqual({
      requestedLevel: level,
      level,
      supported: true,
    });
  }
  const catalog = [{ ...flash, thinkingLevelMap: { high: null } }];
  expect(resolveThinkingSelection({ ...query, catalog })).toStrictEqual({
    requestedLevel: "high",
    level: "low",
    supported: false,
    requestedProfileDefault: true,
  });
});

it("rejects unrelated routes and ignores stale or incompatible Flash defaults", () => {
  const { plugin, flash, carried } = baseten;
  for (const change of [
    { provider: "other" },
    { modelId: modelId.toLowerCase() },
    { modelId: `${modelId}-preview` },
    { runtime: "native" },
    { modelParams: { canonicalModelId: "other" } },
  ]) {
    const prepared = prepareCandidateModelProfile({ ...route, ...change, policy: plugin });
    expect(prepared.modelProfile.resolved.profileId).toBe("openclaw/base");
  }
  for (const change of [
    { id: "other" },
    { api: "openai-responses" },
    { params: { canonicalModelId: "other" } },
  ]) {
    const catalogResolver = () => ({ ...flash, ...change });
    expect(resolveThinkingSelection({ ...carried, catalogResolver })).toStrictEqual(high);
  }
});

it("keeps Pro on its own native default", () => {
  const { plugin, query } = baseten;
  const model = "deepseek-ai/DeepSeek-V4-Pro-0813";
  const sibling = { ...route, modelId: model, wireModelId: model, policy: plugin };
  const preparedModelProfile = prepareCandidateModelProfile(sibling);
  expect(preparedModelProfile.modelProfile.resolved.profileId).toBe("openclaw/base");
  expect(resolveThinkingSelection({ ...query, model, preparedModelProfile })).toStrictEqual({
    requestedLevel: "low",
    level: "low",
    supported: true,
  });
});

it.each(["zai-org/GLM-5.2", "zai-org/GLM-5.2-Fast"])(
  "attributes %s without replacing native intent",
  (model) => {
    const { plugin, query, carried } = baseten;
    const candidate = { ...route, modelId: model, wireModelId: model };
    const preparedModelProfile = prepareCandidateModelProfile({ ...candidate, policy: plugin });
    const cold = prepareCandidateModelProfile({
      ...candidate,
      policy: resolveProviderModelProfilePolicy({ provider }),
    });
    for (const prepared of [cold, preparedModelProfile]) {
      const { resolved } = prepared.modelProfile;
      expect(resolved.profileId).toBe("openclaw/baseten-glm-5-2");
      expect(resolved.selection.source).toBe("class");
      expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
        profileId: resolved.profileId,
        inherited: false,
      });
    }
    const params = { ...query, model, preparedModelProfile };
    const off = { requestedLevel: "off", level: "off", supported: true };
    expect(resolveThinkingSelection(params)).toStrictEqual({
      ...off,
      requestedProfileDefault: true,
    });
    expect(resolveThinkingSelection({ ...params, preparedModelProfile: undefined })).toStrictEqual(
      off,
    );
    expect(resolveThinkingSelection({ ...carried, model })).toStrictEqual(off);
    const alternate = prepareThinkingProfileFixture({
      provider,
      modelId: model,
      wireModelId: model,
      level: "high",
    });
    const changed = { ...params, preparedModelProfile: alternate };
    expect(resolveThinkingSelection(changed)).toStrictEqual({
      ...high,
      requestedProfileDefault: true,
    });
    expect(resolveThinkingSelection({ ...changed, level: "off" })).toStrictEqual(off);
    expect(
      resolveThinkingSelection({
        ...changed,
        cfg: { agents: { defaults: { thinkingDefault: "max" } } },
      }),
    ).toStrictEqual({ requestedLevel: "max", level: "max", supported: true });
    const row = query.catalog.find(({ id }) => id === model);
    assert(row);
    const catalog = [{ ...row, thinkingLevelMap: { off: null } }];
    expect(resolveThinkingSelection({ ...params, catalog })).toStrictEqual(high);
    expect(
      resolveThinkingSelection({ ...params, catalog, preparedModelProfile: undefined }),
    ).toStrictEqual(high);
  },
);

it("attributes the binary default only to the bundled Nemotron route", () => {
  const { plugin, query, carried } = baseten;
  const model = "nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B";
  const candidate = { ...route, modelId: model, wireModelId: model, policy: plugin };
  const preparedModelProfile = prepareCandidateModelProfile(candidate);
  const cold = prepareCandidateModelProfile({
    ...candidate,
    policy: resolveProviderModelProfilePolicy({ provider }),
  });
  for (const prepared of [cold, preparedModelProfile]) {
    const { resolved } = prepared.modelProfile;
    expect(resolved.profileId).toBe("openclaw/baseten-binary-template");
    expect(resolved.selection.source).toBe("class");
    expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
      profileId: resolved.profileId,
      inherited: false,
    });
  }
  for (const other of [
    { provider: "other" },
    { runtime: "native" },
    { modelId: model.toLowerCase() },
    { modelId: model + "-preview" },
    { modelId: "moonshotai/Kimi-K2.6" },
    { modelParams: { canonicalModelId: modelId } },
  ]) {
    expect(
      prepareCandidateModelProfile({ ...candidate, ...other }).modelProfile.resolved.profileId,
    ).toBe("openclaw/base");
  }
  const params = { ...query, model, preparedModelProfile };
  const off = { requestedLevel: "off", level: "off", supported: true };
  const on = { requestedLevel: "low", level: "low", supported: true };
  expect(resolveThinkingSelection(params)).toStrictEqual({ ...off, requestedProfileDefault: true });
  expect(resolveThinkingSelection({ ...carried, model })).toStrictEqual(off);
  expect(resolveThinkingSelection({ ...params, preparedModelProfile: undefined })).toStrictEqual(
    off,
  );
  const changed = {
    ...params,
    preparedModelProfile: prepareThinkingProfileFixture({
      provider,
      modelId: model,
      wireModelId: model,
      level: "low",
    }),
  };
  expect(resolveThinkingSelection(changed)).toStrictEqual({ ...on, requestedProfileDefault: true });
  expect(resolveThinkingSelection({ ...changed, level: "off" })).toStrictEqual(off);
  expect(
    resolveThinkingSelection({
      ...params,
      cfg: { agents: { defaults: { thinkingDefault: "low" } } },
    }),
  ).toStrictEqual(on);
  const row = query.catalog.find(({ id }) => id === model);
  assert(row);
  expect(
    resolveThinkingSelection({ ...params, catalog: [{ ...row, thinkingLevelMap: { off: null } }] }),
  ).toStrictEqual(on);
});
