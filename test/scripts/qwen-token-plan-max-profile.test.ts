import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { configuredModelCatalogEntry } from "../../src/agents/model-catalog-entry.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import { resolveThinkingSelectionForModel } from "../../src/auto-reply/thinking.js";
import { runProviderStaticCatalog } from "../../src/plugins/provider-discovery.js";
import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "../../src/test-utils/plugin-registration.js";
import { loadBundledProviderPlugin } from "../helpers/media-generation/bundled-provider-builders.js";

const provider = "qwen-token-plan";
const modelId = "qwen3.8-max";
const profileId = "openclaw/qwen-token-plan-qwen-3-8-max";
const route = { provider, modelId, wireModelId: modelId, runtime: "openclaw" };
const fallback = { requestedLevel: "xhigh", level: "xhigh", supported: true };

it("binds Token Plan Max separately from direct Max and inherits the base tool defaults", () => {
  const prepared = prepareCandidateModelProfile(route);
  const { resolved, codeMode, toolSearch } = prepared.modelProfile;
  expect(resolved.profileId).toBe(profileId);
  expect(resolved.selection.source).toBe("model");
  expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual(["openclaw/base", profileId]);
  expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level: "xhigh" });
  expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
    profileId,
    packIdentity: "openclaw/built-in",
    inherited: false,
  });
  const base = { profileId: "openclaw/base", inherited: true };
  expect(codeMode?.origins.enabled).toMatchObject(base);
  expect(toolSearch?.origins.searchDefaultLimit).toMatchObject(base);
  expect(prepareCandidateModelProfile({ ...route, config: {}, previous: prepared })).toBe(prepared);
  for (const [change, expected] of [
    [{ provider: "qwen" }, "openclaw/qwen-3-8-max"],
    [{ provider: "bailian-token-plan" }, "openclaw/base"],
    [{ modelId: "qwen3.8-max-preview" }, "openclaw/base"],
    [{ modelId: "QWEN3.8-MAX" }, "openclaw/base"],
    [{ runtime: "fixture-native" }, "openclaw/base"],
  ] as const) {
    const next = prepareCandidateModelProfile({ ...route, ...change, previous: prepared });
    expect(next.modelProfile.resolved.profileId).toBe(expected);
  }
});

it("keeps the registered Token Plan Max offer and accepts a profile request", async () => {
  const plugin = await loadBundledProviderPlugin("qwen");
  const { providers } = await registerProviderPlugin({ plugin, id: "qwen", name: "Qwen" });
  const owner = requireRegisteredProvider(providers, provider);
  const result = await runProviderStaticCatalog({ provider: owner });
  if (!result || !("provider" in result)) {
    throw new Error("Missing Token Plan static catalog");
  }
  const providerConfig = result.provider;
  const model = expectDefined(
    providerConfig.models.find((entry) => entry.id === modelId),
    "Token Plan Max",
  );
  expect(model).toMatchObject({
    reasoning: true,
    input: ["text", "image"],
    thinkingLevelMap: { minimal: "low", high: "xhigh", max: "xhigh" },
    compat: { codeMode: "capable", supportedReasoningEfforts: ["low", "medium", "xhigh"] },
  });
  expect(model.compat).not.toHaveProperty("defaultThinkingLevel");
  const row = configuredModelCatalogEntry({ provider, id: modelId, model, providerConfig });
  const selection = {
    provider,
    model: modelId,
    agentRuntime: route.runtime,
    providerPolicySource: { providers: [{ provider: owner }] },
    catalog: [row],
  };
  const preparedModelProfile = prepareCandidateModelProfile(route);
  expect(resolveThinkingSelectionForModel(selection)).toStrictEqual(fallback);
  expect(resolveThinkingSelectionForModel({ ...selection, preparedModelProfile })).toStrictEqual({
    ...fallback,
    requestedProfileDefault: true,
  });
  for (const level of ["off", "low", "medium", "xhigh"] as const) {
    expect(
      resolveThinkingSelectionForModel({ ...selection, preparedModelProfile, level }),
    ).toStrictEqual({ requestedLevel: level, level, supported: true });
  }
  const alias = { ...row, id: "qwen4-max" };
  const alternate = prepareThinkingProfileFixture({
    provider,
    modelId,
    wireModelId: alias.id,
    level: "medium",
  });
  const select = (candidate: typeof row) =>
    resolveThinkingSelectionForModel({
      ...selection,
      catalogResolver: () => candidate,
      preparedModelProfile: alternate,
    });
  for (const baseUrl of [
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
    "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    "https://example.test/v1",
    undefined,
  ]) {
    expect(select({ ...alias, baseUrl })).toStrictEqual({
      requestedLevel: "medium",
      level: "medium",
      supported: true,
      requestedProfileDefault: true,
    });
  }
  expect(select(row)).toStrictEqual(fallback);
  expect(select({ ...alias, api: "anthropic-messages" })).toStrictEqual(fallback);
  expect(select({ ...alias, configuredReasoning: false })).toStrictEqual({
    requestedLevel: "off",
    level: "off",
    supported: true,
  });
  expect(select({ ...alias, compat: { defaultThinkingLevel: "low" } })).toStrictEqual({
    requestedLevel: "low",
    level: "low",
    supported: true,
  });
});
