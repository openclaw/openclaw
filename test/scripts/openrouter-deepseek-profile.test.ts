import { createAiTransportHost, runWithAiTransportHost } from "@openclaw/ai";
import { clampThinkingLevel } from "@openclaw/ai/internal/runtime";
import { createOpenAICompletionsTransportStreamFn } from "@openclaw/ai/transports";
import { expectDefined } from "@openclaw/normalization-core";
import { beforeAll, expect, it } from "vitest";
import { applyExtraParamsToAgent } from "../../src/agents/embedded-agent-runner/extra-params.js";
import {
  mapThinkingLevel,
  mapThinkingLevelForProvider,
} from "../../src/agents/embedded-agent-runner/utils.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import { resolveConfiguredModelRef } from "../../src/agents/model-selection-shared.js";
import { resolveThinkingSelectionCore } from "../../src/agents/model-thinking-default-core.js";
import { resolveProviderRequestCapabilities } from "../../src/agents/provider-attribution.js";
import { buildAgentRuntimePlan } from "../../src/agents/runtime-plan/build.js";
import { makeProviderModelFixture } from "../../src/agents/test-helpers/provider-model-fixture.js";
import {
  resolveThinkingSelectionForModel,
  type ThinkLevel,
  type ThinkingCatalogEntry,
} from "../../src/auto-reply/thinking.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { registerSingleProviderPlugin } from "../../src/plugin-sdk/plugin-test-runtime.js";
import { attachModelProviderRuntimePluginHandle } from "../../src/plugins/provider-hook-runtime.js";
import { resolveProviderModelProfilePolicy } from "../../src/plugins/provider-model-profiles.js";
import { loadBundledPluginFacade } from "../../src/test-utils/bundled-plugin-public-surface.js";

const provider = "openrouter";
const profileId = "openclaw/openrouter-deepseek-v4";
const flash = "deepseek/deepseek-v4-flash";
const pro = "deepseek/deepseek-v4-pro";
const route = {
  provider,
  api: "openai-completions",
  baseUrl: "https://openrouter.ai/api/v1",
  reasoning: true,
};
let plugin: Awaited<ReturnType<typeof registerSingleProviderPlugin>>;

beforeAll(async () => {
  const entry = await loadBundledPluginFacade<{
    default: Parameters<typeof registerSingleProviderPlugin>[0];
  }>({ pluginId: provider, artifactBasename: "index.js" });
  plugin = await registerSingleProviderPlugin(entry.default);
});

function candidate(modelId: string, wireModelId = modelId, cfg: OpenClawConfig = {}) {
  const policy = resolveProviderModelProfilePolicy({
    provider,
    runtimeHandle: { provider, modelId, plugin },
  });
  const preparedModelProfile = prepareCandidateModelProfile({
    provider,
    modelId,
    wireModelId,
    config: cfg,
    runtime: "openclaw",
    policy,
  });
  return {
    cfg,
    provider,
    model: modelId,
    agentRuntime: "openclaw",
    catalog: [{ ...route, id: wireModelId }],
    providerPolicySource: { providers: [{ provider: plugin }] },
    preparedModelProfile,
  };
}

type PreparedRequest = Pick<
  ReturnType<typeof candidate>,
  "cfg" | "model" | "preparedModelProfile"
> & {
  catalog: readonly ThinkingCatalogEntry[];
  expectedCacheTtl?: string;
};

