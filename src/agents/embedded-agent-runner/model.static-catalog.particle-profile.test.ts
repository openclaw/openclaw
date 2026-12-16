import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createAiTransportHost, getAiTransportHost, runWithAiTransportHost } from "@openclaw/ai";
import {
  streamOpenAICompletions,
  streamSimpleOpenAICompletions,
} from "@openclaw/ai/internal/openai";
import { buildOpenAICompletionsParams } from "@openclaw/ai/transports";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  resolveSupportedThinkingLevel,
  resolveThinkingSelectionForModel,
} from "../../auto-reply/thinking.js";
import type { ModelProviderConfig } from "../../config/types.models.js";
import {
  buildOpenAICompatibleLiveModels,
  clearLiveCatalogCacheForTests,
  type LiveModelCatalogFetchGuard,
} from "../../plugin-sdk/provider-catalog-live-runtime.js";
import { getGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-state.js";
import { createPluginRecord } from "../../plugins/loader-records.js";
import { loadBundledPluginManifestRegistry } from "../../plugins/manifest-registry-build.js";
import { loadPluginManifest } from "../../plugins/manifest.js";
import { clearPluginMetadataLifecycleCaches } from "../../plugins/plugin-metadata-lifecycle.js";
import {
  normalizePluginDiscoveryResult,
  runProviderCatalog,
  runProviderStaticCatalog,
} from "../../plugins/provider-discovery.js";
import {
  captureProfileDefaultSources,
  hasProfileDefaultOrigin,
  prepareProviderManifestModelDefaults,
} from "../../plugins/provider-manifest-defaults.js";
import { createTestPluginRegistry } from "../../plugins/registry-runtime.test-helpers.js";
import { disposePluginRegistryInstances } from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { registerSingleProviderPlugin } from "../../test-utils/plugin-registration.js";
import {
  model as configuredModel,
  providerConfig,
} from "../model-catalog-fixtures.test-support.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../model-profile-thinking.test-support.js";
import { parseModelRef } from "../model-selection-normalize.js";
import { resolveModelRefWithConfiguredAliases } from "../model-selection-shared.js";
import {
  buildThinkingCatalog,
  resolveThinkingSelectionCore,
} from "../model-thinking-default-core.js";
import {
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../sessions/agent-session-loop-correctness.test-support.js";
import { completionChunk, completionContext } from "../simple-completion.test-support.js";
import { buildInlineProviderModels, completeInlineProviderModel } from "./model.inline-provider.js";
import { resolveBundledStaticCatalogModel } from "./model.static-catalog.js";
import { resolveInitialThinkLevel } from "./run/runtime-resolution.js";
import { mapThinkingLevel, mapThinkingLevelForProvider } from "./utils.js";

const catalogFetch = vi.hoisted(() => vi.fn<LiveModelCatalogFetchGuard>());
vi.mock("../../plugin-sdk/ssrf-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugin-sdk/ssrf-runtime.js")>()),
  fetchWithSsrFGuard: catalogFetch,
}));

const provider = "particle";
const modelId = "particle-ai/particle-1";
const profileId = "openclaw/particle-1";
const preview = `${modelId}-preview`;
const high = { requestedLevel: "high", level: "high", supported: true };
const off = { requestedLevel: "off", level: "off", supported: true };
const pluginDir = path.resolve(import.meta.dirname, "../../../extensions/particle");
const route = { provider, model: modelId, agentRuntime: "openclaw" };
const identity = { provider, modelId, wireModelId: modelId };
registerAgentSessionLoopTestLifecycle();
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    catalogFetch.mockReset();
    clearLiveCatalogCacheForTests();
    await closeStateDatabaseForTest();
    vi.unstubAllEnvs();
    clearPluginMetadataLifecycleCaches();
    cleanup();
  }),
);

function runtimeRows(config: ModelProviderConfig) {
  return buildInlineProviderModels({ [provider]: config }).map((row) =>
    completeInlineProviderModel(row, config),
  );
}

