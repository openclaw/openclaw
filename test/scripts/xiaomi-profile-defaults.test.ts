import { applyProviderPayloadHook, buildOpenAICompletionsParams } from "@openclaw/ai/transports";
import { expectDefined } from "@openclaw/normalization-core";
import { assert, expect, it } from "vitest";
import { configureAiTransportRuntimeHost } from "../../src/agents/ai-transport-runtime-host.js";
import { configuredModelCatalogEntry } from "../../src/agents/model-catalog-entry.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import { resolveThinkingSelection } from "../../src/agents/model-thinking-default.js";
import { makeProviderModelFixture } from "../../src/agents/test-helpers/provider-model-fixture.js";
import {
  resolveProviderThinkingLevel,
  resolveThinkingSelectionForModel,
} from "../../src/auto-reply/thinking.js";
import { createAssistantMessageEventStream } from "../../src/llm/utils/event-stream.js";
import { runProviderStaticCatalog } from "../../src/plugins/provider-discovery.js";
import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "../../src/test-utils/plugin-registration.js";
import {
  expectedThinking,
  expectedProfileThinking,
} from "../helpers/expected-thinking-selection.js";
import { loadBundledProviderPlugin } from "../helpers/media-generation/bundled-provider-builders.js";

const mimo25 = { modelId: "mimo-v2.5", profileId: "openclaw/xiaomi-mimo-2-5" };
const mimo25Pro = { modelId: "mimo-v2.5-pro", profileId: "openclaw/xiaomi-mimo-2-5-pro" };
const pro = { modelId: "mimo-v2.6-pro", profileId: "openclaw/xiaomi-mimo-2-6-pro" };
const flash = { modelId: "mimo-v2.6-flash", profileId: "openclaw/xiaomi-mimo-2-6-flash" };
const ultraSpeed = {
  modelId: "mimo-v2.6-pro-ultraspeed",
  profileId: "openclaw/xiaomi-mimo-2-6-pro-ultraspeed",
};
const routes = ["xiaomi", "xiaomi-token-plan"].flatMap((provider) => [
  { provider, ...mimo25, sibling: pro },
  { provider, ...mimo25Pro, sibling: mimo25 },
  { provider, ...pro, sibling: flash },
  { provider, ...flash, sibling: pro },
]);
routes.push({ provider: "xiaomi", ...ultraSpeed, sibling: pro });

it.each(routes)("binds $provider/$modelId and inherits base tools", (scenario) => {
  const { provider, modelId, profileId, sibling } = scenario;
  const route = { provider, modelId, wireModelId: modelId, runtime: "openclaw" };
  const previous = prepareCandidateModelProfile(route);
  const { resolved, codeMode, toolSearch } = previous.modelProfile;
  expect(resolved.profileId).toBe(profileId);
  expect(resolved.selection.source).toBe("model");
  expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual(["openclaw/base", profileId]);
  expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level: "high" });
  expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
    profileId,
    packIdentity: "openclaw/built-in",
    inherited: false,
  });
  const base = { profileId: "openclaw/base", inherited: true };
  expect(codeMode?.origins.enabled).toMatchObject(base);
  expect(toolSearch?.origins.searchDefaultLimit).toMatchObject(base);
  const switched = prepareCandidateModelProfile({ ...route, previous, modelId: sibling.modelId });
  expect(switched.modelProfile.resolved).toMatchObject({
    profileId: sibling.profileId,
    selection: { source: "model" },
    context: { canonicalModelId: sibling.modelId, wireModelId: modelId },
    origins: {
      "/behavior/chat/defaults/reasoning/level": { profileId: sibling.profileId, inherited: false },
    },
  });
  for (const change of [
    { provider: "mimo" },
    { modelId: "mimo-v2.6-flash-preview" },
    { provider: "xiaomi-token-plan", modelId: ultraSpeed.modelId },
    { modelId: "MIMO-V2.6-PRO-ULTRASPEED" },
    { modelId: "MIMO-V2.5" },
    { modelId: "MIMO-V2.5-PRO" },
    { modelId: "MIMO-V2.6-PRO" },
    { modelId: "MIMO-V2.6-FLASH" },
    { runtime: "fixture-native" },
    { config: { agents: { defaults: { modelProfile: "openclaw/base" } } } },
  ]) {
    const next = prepareCandidateModelProfile({ ...route, previous, ...change });
    expect(next.modelProfile.resolved.profileId).toBe("openclaw/base");
  }
});