async function request(
  id: string,
  level?: ThinkLevel,
  baseUrl = route.baseUrl,
  prepared?: PreparedRequest,
) {
  const target = { provider, modelId: prepared?.model ?? id };
  const config = prepared?.cfg;
  const providerRuntimeHandle = { ...target, config, plugin, prepared: true as const };
  const model = attachModelProviderRuntimePluginHandle(
    makeProviderModelFixture<"openai-completions">({
      ...route,
      id,
      baseUrl,
      thinkingLevelMap: prepared?.catalog.find((row) => row.id === id)?.thinkingLevelMap,
    }),
    providerRuntimeHandle,
  );
  const thinkingLevel = mapThinkingLevelForProvider(level, model);
  const admitted = prepared
    ? clampThinkingLevel(model, mapThinkingLevel(thinkingLevel))
    : undefined;
  const agent = { streamFn: createOpenAICompletionsTransportStreamFn() };
  if (prepared) {
    const plan = buildAgentRuntimePlan({
      ...target,
      model,
      config,
      providerRuntimeHandle,
      thinkingLevel,
      preparedModelProfile: prepared.preparedModelProfile,
    });
    expect(plan.modelProfile).toBe(prepared.preparedModelProfile.modelProfile);
    const cachePreference = plan.transport.resolveCachePreference?.({ ...target, model });
    expect(cachePreference).toBeUndefined();
    applyExtraParamsToAgent(
      agent,
      config,
      provider,
      target.modelId,
      undefined,
      thinkingLevel,
      undefined,
      undefined,
      model,
      undefined,
      undefined,
      { preparedExtraParams: plan.transport.extraParams, cachePreference },
    );
  } else {
    const wrap = level === undefined ? plugin.wrapSimpleCompletionStreamFn : plugin.wrapStreamFn;
    agent.streamFn = expectDefined(
      wrap?.({
        ...target,
        model,
        ...(thinkingLevel === undefined ? { sourceApi: model.api } : { thinkingLevel }),
        streamFn: agent.streamFn,
      }),
      "registered OpenRouter wrapper",
    );
  }
  const requests: Request[] = [];
  const host = createAiTransportHost({
    resolveProviderRequestCapabilities,
    buildModelFetch: () => async (input, init) => {
      requests.push(new Request(input, init));
      return new Response(
        'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  await runWithAiTransportHost(host, async () => {
    const stream = await agent.streamFn(
      model,
      { messages: [{ role: "user", content: "Reply with one word.", timestamp: 0 }] },
      {
        apiKey: "synthetic-openrouter-key",
        ...(admitted === undefined ? {} : { reasoning: admitted }),
      },
    );
    expect(await stream.result()).toMatchObject({ stopReason: "stop" });
  });
  expect(requests).toHaveLength(1);
  const sent = expectDefined(requests[0], "serialized OpenRouter request");
  expect(sent.url).toBe(`${baseUrl}/chat/completions`);
  expect(sent.headers.get("authorization")).toBe("Bearer synthetic-openrouter-key");
  expect(sent.headers.get("X-OpenRouter-Cache")).toBe(prepared?.expectedCacheTtl ? "true" : null);
  expect(sent.headers.get("X-OpenRouter-Cache-TTL")).toBe(prepared?.expectedCacheTtl ?? null);
  expect(sent.headers.has("X-OpenRouter-Cache-Clear")).toBe(false);
  const body: unknown = await sent.json();
  expect(body).toMatchObject({
    model: id,
    messages: [{ role: "user", content: "Reply with one word." }],
    stream: true,
  });
  expect(body).not.toHaveProperty("prompt_cache_key");
  expect(body).not.toHaveProperty("prompt_cache_retention");
  expect(body).not.toHaveProperty("prompt_cache_options");
  expect(JSON.stringify(body)).not.toContain("cache_control");
  expect(body).not.toHaveProperty("thinking");
  expect(body).not.toHaveProperty("reasoning_effort");
  expect(JSON.stringify(body)).not.toMatch(/openclaw\/|modelProfile|requestedProfileDefault/u);
  return body;
}

it.each([flash, pro])("preserves the complete fallback request for %s", async (modelId) => {
  const params = candidate(modelId);
  const { resolved, toolSearch } = params.preparedModelProfile.modelProfile;
  expect(resolved.profileId).toBe(profileId);
  expect(resolved.selection.source).toBe("class");
  expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level: "high" });
  expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual(["openclaw/base", profileId]);
  expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
    profileId,
    packIdentity: "openclaw/built-in",
    inherited: false,
  });
  expect(toolSearch?.origins.searchDefaultLimit).toMatchObject({
    profileId: "openclaw/base",
    inherited: true,
  });
  const legacy = resolveThinkingSelectionForModel({ ...params, preparedModelProfile: undefined });
  expect(legacy).toEqual({ requestedLevel: "high", level: "high", supported: true });
  const selected = resolveThinkingSelectionCore({ ...params, cfg: {} });
  expect(selected).toEqual({ ...legacy, requestedProfileDefault: true });
  const body = await request(modelId, selected.level, route.baseUrl, params);
  expect(body).not.toHaveProperty("provider");
  expect(body).toMatchObject({ model: modelId, reasoning: { effort: "high" } });
  expect(body).not.toHaveProperty("store");
  const base = candidate(modelId, modelId, {
    agents: { defaults: { modelProfile: "openclaw/base" } },
  });
  expect(base.preparedModelProfile.modelProfile.resolved.profileId).toBe("openclaw/base");
  expect(body).toEqual(await request(modelId, legacy.level, route.baseUrl, base));
  expect(body).toEqual(await request(modelId, legacy.level));
  expect(body).toEqual(await request(modelId));
});

