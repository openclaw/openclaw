import assert from "node:assert/strict";
import path from "node:path";
import { createAiTransportHost, getAiTransportHost, runWithAiTransportHost } from "@openclaw/ai";
import { createOpenAICompletionsTransportStreamFn } from "@openclaw/ai/transports";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  applyExtraParamsToAgent,
  resolvePreparedExtraParams,
} from "../../src/agents/embedded-agent-runner/extra-params.js";
import { prepareEmbeddedThinking } from "../../src/agents/embedded-agent-runner/utils.js";
import { configuredModelCatalogEntry } from "../../src/agents/model-catalog-entry.js";
import { overlayCatalogMetadata } from "../../src/agents/model-catalog-metadata.js";
import type { ModelCatalogEntry } from "../../src/agents/model-catalog.types.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import type { PreparedCandidateModelProfile } from "../../src/agents/model-profile.types.js";
import { makeProviderModelFixture } from "../../src/agents/test-helpers/provider-model-fixture.js";
import {
  resolveThinkingSelectionForModel,
  type ThinkLevel,
} from "../../src/auto-reply/thinking.js";
import {
  buildOpenAICompatibleLiveModels,
  clearLiveCatalogCacheForTests,
  type LiveModelCatalogFetchGuard,
} from "../../src/plugin-sdk/provider-catalog-live-runtime.js";
import { createPluginRuntimeMock } from "../../src/plugin-sdk/test-helpers/plugin-runtime-mock.js";
import { withPluginMetadataSnapshotScope } from "../../src/plugins/current-plugin-metadata-snapshot.js";
import { discoverOpenClawPlugins } from "../../src/plugins/discovery.js";
import { createPluginRecord } from "../../src/plugins/loader-records.js";
import { resolvePluginCapabilityCatalogContext } from "../../src/plugins/loader-runtime-load.js";
import {
  loadPluginManifestRegistryCore,
  type PluginManifestRecord,
} from "../../src/plugins/manifest-registry.js";
import { createPluginCache, withPluginCache } from "../../src/plugins/plugin-cache.js";
import { createPluginMetadataSnapshotFixture } from "../../src/plugins/plugin-metadata.test-support.js";
import {
  normalizePluginDiscoveryResult,
  prepareProviderStaticCatalog,
  resolvePreparedProviderStaticConfigs,
  runProviderCatalog,
  runProviderStaticCatalog,
} from "../../src/plugins/provider-discovery.js";
import { attachModelProviderRuntimePluginHandle } from "../../src/plugins/provider-hook-runtime.js";
import {
  bindProviderManifestModelDefaults,
  captureProfileDefaultSources,
  hasProfileDefaultOrigin,
} from "../../src/plugins/provider-manifest-defaults.js";
import { createPluginRegistry } from "../../src/plugins/registry.js";
import { disposePluginRegistryInstances } from "../../src/plugins/runtime.js";
import type { OpenClawPluginApi, ProviderPlugin } from "../../src/plugins/types.js";
import { loadBundledPluginFacade } from "../../src/test-utils/bundled-plugin-public-surface.js";
import {
  expectedProfileThinking,
  expectedThinking,
} from "../helpers/expected-thinking-selection.js";
import { expectPublishedProfileDefaults } from "./model-profile-publication.test-support.js";

const extensions = path.resolve(import.meta.dirname, "../../extensions");
const pluginRoot = path.join(extensions, "moonshot");
const catalogFetch = vi.hoisted(() => vi.fn<LiveModelCatalogFetchGuard>());
vi.mock("../../src/plugin-sdk/ssrf-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/plugin-sdk/ssrf-runtime.js")>()),
  fetchWithSsrFGuard: catalogFetch,
}));

afterEach(() => {
  clearLiveCatalogCacheForTests();
  catalogFetch.mockReset();
});