function installColdManifest() {
  clearPluginMetadataLifecycleCaches();
  const root = tempDirs.make("openclaw-particle-profile-");
  const bundledRoot = path.join(root, "bundled");
  const pluginRoot = path.join(bundledRoot, provider);
  fs.mkdirSync(pluginRoot, { recursive: true });
  for (const file of ["openclaw.plugin.json", "package.json"]) {
    fs.copyFileSync(path.join(pluginDir, file), path.join(pluginRoot, file));
  }
  fs.writeFileSync(
    path.join(pluginRoot, "index.ts"),
    'throw new Error("cold lookup loaded runtime");\n',
  );
  vi.stubEnv("HOME", root);
  vi.stubEnv("OPENCLAW_HOME", root);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", bundledRoot);
  vi.stubEnv("OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR", "1");
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "0");
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_SOURCE_OVERLAYS", "1");
  vi.stubEnv("VITEST", "true");
  expect(getGatewayPluginMetadataSnapshot()).toBeUndefined();
  return bundledRoot;
}

function particleManifest() {
  const loaded = loadPluginManifest(pluginDir);
  assert(loaded.ok);
  return loaded.manifest;
}

it("binds only the canonical Particle model after manifest alias normalization", () => {
  const options = { manifestPlugins: [particleManifest()], allowPluginNormalization: false };
  const ref = parseModelRef("particle-1", provider, options);
  assert(ref);
  expect(ref).toEqual({ provider, model: modelId });
  for (const raw of ["particle/particle-1", "particle/particle-ai/particle-1"]) {
    expect(parseModelRef(raw, "other", options)).toEqual(ref);
  }
  expect(parseModelRef("particle-1", "other", options)?.model).toBe("particle-1");
  const candidate = { provider: ref.provider, modelId: ref.model, runtime: "openclaw" };
  const previous = prepareCandidateModelProfile(candidate);
  const { resolved } = previous.modelProfile;
  expect(resolved.profileId).toBe(profileId);
  expect(resolved.selection.source).toBe("model");
  expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual(["openclaw/base", profileId]);
  expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level: "high" });
  expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
    profileId,
    packIdentity: "openclaw/built-in",
    inherited: false,
  });
  for (const change of [
    { modelId: "particle-1" },
    { modelId: preview },
    { modelId: modelId.toUpperCase() },
    { provider: "other" },
    { runtime: "native" },
  ]) {
    const prepared = prepareCandidateModelProfile({ ...candidate, ...change, previous });
    expect(prepared.modelProfile.resolved.profileId).toBe("openclaw/base");
  }
});

it("refuses conflicting or duplicate Particle declarations", () => {
  const catalog = particleManifest().modelCatalog?.providers?.particle;
  const row = catalog?.models[0];
  assert(catalog && row);
  for (const models of [[row, row], [{ ...row, compat: { defaultThinkingLevel: "low" } }]]) {
    const { defaults } = prepareProviderManifestModelDefaults({
      pluginId: provider,
      origin: "bundled",
      modelCatalog: { providers: { particle: { ...catalog, models } } },
    });
    expect(defaults).toBeUndefined();
  }
});

it("inherits the cold default only when a configured Particle row omits its own", () => {
  const bundledRoot = installColdManifest();
  const alias = "my-particle";
  expect(
    resolveModelRefWithConfiguredAliases({
      cfg: { agents: { defaults: { models: { [`${provider}/${modelId}`]: { alias } } } } },
      defaultProvider: provider,
      manifestPlugins: loadBundledPluginManifestRegistry({ bundledRoot }).plugins,
      raw: alias,
    }),
  ).toEqual({ ref: { provider, model: modelId }, alias });
  const preparedModelProfile = prepareThinkingProfileFixture({ ...identity, level: "low" });
  for (const level of [undefined, "high", "off"] as const) {
    const cfg = providerConfig(provider, {
      api: "openai-completions",
      baseUrl: "https://api.particle.ai/v1",
      models: [
        configuredModel(modelId, "Configured Particle", {
          reasoning: true,
          ...(level === undefined ? {} : { compat: { defaultThinkingLevel: level } }),
        }),
      ],
    });
    const [row] = buildThinkingCatalog({ ...route, cfg });
    expect(row?.compat?.defaultThinkingLevel).toBe(level ?? "high");
    expect(hasProfileDefaultOrigin(row?.compat)).toBe(level === undefined);
    expect(resolveThinkingSelectionCore({ ...route, cfg, preparedModelProfile })).toStrictEqual({
      requestedLevel: level ?? "low",
      level: level ?? "low",
      supported: true,
      ...(level === undefined ? { requestedProfileDefault: true } : {}),
    });
  }
  for (const thinking of [false, "disabled"] as const) {
    const models = { [`${provider}/${modelId}`]: { params: { thinking } } };
    const cfg = { agents: { defaults: { models } } };
    expect(resolveThinkingSelectionCore({ ...route, cfg, preparedModelProfile })).toStrictEqual(
      off,
    );
    expect(
      resolveThinkingSelectionCore({ ...route, cfg, preparedModelProfile, level: "max" }),
    ).toStrictEqual({ requestedLevel: "max", level: "max", supported: true });
  }
});