it("retains the existing GPT-5 prompt class when a V4 suffix overlaps", () => {
  const params = candidate("deepseek/deepseek-v4-flash:gpt-5");
  expect(params.preparedModelProfile.modelProfile.resolved).toMatchObject({
    profileId: "openclaw/gpt-5",
    selection: { source: "class" },
  });
  expect(resolveThinkingSelectionForModel(params)).toEqual({
    requestedLevel: "high",
    level: "high",
    supported: true,
  });
});

it.each([
  ["openrouter/deepseek-v4-flash", "openrouter/deepseek-v4-flash", flash],
  ["openrouter/openrouter/deepseek-v4-pro", "openrouter/deepseek-v4-pro", pro],
  ["openrouter/deepseek-v4-flash:nitro", "openrouter/deepseek-v4-flash:nitro", `${flash}:nitro`],
])("selects the V4 profile from configured route %s", (primary, canonical, wire) => {
  const ref = expectDefined(
    resolveConfiguredModelRef({
      defaultProvider: "openai",
      cfg: { agents: { defaults: { model: { primary } } } },
    }),
    "configured model",
  );
  expect(ref).toEqual({ provider, model: canonical });
  expect(candidate(ref.model, wire).preparedModelProfile.modelProfile.resolved.profileId).toBe(
    profileId,
  );
});

it.each([
  ["openrouter/deepseek/deepseek-v4-flash", flash],
  ["openrouter/deepseek-v4-flash", flash],
  ["openrouter/deepseek-v4-pro", pro],
  ["openrouter/deepseek-v4-flash:nitro", `${flash}:nitro`],
  ["openrouter/deepseek-v4-pro:floor:exacto", `${pro}:floor:exacto`],
])("binds %s to its normalized wire alias and rejects a stale wire", async (modelId, wire) => {
  const model = makeProviderModelFixture<"openai-completions">({
    ...route,
    id: modelId,
    baseUrl: "https://openrouter.ai/v1/",
  });
  const normalized = expectDefined(
    plugin.normalizeResolvedModel?.({ provider, modelId, model }),
    "normalized OpenRouter route",
  );
  expect(normalized).toMatchObject({ id: wire, baseUrl: route.baseUrl });
  expect(candidate(modelId, wire).preparedModelProfile.modelProfile.resolved).toMatchObject({
    profileId,
    selection: { source: "class" },
    context: { canonicalModelId: modelId, wireModelId: wire },
  });
  expect(plugin.isCacheTtlEligible?.({ provider, modelId })).toBe(true);
  const params = candidate(modelId, normalized.id, {
    agents: { defaults: { modelProfile: profileId } },
  });
  expect(params.preparedModelProfile.modelProfile.resolved).toMatchObject({
    profileId,
    selection: { source: "defaults-explicit" },
    context: { canonicalModelId: modelId, wireModelId: wire },
  });
  const selected = resolveThinkingSelectionCore({ ...params, catalogResolver: () => normalized });
  expect(selected).toEqual({
    requestedLevel: "high",
    level: "high",
    supported: true,
    requestedProfileDefault: true,
  });
  expect(await request(normalized.id, selected.level, normalized.baseUrl, params)).toMatchObject({
    model: wire,
    reasoning: { effort: "high" },
  });
  expect(
    resolveThinkingSelectionCore({
      ...params,
      catalogResolver: () => ({ ...normalized, id: wire === flash ? pro : flash }),
    }),
  ).toEqual({ requestedLevel: "high", level: "high", supported: true });
});