async function registerMoonshot(record: PluginManifestRecord) {
  const { default: plugin } = await loadBundledPluginFacade<{
    default: { register(api: OpenClawPluginApi): void };
  }>({ pluginId: record.id, artifactBasename: "index.js" });
  const fixture = createPluginRegistry({
    logger: { info() {}, warn() {}, error() {} },
    runtime: createPluginRuntimeMock(),
    resolveCapabilityCatalogContext: resolvePluginCapabilityCatalogContext,
    activateGlobalSideEffects: false,
  });
  onTestFinished(async () => {
    await disposePluginRegistryInstances(fixture.registry);
  });
  const loaded = createPluginRecord({
    ...record,
    enabled: true,
    providerIds: record.providers,
    configSchema: Boolean(record.configSchema),
  });
  fixture.registry.plugins.push(loaded);
  plugin.register(fixture.createApi(loaded, { config: {} }));
  return expectDefined(
    fixture.registry.providers.find(({ provider }) => provider.id === "moonshot")?.provider,
    "registered Moonshot provider",
  );
}

async function expectMoonshotRequest(
  provider: ProviderPlugin,
  entry: ModelCatalogEntry,
  prepared: PreparedCandidateModelProfile,
  level: ThinkLevel,
) {
  assert(entry.api === "openai-completions" && entry.baseUrl);
  const wrapStreamFn = vi.fn(expectDefined(provider.wrapStreamFn, "registered Moonshot wrapper"));
  const model = attachModelProviderRuntimePluginHandle(
    makeProviderModelFixture<"openai-completions">({
      id: entry.id,
      provider: entry.provider,
      api: entry.api,
      baseUrl: entry.baseUrl,
      reasoning: entry.reasoning,
      thinkingLevelMap: entry.thinkingLevelMap,
      compat: entry.compat,
    }),
    { provider: entry.provider, modelId: entry.id, plugin: { ...provider, wrapStreamFn } },
  );
  const agent = { streamFn: createOpenAICompletionsTransportStreamFn() };
  const { providerThinkingLevel: thinkingLevel } = prepareEmbeddedThinking(level, model);
  const preparedExtraParams = resolvePreparedExtraParams({
    cfg: undefined,
    provider: model.provider,
    modelId: model.id,
    model,
    thinkingLevel,
    modelProfile: prepared.modelProfile,
    profilePolicy: prepared.policy,
  });
  applyExtraParamsToAgent(
    agent,
    undefined,
    model.provider,
    model.id,
    undefined,
    thinkingLevel,
    undefined,
    undefined,
    model,
    undefined,
    undefined,
    { preparedExtraParams },
  );
  expect(wrapStreamFn).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ provider: "moonshot", modelId: entry.id, thinkingLevel: level }),
  );

  const requests: Request[] = [];
  const host = createAiTransportHost({
    ...getAiTransportHost(),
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
      { apiKey: "synthetic-moonshot-key", temperature: 0.3 },
    );
    expect(await stream.result()).toMatchObject({ stopReason: "stop" });
  });
  expect(requests).toHaveLength(1);
  const request = expectDefined(requests[0], "serialized Moonshot request");
  expect(request.method).toBe("POST");
  expect(request.url).toBe(`${entry.baseUrl}/chat/completions`);
  const body: unknown = await request.json();
  expect(body).toMatchObject({ model: entry.id });
  if (level === "max") {
    expect(body).toHaveProperty("reasoning_effort", "max");
  } else {
    // K2.7 Code always reasons. Its single "on" level must stay out of the request.
    expect(body).not.toHaveProperty("reasoning_effort");
  }
  expect(body).not.toHaveProperty("thinking");
  expect(body).not.toHaveProperty("reasoningEffort");
  expect(body).not.toHaveProperty("temperature");
  expect(JSON.stringify(body)).not.toMatch(/openclaw\/moonshot-kimi-|defaultThinkingLevel/u);
}