async function registerParticle(bundledRoot: string) {
  const registry = loadBundledPluginManifestRegistry({ bundledRoot });
  const record = expectDefined(
    registry.plugins.find((plugin) => plugin.id === provider),
    "Particle manifest",
  );
  expect(record.origin).toBe("bundled");
  expect(record.providerDiscoverySource).toBeUndefined();
  const defaults = record.manifestModelDefaults?.particle;
  assert(defaults);
  const sources = captureProfileDefaultSources(defaults.models.map((row) => row.compat));
  expect(sources).toStrictEqual([
    {
      profileId,
      pluginId: provider,
      provider,
      model: modelId,
      scope: "catalog",
      defaultThinkingLevel: "high",
    },
  ]);
  const { default: plugin } = await loadBundledPluginFacade<{
    default: Parameters<typeof registerSingleProviderPlugin>[0];
  }>({ pluginId: provider, artifactBasename: "index.js" });
  const fixture = createTestPluginRegistry();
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
  const owner = expectDefined(
    fixture.registry.providers.find((entry) => entry.provider.id === provider)?.provider,
    "Particle provider",
  );
  const result = await runProviderStaticCatalog({ provider: owner });
  assert(result && "provider" in result);
  return { source: sources[0], owner, plugin, registered: result.provider };
}