it("keeps provider privacy, model routing and response-cache headers on the prepared request", async () => {
  const params = candidate(pro, pro, {
    models: {
      providers: {
        openrouter: {
          baseUrl: route.baseUrl,
          models: [],
          params: { provider: { data_collection: "deny", zdr: true, sort: "price" } },
        },
      },
    },
    agents: {
      defaults: {
        models: {
          [`openrouter/${pro}`]: {
            params: {
              provider: { order: ["deepinfra"], allow_fallbacks: false, sort: "latency" },
              responseCache: true,
              responseCacheTtlSeconds: 300,
              cacheRetention: "none",
            },
          },
        },
      },
    },
  });
  const selected = resolveThinkingSelectionCore(params);
  expect(selected).toEqual({
    requestedLevel: "high",
    level: "high",
    supported: true,
    requestedProfileDefault: true,
  });
  const body = await request(pro, selected.level, route.baseUrl, {
    ...params,
    expectedCacheTtl: "300",
  });
  expect(body).toHaveProperty("provider", {
    data_collection: "deny",
    zdr: true,
    order: ["deepinfra"],
    allow_fallbacks: false,
    sort: "latency",
  });
  expect(body).toMatchObject({ model: pro, reasoning: { effort: "high" } });
  expect(body).not.toHaveProperty("responseCache");
  expect(body).not.toHaveProperty("responseCacheTtlSeconds");
  expect(body).not.toHaveProperty("cacheRetention");
});

it("keeps configured and explicit effort ahead of an alternate profile", async () => {
  const params = {
    ...candidate(flash),
    preparedModelProfile: prepareThinkingProfileFixture({
      provider,
      modelId: flash,
      wireModelId: flash,
      level: "xhigh",
    }),
  };
  const selected = resolveThinkingSelectionForModel(params);
  expect(selected).toEqual({
    requestedLevel: "xhigh",
    level: "xhigh",
    supported: true,
    requestedProfileDefault: true,
  });
  expect(await request(flash, selected.level)).toMatchObject({
    reasoning: { effort: "xhigh" },
  });
  expect(await request(flash, selected.level, route.baseUrl, params)).toMatchObject({
    reasoning: { effort: "high" },
  });
  const mapped = {
    ...params,
    catalog: [{ ...route, id: flash, thinkingLevelMap: { xhigh: "xhigh" } }],
  };
  const supported = resolveThinkingSelectionForModel(mapped);
  expect(supported).toEqual(selected);
  expect(await request(flash, supported.level, route.baseUrl, mapped)).toMatchObject({
    reasoning: { effort: "xhigh" },
  });
  const baseUrl = "https://proxy.example/v1";
  const custom = {
    ...params,
    cfg: {
      agents: { defaults: { params: { responseCache: true, responseCacheTtlSeconds: 300 } } },
    },
    catalog: [{ ...route, id: flash, baseUrl }],
  };
  const proxy = resolveThinkingSelectionCore(custom);
  expect(proxy).toEqual({ requestedLevel: "high", level: "high", supported: true });
  expect(await request(flash, proxy.level, baseUrl, custom)).toMatchObject({
    reasoning: { effort: "high" },
  });
  const cfg = { agents: { defaults: { thinkingDefault: "low" as const } } };
  const configured = resolveThinkingSelectionCore({ ...params, cfg });
  expect(configured).toEqual({ requestedLevel: "low", level: "low", supported: true });
  expect(await request(flash, configured.level, route.baseUrl, { ...params, cfg })).toMatchObject({
    reasoning: { effort: "high" },
  });
  const explicit = resolveThinkingSelectionCore({ ...params, cfg, level: "off" });
  expect(explicit).toEqual({ requestedLevel: "off", level: "off", supported: true });
  expect(await request(flash, explicit.level, route.baseUrl, { ...params, cfg })).toMatchObject({
    reasoning: { effort: "none" },
  });
});