it.each(routes)("keeps $provider/$modelId cold and active defaults", async (scenario) => {
  const { provider, modelId, sibling } = scenario;
  const route = { provider, modelId, wireModelId: modelId, runtime: "openclaw" };
  const plugin = await loadBundledProviderPlugin("xiaomi");
  const { providers } = await registerProviderPlugin({ plugin, id: "xiaomi", name: "Xiaomi" });
  const owner = requireRegisteredProvider(providers, provider);
  const result = await runProviderStaticCatalog({ provider: owner });
  assert(result && "provider" in result);
  const providerConfig = result.provider;
  if (provider === "xiaomi-token-plan") {
    expect(providerConfig.models.some((row) => row.id === ultraSpeed.modelId)).toBe(false);
  }
  const model = expectDefined(
    providerConfig.models.find((entry) => entry.id === modelId),
    modelId,
  );
  const row = configuredModelCatalogEntry({ provider, id: modelId, model, providerConfig });
  expect(row).toMatchObject({
    api: "openai-completions",
    reasoning: true,
  });
  if (modelId === mimo25Pro.modelId || modelId === ultraSpeed.modelId) {
    expect(row.compat ?? {}).not.toHaveProperty("codeMode");
  } else {
    expect(row.compat).toMatchObject({ codeMode: "preferred" });
  }
  expect(row.compat ?? {}).not.toHaveProperty("defaultThinkingLevel");
  expect(row.compat ?? {}).not.toHaveProperty("thinkingLevels");
  const query = {
    provider,
    model: modelId,
    agentRuntime: route.runtime,
    providerPolicySource: { providers: [{ provider: owner }] },
    catalog: [row],
    preparedModelProfile: prepareCandidateModelProfile(route),
  };
  const select = (overrides: Parameters<typeof resolveThinkingSelectionForModel>[0] = {}) =>
    resolveThinkingSelectionForModel({ ...query, ...overrides });
  const high = { requestedLevel: "high", level: "high", supported: true };
  const medium = { requestedLevel: "medium", level: "medium", supported: true };
  expect(select({ providerPolicySource: { providers: [] } })).toStrictEqual(medium);
  expect(select({ preparedModelProfile: undefined })).toStrictEqual(high);
  const stale = prepareCandidateModelProfile({ ...route, modelId: sibling.modelId });
  expect(select({ preparedModelProfile: stale })).toStrictEqual(high);
  expect(select({ catalog: [{ ...row, thinkingLevelMap: { high: null } }] })).toStrictEqual(medium);
  expect(select({ catalog: [{ ...row, compat: { defaultThinkingLevel: "low" } }] })).toStrictEqual(
    expectedThinking("low", "low", true),
  );
  const ordinary = select();
  expect(ordinary).toStrictEqual({ ...high, requestedProfileDefault: true });
  const namedPro = prepareCandidateModelProfile({
    ...route,
    config: { agents: { defaults: { modelProfile: pro.profileId } } },
  });
  expect(namedPro.modelProfile.resolved).toMatchObject({
    profileId: pro.profileId,
    selection: { source: "defaults-explicit" },
  });
  expect(select({ preparedModelProfile: namedPro })).toStrictEqual(ordinary);
  const alternate = (wireModelId: string, level: "max" | "adaptive" = "max") =>
    prepareThinkingProfileFixture({ provider, modelId, wireModelId, level });
  const preparedMax = alternate(modelId);
  const maximum = select({ preparedModelProfile: preparedMax });
  expect(maximum).toStrictEqual(expectedProfileThinking("max", "max", true));
  expect(
    select({
      preparedModelProfile: alternate(modelId, "adaptive"),
    }),
  ).toStrictEqual(expectedProfileThinking("adaptive", "high", false));
  const alias = { ...row, id: "deployment" };
  const catalogResolver = () => alias;
  expect(select({ catalogResolver, preparedModelProfile: preparedMax })).toStrictEqual(high);
  expect(select({ catalogResolver, preparedModelProfile: alternate(alias.id) })).toStrictEqual(
    maximum,
  );
  const off = { requestedLevel: "off", level: "off", supported: true };
  const explicit = select({ level: "off", preparedModelProfile: preparedMax });
  expect(explicit).toStrictEqual(off);
  expect(select({ configuredReasoning: false })).toStrictEqual(off);
  const configured = {
    ...query,
    cfg: { agents: { defaults: { thinkingDefault: "low" } } },
    preparedModelProfile: preparedMax,
  } as const;
  const low = resolveThinkingSelection(configured);
  expect(low).toStrictEqual({ requestedLevel: "low", level: "low", supported: true });
  expect(resolveThinkingSelection({ ...configured, level: "off" })).toStrictEqual(off);

  configureAiTransportRuntimeHost();
  const wire = makeProviderModelFixture<"openai-completions">({
    provider,
    id: modelId,
    api: "openai-completions",
    baseUrl: providerConfig.baseUrl,
    reasoning: row.reasoning,
  });
  const wireContext = {
    systemPrompt: "Stable MiMo fixture.",
    messages: [{ role: "user" as const, content: "hello", timestamp: 0 }],
  };
  const promptBytes = JSON.stringify([
    { role: "system", content: wireContext.systemPrompt },
    { role: "user", content: wireContext.messages[0]!.content },
  ]);
  const requests: unknown[] = [];
  for (const { level } of [ordinary, maximum, explicit, low]) {
    const wrapped = owner.wrapStreamFn?.({
      provider,
      modelId,
      model: wire,
      thinkingLevel: resolveProviderThinkingLevel({ provider, model: modelId, level }),
      streamFn: async (wireModel, context, options) => {
        const payload = buildOpenAICompletionsParams(wireModel, context, undefined);
        requests.push(await applyProviderPayloadHook(options, payload, wireModel));
        return createAssistantMessageEventStream();
      },
    });
    assert(wrapped);
    await wrapped(wire, wireContext);
  }
  expect(requests).toMatchObject([
    { model: modelId, thinking: { type: "enabled" }, reasoning_effort: "high" },
    { model: modelId, thinking: { type: "enabled" }, reasoning_effort: "max" },
    { model: modelId, thinking: { type: "disabled" } },
    { model: modelId, thinking: { type: "enabled" }, reasoning_effort: "high" },
  ]);
  expect(requests[2]).not.toHaveProperty("reasoning_effort");
  for (const request of requests) {
    expect(JSON.stringify(request)).toContain(`"messages":${promptBytes}`);
  }
});