it("sends Particle defaults through cold, registered and live catalogs", async () => {
  const bundledRoot = installColdManifest();
  const cold = resolveBundledStaticCatalogModel({
    provider,
    modelId,
    includeRuntimeDiscovery: true,
  });
  assert(cold);
  expect(getGatewayPluginMetadataSnapshot()).toBeUndefined();
  const { owner, source, registered, plugin } = await registerParticle(bundledRoot);
  const url = `${registered.baseUrl}/models`;
  clearLiveCatalogCacheForTests();
  catalogFetch.mockResolvedValueOnce({
    response: Response.json({ data: [{ id: modelId }, { id: preview }] }),
    finalUrl: url,
    release: async () => {},
  });
  const live = await runProviderCatalog({
    provider: owner,
    config: {},
    env: {},
    resolveProviderApiKey: () => ({ apiKey: "synthetic-key" }),
    resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
  });
  expect(catalogFetch).toHaveBeenCalledWith(expect.objectContaining({ url }));
  assert(live && "provider" in live);
  const listing = normalizePluginDiscoveryResult({ provider: owner, result: live });
  const listed = runtimeRows(expectDefined(listing[provider], "listed Particle models"));
  expect(listed.map((row) => row.id)).toEqual([modelId, preview]);
  const prepared = prepareCandidateModelProfile({ ...identity, runtime: route.agentRuntime });
  const alternate = prepareThinkingProfileFixture({ ...identity, level: "low" });
  const standalone = await runProviderStaticCatalog({
    provider: await registerSingleProviderPlugin(plugin),
  });
  assert(standalone && "provider" in standalone);
  const unbound = runtimeRows(standalone.provider);
  expect(unbound[0]?.compat?.defaultThinkingLevel).toBe("high");
  expect(hasProfileDefaultOrigin(unbound[0]?.compat)).toBe(false);
  expect(
    resolveThinkingSelectionForModel({
      ...route,
      catalog: unbound,
      preparedModelProfile: alternate,
    }),
  ).toStrictEqual(high);
  expect(captureProfileDefaultSources([cold.compat])).toStrictEqual([source]);
  for (const catalog of [[cold], runtimeRows(registered), listed]) {
    const model = expectDefined(
      catalog.find((row) => row.id === modelId),
      "Particle-1",
    );
    // Cold discovery owns a separate snapshot. The registered and live rows share one source.
    if (model !== cold) {
      expect(captureProfileDefaultSources([model.compat])[0]).toBe(source);
    }
    expect(resolveThinkingSelectionForModel({ ...route, catalog })).toStrictEqual(high);
    expect(
      resolveThinkingSelectionForModel({
        ...route,
        catalogResolver: () => ({ ...model, id: preview }),
        preparedModelProfile: alternate,
      }),
    ).toStrictEqual(high);
    for (const [preparedModelProfile, override, level, effort] of [
      [prepared, undefined, "high", "high"],
      [alternate, undefined, "low", "low"],
      [prepared, "off", "off", "none"],
      [alternate, "max", "max", "max"],
    ] as const) {
      const selected = resolveThinkingSelectionForModel({
        ...route,
        catalog,
        preparedModelProfile,
        level: override,
      });
      expect(selected).toStrictEqual({
        requestedLevel: level,
        level,
        supported: true,
        ...(override === undefined ? { requestedProfileDefault: true } : {}),
      });
      const reasoning = mapThinkingLevel(mapThinkingLevelForProvider(selected.level, model));
      const payload = buildOpenAICompletionsParams(model, completionContext(), { reasoning });
      expect(payload).toMatchObject({ model: modelId, reasoning_effort: effort });
      const wire = JSON.stringify(payload);
      expect(wire).not.toMatch(/"(?:thinking|reasoning|reasoningEffort|defaultThinkingLevel)":/u);
      expect(wire).not.toContain(profileId);
    }
  }

  const inferred = listed.find((row) => row.id === preview);
  assert(inferred);
  expect(inferred.compat?.defaultThinkingLevel).toBe("high");
  expect(hasProfileDefaultOrigin(inferred.compat)).toBe(false);
  const previewProfile = prepareThinkingProfileFixture({
    provider,
    modelId: preview,
    wireModelId: preview,
    level: "low",
  });
  expect(
    resolveThinkingSelectionForModel({
      ...route,
      model: preview,
      catalog: [inferred],
      preparedModelProfile: previewProfile,
    }),
  ).toStrictEqual(high);
});

it("omits effort when the account disables reasoning and leaves the preview unbound", async () => {
  const { registered } = await registerParticle(installColdManifest());
  const models = buildOpenAICompatibleLiveModels(
    [{ id: modelId, capabilities: { thinking: { supported: false } } }, { id: preview }],
    registered,
    undefined,
    undefined,
    "account",
  );
  const [disabled, sibling] = runtimeRows({ ...registered, models });
  assert(disabled && sibling);
  expect(disabled.id).toBe(modelId);
  expect(disabled.reasoning).toBe(false);
  expect(hasProfileDefaultOrigin(disabled.compat)).toBe(true);
  expect(sibling.id).toBe(preview);
  expect(sibling.compat?.defaultThinkingLevel).toBeUndefined();
  expect(hasProfileDefaultOrigin(sibling.compat)).toBe(false);
  const selected = resolveThinkingSelectionForModel({
    ...route,
    catalog: [disabled],
    preparedModelProfile: prepareThinkingProfileFixture({ ...identity, level: "low" }),
  });
  expect(selected).toStrictEqual(off);
  const reasoning = mapThinkingLevel(mapThinkingLevelForProvider(selected.level, disabled));
  const payload = buildOpenAICompletionsParams(disabled, completionContext(), { reasoning });
  expect(payload).not.toHaveProperty("reasoning_effort");
});