it("defers to listed effort, mandatory reasoning and row-owned defaults", () => {
  const params = candidate(pro);
  const row = { ...route, id: pro };
  for (const [entry, expected] of [
    [{ ...row, compat: { supportedReasoningEfforts: ["none", "medium", "high"] } }, "medium"],
    [{ ...row, compat: { supportedReasoningEfforts: ["high"] } }, "high"],
    [{ ...row, compat: { supportedReasoningEfforts: [] } }, "low"],
    [{ ...row, compat: { supportsReasoningEffort: false } }, "low"],
    [{ ...row, compat: { defaultThinkingLevel: "high" } }, "high"],
    [{ ...row, thinkingLevelMap: { high: null } }, "medium"],
    [{ ...row, reasoning: false }, "off"],
  ] as const) {
    expect(resolveThinkingSelectionForModel({ ...params, catalog: [entry] })).toEqual({
      requestedLevel: expected,
      level: expected,
      supported: true,
    });
  }
  const required = {
    ...row,
    compat: { supportedReasoningEfforts: ["low", "high"], thinkingRequired: true },
    thinkingLevelMap: { off: null },
  };
  expect(
    resolveThinkingSelectionForModel({ ...params, catalog: [required], level: "off" }),
  ).toEqual({
    requestedLevel: "off",
    level: "low",
    supported: false,
  });
});

it("never attributes the fallback to a stale candidate or a different route", () => {
  const params = candidate(flash);
  const row = { ...route, id: flash };
  for (const selection of [
    { ...params, preparedModelProfile: candidate(pro).preparedModelProfile },
    { ...params, catalog: [] },
    {
      ...params,
      catalog: [],
      preparedModelProfile: prepareCandidateModelProfile({
        provider,
        modelId: flash,
        runtime: "openclaw",
        policy: plugin,
      }),
    },
    { ...params, catalogResolver: () => ({ ...row, id: pro }) },
    { ...params, catalog: [{ ...row, params: { canonicalModelId: pro } }] },
    { ...params, catalog: [{ ...row, api: "openai-responses" }] },
    { ...params, agentRuntime: "native" },
  ]) {
    expect(resolveThinkingSelectionForModel(selection)).toEqual({
      requestedLevel: "high",
      level: "high",
      supported: true,
    });
  }
});

it("leaves cache pruning disabled for unmatched short references", () => {
  for (const modelId of [
    "openrouter/deepseek-v4-flash:free:nitro",
    "openrouter/auto",
    "deepseek-v4-pro",
  ]) {
    expect(plugin.isCacheTtlEligible?.({ provider, modelId })).toBe(false);
  }
});

it("restricts both automatic and explicit selection to OpenRouter V4 embedded chat", () => {
  const params = {
    provider,
    modelId: flash,
    runtime: "openclaw",
    policy: plugin,
  };
  for (const input of [
    { ...params, provider: "deepseek" },
    { ...params, runtime: "native" },
    { ...params, modelId: "deepseek/deepseek-v4-flash-vision-exp" },
    { ...params, modelId: "deepseek/deepseek-v3.2" },
  ]) {
    expect(prepareCandidateModelProfile(input).modelProfile.resolved.profileId).toBe(
      "openclaw/base",
    );
    expect(() =>
      prepareCandidateModelProfile({
        ...input,
        config: { agents: { defaults: { modelProfile: profileId } } },
      }),
    ).toThrow("Explicit profile does not apply");
  }
});