const installedProfiles = {
  "kimi-k3": "openclaw/moonshot-kimi-k3",
  "kimi-k3.1-pro": "openclaw/moonshot-kimi-k3-1-pro",
  "kimi-k3.1-pro-highspeed": "openclaw/moonshot-kimi-k3-1-pro",
  "kimi-k2.7-code": "openclaw/moonshot-kimi-k2-7-code",
  "kimi-k2.7-code-highspeed": "openclaw/moonshot-kimi-k2-7-code",
};

function requiredLevel(modelId: string): "low" | "max" {
  return modelId.startsWith("kimi-k2.7-code") ? "low" : "max";
}

const moonshotProfiles = Object.entries(installedProfiles);
it.each(["kimi-k3", "kimi-k2.7-code"] as const)(
  "publishes every Moonshot row and verifies the mandatory default for %s",
  async (modelId) => {
    const level = requiredLevel(modelId);
    await expectPublishedProfileDefaults({
      pluginDir: "moonshot",
      provider: "moonshot",
      profileSource: "compiled",
      modelId,
      installedProfiles,
      alternate: level === "low" ? "high" : "low",
      effectiveAlternate: level,
      expectedDefaults: {
        "kimi-k3": "max",
        "kimi-k3.1-pro": "max",
        "kimi-k3.1-pro-highspeed": "max",
        "kimi-k2.7-code": "low",
        "kimi-k2.7-code-highspeed": "low",
      },
    });
  },
);

it.each([
  ["moonshot", "kimi-k3.1-pro", "claude-cli"],
  ["moonshot", "kimi-k3.1-pro-highspeed", "native-fixture"],
  ["moonshot", "kimi-k3.1-pro-preview", "openclaw"],
  ["kimi", "kimi-k3.1-pro", "openclaw"],
  ["moonshot", "kimi-k3-preview", "openclaw"],
  ["moonshot", "KIMI-K3", "openclaw"],
  ["moonshot", "kimi-k2.7-code", "claude-cli"],
  ["moonshot", "kimi-k2.7-code-highspeed", "native-fixture"],
  ["moonshot", "kimi-k2.7-code-preview", "openclaw"],
  ["kimi", "kimi-k2.7-code", "openclaw"],
  ["kimi", "kimi-k3", "openclaw"],
  ["moonshot", "kimi-k3", "claude-cli"],
] as const)("does not select a Moonshot profile for %s/%s on %s", (provider, modelId, runtime) => {
  const prepared = prepareCandidateModelProfile({
    provider,
    modelId,
    wireModelId: modelId,
    runtime,
  });
  expect(Object.values(installedProfiles)).not.toContain(prepared.modelProfile.resolved.profileId);
});