it("records standalone medium and selected high even when both send high", async () => {
  const { registered } = await registerParticle(installColdManifest());
  const particle = expectDefined(runtimeRows(registered)[0], "registered Particle-1");
  expect(particle.api).toBe("openai-completions");
  const startup = { provider, modelId, model: particle, agentRuntime: route.agentRuntime };
  const candidate = {
    ...identity,
    selectedModel: particle,
    modelParams: particle.params,
    runtime: route.agentRuntime,
  };
  const prepared = prepareCandidateModelProfile(candidate);
  const alternate = prepareThinkingProfileFixture({ ...identity, level: "low" });
  const defaults = { modelProfile: profileId };
  const named = prepareCandidateModelProfile({ ...candidate, config: { agents: { defaults } } });
  const masked = prepareCandidateModelProfile({
    ...candidate,
    agentId: "main",
    config: { agents: { defaults, entries: { main: { modelProfile: "auto" } } } },
  });
  expect(resolveInitialThinkLevel(startup)).toBe("medium");
  for (const preparedModelProfile of [prepared, alternate, masked]) {
    expect(resolveInitialThinkLevel({ ...startup, preparedModelProfile })).toBe("medium");
  }
  const requests: Request[] = [];
  const host = createAiTransportHost({
    ...getAiTransportHost(),
    buildModelFetch: () => async (input, init) => {
      requests.push(new Request(input, init));
      return new Response(completionChunk("ok", modelId), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  async function expectRequest(effort: string) {
    expect(requests).toHaveLength(1);
    const request = expectDefined(requests.shift(), "Particle request");
    expect(request.method).toBe("POST");
    expect(request.url).toBe("https://api.particle.ai/v1/chat/completions");
    const body: unknown = await request.json();
    expect(body).toMatchObject({ model: modelId, reasoning_effort: effort, stream: true });
    expect(body).not.toHaveProperty("thinking");
    expect(body).not.toHaveProperty("reasoning");
  }

  // With no caller level the managed builder supplies high, while direct streams map off to none.
  expect(buildOpenAICompletionsParams(particle, completionContext(), undefined)).toMatchObject({
    model: modelId,
    reasoning_effort: "high",
  });
  for (const stream of [streamOpenAICompletions, streamSimpleOpenAICompletions]) {
    const reply = await runWithAiTransportHost(host, () =>
      stream({ ...particle, api: "openai-completions" }, completionContext(), {
        apiKey: "synthetic-key",
      }).result(),
    );
    expect(reply.stopReason).toBe("stop");
    await expectRequest("none");
  }
  streamMocks.streamSimple.mockImplementation((wireModel, context, options) => {
    assert(wireModel.api === "openai-completions");
    return runWithAiTransportHost(host, () =>
      streamSimpleOpenAICompletions({ ...wireModel, api: "openai-completions" }, context, options),
    );
  });
  const select = (preparedModelProfile: typeof prepared, level?: "off") =>
    resolveThinkingSelectionCore({
      ...route,
      cfg: {},
      catalog: [particle],
      preparedModelProfile,
      level,
    }).level;
  for (const [preparedModelProfile, requested, level, effort] of [
    [prepared, undefined, "medium", "high"],
    [named, undefined, "high", "high"],
    [prepared, select(prepared), "high", "high"],
    [alternate, select(alternate), "low", "low"],
    [prepared, select(prepared, "off"), "off", "none"],
  ] as const) {
    const initial = resolveInitialThinkLevel({ ...startup, requested, preparedModelProfile });
    expect(initial).toBe(level);
    const admitted = resolveSupportedThinkingLevel({
      ...route,
      catalogResolver: () => particle,
      preparedModelProfile,
      level: initial,
    });
    expect(admitted).toBe(level);
    const thinkingLevel = mapThinkingLevel(mapThinkingLevelForProvider(admitted, particle));
    const { session, sessionManager } = await createTestSession({ model: particle, thinkingLevel });
    await session.prompt("hello");
    expect(session.thinkingLevel).toBe(level);
    expect(
      sessionManager
        .getEntries()
        .filter((entry) => entry.type === "thinking_level_change")
        .map((entry) => entry.thinkingLevel),
    ).toEqual([level]);
    expect(session.agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      stopReason: "stop",
    });
    expect(streamMocks.streamSimple.mock.lastCall?.[2]?.reasoning).toBe(level);
    await expectRequest(effort);
  }
});