it.each(moonshotProfiles)("sends registered %s in both regions", async (modelId, profileId) => {
  const level = requiredLevel(modelId);
  const alternateLevel = level === "low" ? "high" : "low";
  await using cache = createPluginCache();
  await withPluginCache(cache, async () => {
    const discovery = discoverOpenClawPlugins({
      rootScope: "bundled",
      bundledRoot: extensions,
      installRecords: {},
    });
    const candidate = discovery.candidates.find(
      (entry) => path.resolve(entry.rootDir) === pluginRoot,
    );
    assert(candidate?.origin === "bundled");
    const registry = loadPluginManifestRegistryCore({
      candidates: [candidate],
      installRecords: {},
    });
    const record = expectDefined(
      registry.plugins.find((entry) => entry.id === "moonshot"),
      "bundled Moonshot manifest",
    );
    expect(record.providerDiscoverySource).toBe(path.join(pluginRoot, "provider-discovery.ts"));
    const defaults = expectDefined(record.manifestModelDefaults, "admitted Moonshot defaults");
    const admitted = expectDefined(
      defaults.moonshot?.models.find((row) => row.id === modelId),
      "admitted Moonshot model",
    );
    const [source] = captureProfileDefaultSources([admitted.compat]);
    expect(source).toEqual({
      profileId,
      pluginId: "moonshot",
      providerCatalogEntry: "./provider-discovery.ts",
      packagedProviderCatalogEntry: "./dist/provider-discovery.js",
      provider: "moonshot",
      model: modelId,
      scope: "catalog",
      defaultThinkingLevel: level,
    });
    const provider = await registerMoonshot(record);
    const result = await runProviderStaticCatalog({ provider });
    if (!result || !("provider" in result)) {
      throw new Error("Missing registered Moonshot catalog");
    }
    const rows = result.provider.models;
    expect(rows.filter((row) => hasProfileDefaultOrigin(row.compat))).toMatchObject(
      moonshotProfiles.map(([id]) => ({ id, compat: { defaultThinkingLevel: requiredLevel(id) } })),
    );
    const findSource = (models: Readonly<typeof rows>) =>
      captureProfileDefaultSources(models.map((row) => row.compat)).find(
        (entry) => entry.model === modelId,
      );
    expect(findSource(rows)).toBe(source);
    const preparedCatalog = await prepareProviderStaticCatalog({ providers: [provider] });
    const preparedProvider = expectDefined(
      resolvePreparedProviderStaticConfigs(preparedCatalog).moonshot,
      "prepared Moonshot catalog",
    );
    expect(preparedProvider).toStrictEqual(result.provider);
    expect(findSource(preparedProvider.models)).toBe(source);
    const { default: discoveryProvider } = await loadBundledPluginFacade<{
      default: ProviderPlugin;
    }>({ pluginId: record.id, artifactBasename: "provider-discovery.js" });
    const discoveryResult = await runProviderStaticCatalog({
      provider: bindProviderManifestModelDefaults(discoveryProvider, defaults),
    });
    assert(discoveryResult && "provider" in discoveryResult);
    expect(discoveryResult.provider).toStrictEqual(result.provider);
    expect(findSource(discoveryResult.provider.models)).toBe(source);
    expect(catalogFetch).not.toHaveBeenCalled();
    const model = expectDefined(
      rows.find((row) => row.id === modelId),
      "registered Moonshot model",
    );
    const preview = "kimi-k3-preview";
    const url = `${result.provider.baseUrl}/models`;
    clearLiveCatalogCacheForTests();
    const release = vi.fn(async () => {});
    catalogFetch.mockResolvedValueOnce({
      response: Response.json({ data: [{ id: model.id }, { id: preview }] }),
      finalUrl: url,
      release,
    });
    const listing = await runProviderCatalog({
      provider,
      config: {},
      env: {},
      resolveProviderApiKey: () => ({ apiKey: "synthetic-key" }),
      resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
    });
    expect(catalogFetch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url }));
    expect(release).toHaveBeenCalledOnce();
    const listed = normalizePluginDiscoveryResult({ provider, result: listing });
    const live = expectDefined(listed.moonshot, "live Moonshot catalog");
    // Discovery orders by ID. Only the two K3.1 variants sort after the K3 preview.
    const expectedIds = modelId.startsWith("kimi-k3.") ? [preview, modelId] : [modelId, preview];
    expect(live.models.map(({ id }) => id)).toEqual(expectedIds);
    const livePreview = expectDefined(
      live.models.find(({ id }) => id === preview),
      "live preview",
    );
    expect(livePreview.compat?.defaultThinkingLevel).toBe("max");
    expect(hasProfileDefaultOrigin(livePreview.compat)).toBe(false);
    const liveEntry = configuredModelCatalogEntry({
      provider: provider.id,
      id: model.id,
      model: expectDefined(
        live.models.find(({ id }) => id === modelId),
        "live Moonshot model",
      ),
      providerConfig: live,
    });
    const account = buildOpenAICompatibleLiveModels(
      [{ id: model.id, context_length: 8192 }, { id: preview }],
      result.provider,
      undefined,
      undefined,
      "account",
    );
    expect(account.map(({ id }) => id)).toEqual(expectedIds);
    const accountModel = expectDefined(
      account.find(({ id }) => id === modelId),
      "account Moonshot model",
    );
    const accountPreview = expectDefined(
      account.find(({ id }) => id === preview),
      "account preview",
    );
    expect(accountModel.contextWindow).toBe(8192);
    expect(captureProfileDefaultSources([accountModel.compat])[0]).toBe(source);
    expect(hasProfileDefaultOrigin(accountPreview.compat)).toBe(false);
    expect(accountPreview.compat?.defaultThinkingLevel).toBeUndefined();
    const accountEntry = configuredModelCatalogEntry({
      provider: provider.id,
      id: model.id,
      model: accountModel,
      providerConfig: result.provider,
    });
    const registered = configuredModelCatalogEntry({
      provider: provider.id,
      id: model.id,
      model,
      providerConfig: result.provider,
    });
    expect(registered).toMatchObject({
      provider: "moonshot",
      api: "openai-completions",
      baseUrl: "https://api.moonshot.ai/v1",
    });
    const baseUrl = "https://api.moonshot.cn/v1";
    const snapshot = createPluginMetadataSnapshotFixture(registry);
    const china = withPluginMetadataSnapshotScope(snapshot, () =>
      overlayCatalogMetadata(
        registered,
        { provider: provider.id, id: model.id, name: model.name, api: registered.api, baseUrl },
        { preserveBaseCompat: true },
      ),
    );
    expect(china).toMatchObject({ id: modelId, api: "openai-completions", baseUrl });
    for (const entry of [registered, china, accountEntry, liveEntry]) {
      expect(captureProfileDefaultSources([entry.compat])[0]).toBe(source);
      const route = { provider: entry.provider, modelId: model.id, wireModelId: entry.id };
      const params = {
        provider: entry.provider,
        model: model.id,
        catalog: [entry],
        agentRuntime: "openclaw",
      };
      const preparedModelProfile = prepareCandidateModelProfile({ ...route, runtime: "openclaw" });
      const { resolved } = preparedModelProfile.modelProfile;
      expect(resolved.profileId).toBe(profileId);
      expect(resolved.selection.source).toBe("model");
      expect(
        prepareCandidateModelProfile({
          ...route,
          runtime: "openclaw",
          config: { agents: { defaults: { modelProfile: profileId } } },
        }).modelProfile.resolved,
      ).toMatchObject({ profileId, selection: { source: "defaults-explicit" } });
      expect(resolved.ancestry.map((item) => item.profileId)).toEqual(["openclaw/base", profileId]);
      expect(resolved.common?.behavior?.chat?.defaults?.reasoning?.level).toBe(level);
      expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
        profileId: resolved.profileId,
        packIdentity: "openclaw/built-in",
        inherited: false,
      });
      const selected = resolveThinkingSelectionForModel({ ...params, preparedModelProfile });
      expect(selected).toStrictEqual(expectedProfileThinking(level, level, true));
      await expectMoonshotRequest(provider, entry, preparedModelProfile, selected.level);
      expect(resolveThinkingSelectionForModel(params)).toStrictEqual(
        expectedThinking(level, level, true),
      );
      expect(
        resolveThinkingSelectionForModel({ ...params, preparedModelProfile, level: "off" }),
      ).toStrictEqual({ requestedLevel: "off", level, supported: false });
      const changed = prepareThinkingProfileFixture({ ...route, level: alternateLevel });
      expect(changed.modelProfile.resolved.common?.behavior?.chat?.defaults?.reasoning?.level).toBe(
        alternateLevel,
      );
      const alternate = resolveThinkingSelectionForModel({
        ...params,
        preparedModelProfile: changed,
      });
      expect(alternate).toStrictEqual(expectedProfileThinking(alternateLevel, level, false));
      await expectMoonshotRequest(provider, entry, changed, alternate.level);
      expect(entry.compat?.defaultThinkingLevel).toBe(level);
      expect(captureProfileDefaultSources([entry.compat])[0]).toBe(source);
    }
  });
});
