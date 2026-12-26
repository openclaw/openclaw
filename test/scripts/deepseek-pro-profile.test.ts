import path from "node:path";
import { createAiTransportHost, runWithAiTransportHost } from "@openclaw/ai";
import { createOpenAICompletionsTransportStreamFn } from "@openclaw/ai/transports";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import {
  buildInlineProviderModels,
  completeInlineProviderModel,
} from "../../src/agents/embedded-agent-runner/model.inline-provider.js";
import { createBundledStaticCatalogModelResolver } from "../../src/agents/embedded-agent-runner/model.static-catalog.js";
import { resolveAttemptThinkLevel } from "../../src/agents/embedded-agent-runner/run/runtime-resolution.js";
import { prepareEmbeddedThinking } from "../../src/agents/embedded-agent-runner/utils.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import {
  prepareThinkingAttemptFixture,
  prepareThinkingProfileFixture,
} from "../../src/agents/model-profile-thinking.test-support.js";
import { resolveThinkingSelectionForModel } from "../../src/auto-reply/thinking.js";
import type { ModelProviderConfig } from "../../src/config/types.models.js";
import { registerSingleProviderPlugin } from "../../src/plugin-sdk/plugin-test-runtime.js";
import {
  clearLiveCatalogCacheForTests,
  type LiveModelCatalogFetchGuard,
} from "../../src/plugin-sdk/provider-catalog-live-runtime.js";
import { discoverOpenClawPlugins } from "../../src/plugins/discovery.js";
import { loadPluginManifestRegistryCore } from "../../src/plugins/manifest-registry.js";
import { createPluginCache, withPluginCache } from "../../src/plugins/plugin-cache.js";
import { createPluginMetadataSnapshotFixture } from "../../src/plugins/plugin-metadata.test-support.js";
import {
  normalizePluginDiscoveryResult,
  runProviderCatalog,
  runProviderStaticCatalog,
} from "../../src/plugins/provider-discovery.js";
import {
  bindProviderManifestModelDefaults,
  captureProfileDefaultSources,
  hasProfileDefaultOrigin,
} from "../../src/plugins/provider-manifest-defaults.js";
import type { ProviderRuntimeModel } from "../../src/plugins/provider-runtime-model.types.js";
import type { ProviderPlugin } from "../../src/plugins/types.js";
import { loadBundledPluginFacade } from "../../src/test-utils/bundled-plugin-public-surface.js";
import {
  expectedThinking,
  expectedProfileThinking,
} from "../helpers/expected-thinking-selection.js";
import { expectPublishedProfileDefaults } from "./model-profile-publication.test-support.js";

const catalogFetch = vi.hoisted(() => vi.fn<LiveModelCatalogFetchGuard>());
vi.mock("../../src/plugin-sdk/ssrf-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/plugin-sdk/ssrf-runtime.js")>()),
  fetchWithSsrFGuard: catalogFetch,
}));

afterEach(() => {
  clearLiveCatalogCacheForTests();
  catalogFetch.mockReset();
});

const repoRoot = path.resolve(import.meta.dirname, "../..");
const pluginRoot = path.join(repoRoot, "extensions/deepseek");
const catalogProfiles = [
  {
    modelId: "deepseek-v4-flash-vision-exp",
    profileId: "openclaw/deepseek-v4-flash-vision-exp",
    profileFile: "model-profiles/v4-flash-vision-exp.yml",
  },
  {
    modelId: "deepseek-v4-pro",
    profileId: "openclaw/deepseek-v4-pro",
    profileFile: "model-profiles/v4-pro.yml",
  },
  {
    modelId: "deepseek-flash",
    profileId: "openclaw/deepseek-flash",
    profileFile: "model-profiles/flash.yml",
  },
];
const expectedDefaults = {
  "deepseek-v4-flash": "high",
  "deepseek-v4-pro": "high",
  "deepseek-v4-flash-vision-exp": "high",
  "deepseek-flash": "high",
};
const ids = Object.keys(expectedDefaults);

it.each(catalogProfiles)(
  "publishes $modelId and its siblings without private profile origins",
  async ({ modelId, profileFile }) => {
    await expectPublishedProfileDefaults({
      pluginDir: "deepseek",
      provider: "deepseek",
      profileFile,
      modelId,
      installedProfiles: {
        "deepseek-v4-flash": "openclaw/deepseek-v4-flash",
        "deepseek-v4-pro": "openclaw/deepseek-v4-pro",
        "deepseek-v4-flash-vision-exp": "openclaw/deepseek-v4-flash-vision-exp",
        "deepseek-flash": "openclaw/deepseek-flash",
      },
      alternate: "low",
      expectedDefaults,
    });
  },
);

function runtimeRows(config: ModelProviderConfig) {
  return buildInlineProviderModels({ deepseek: config }).map((row) =>
    completeInlineProviderModel(row, config),
  );
}

async function verifySelection(
  provider: ProviderPlugin,
  model: ProviderRuntimeModel,
  { modelId, profileId }: (typeof catalogProfiles)[number],
) {
  const identity = { provider: provider.id, modelId, wireModelId: model.id };
  const selected = {
    ...identity,
    runtime: "openclaw",
    selectedModel: model,
    modelParams: model.params,
  };
  const prepared = prepareCandidateModelProfile(selected);
  const { resolved } = prepared.modelProfile;
  expect(resolved.profileId).toBe(profileId);
  expect(resolved.selection.source).toBe("model");
  expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual(["openclaw/base", profileId]);
  expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level: "high" });
  expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
    profileId,
    packIdentity: "openclaw/built-in",
    inherited: false,
  });
  const repeated = prepareCandidateModelProfile({ ...selected, config: {}, previous: prepared });
  expect(repeated).toBe(prepared);
  const alternate = prepareThinkingProfileFixture({ ...identity, level: "low" });
  expect(alternate.modelProfile.resolved.common?.behavior?.chat?.defaults?.reasoning?.level).toBe(
    "low",
  );
  const params = {
    provider: provider.id,
    model: model.id,
    agentRuntime: "openclaw",
    catalog: [model],
    preparedModelProfile: prepared,
  };
  for (const [preparedModelProfile, explicit, level] of [
    [prepared, undefined, "high"],
    [alternate, undefined, "low"],
    [prepared, "off", "off"],
    [prepared, "max", "max"],
  ] as const) {
    const selection = resolveThinkingSelectionForModel({
      ...params,
      preparedModelProfile,
      level: explicit,
    });
    expect(selection).toStrictEqual({
      requestedLevel: level,
      level,
      supported: true,
      ...(explicit === undefined ? { requestedProfileDefault: true } : {}),
    });
    const run = {
      provider: provider.id,
      modelId,
      model,
      agentRuntime: "openclaw",
      preparedModelProfile,
    };
    expect(
      resolveAttemptThinkLevel(prepareThinkingAttemptFixture({ ...run, requested: explicit })),
    ).toBe(explicit ?? "medium");
    const initial = resolveAttemptThinkLevel(
      prepareThinkingAttemptFixture({ ...run, admittedLevel: selection.level }),
    );
    expect(initial).toBe(level);
    const { providerThinkingLevel: thinkingLevel, agentCoreThinkingLevel } =
      prepareEmbeddedThinking(initial, model);
    const wrapped = expectDefined(
      provider.wrapStreamFn?.({
        provider: provider.id,
        modelId,
        model,
        thinkingLevel,
        streamFn: createOpenAICompletionsTransportStreamFn(),
      }),
      "DeepSeek stream wrapper",
    );
    const requests: Request[] = [];
    const host = createAiTransportHost({
      buildModelFetch: () => async (input, init) => {
        requests.push(new Request(input, init));
        const event = {
          id: "reply",
          choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }],
        };
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    await runWithAiTransportHost(host, async () => {
      const stream = await wrapped(
        model,
        { messages: [{ role: "user", content: "Hi", timestamp: 1 }] },
        { apiKey: "synthetic-key", reasoning: agentCoreThinkingLevel },
      );
      expect((await stream.result()).stopReason).toBe("stop");
    });
    expect(requests).toHaveLength(1);
    const request = expectDefined(requests[0], "DeepSeek request");
    expect(request.method).toBe("POST");
    expect(request.url).toBe("https://api.deepseek.com/chat/completions");
    const payload: unknown = await request.json();
    expect(payload).toMatchObject({
      model: modelId,
      thinking: { type: level === "off" ? "disabled" : "enabled" },
    });
    if (level === "off") {
      expect(payload).not.toHaveProperty("reasoning_effort");
    } else {
      expect(payload).toHaveProperty("reasoning_effort", level);
    }
  }
  const fallback = resolveThinkingSelectionForModel({ ...params, preparedModelProfile: undefined });
  expect(fallback).toStrictEqual(expectedThinking("high", "high", true));
  const disabled = resolveThinkingSelectionForModel({ ...params, configuredReasoning: false });
  expect(disabled).toStrictEqual(expectedThinking("off", "off", true));
  expect(
    resolveThinkingSelectionForModel({
      ...params,
      catalog: [{ ...model, thinkingLevelMap: { ...model.thinkingLevelMap, high: null } }],
    }),
  ).toStrictEqual(expectedProfileThinking("high", "medium", false));
  expect(model.compat?.defaultThinkingLevel).toBe("high");
  expect(hasProfileDefaultOrigin(model.compat)).toBe(true);
}

async function staticRows(provider: ProviderPlugin) {
  const result = await runProviderStaticCatalog({ provider });
  const configs = normalizePluginDiscoveryResult({ provider, result });
  const rows = runtimeRows(expectDefined(configs.deepseek, "DeepSeek static catalog"));
  expect(rows.map((row) => row.id)).toEqual(ids);
  return rows;
}

async function liveRows(provider: ProviderPlugin) {
  const discover = (apiKey?: string) =>
    runProviderCatalog({
      provider,
      config: {},
      env: {},
      resolveProviderApiKey: () => ({ apiKey }),
      resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
    });
  expect(await discover()).toBeNull();
  expect(catalogFetch).not.toHaveBeenCalled();
  const previews = [
    "deepseek-v4-flash-preview",
    "deepseek-v4-pro-preview",
    "deepseek-v4-flash-vision-exp-preview",
    "deepseek-flash-preview",
    "deepseek-flash:preview",
    "DEEPSEEK-FLASH",
  ];
  const listed = [...ids, ...previews];
  const release = vi.fn(async () => {});
  catalogFetch.mockResolvedValueOnce({
    response: Response.json({ data: listed.map((id) => ({ id })) }),
    finalUrl: "https://api.deepseek.com/models",
    release,
  });
  const result = await discover("synthetic-key");
  expect(catalogFetch).toHaveBeenCalledOnce();
  expect(catalogFetch.mock.calls[0]?.[0].url).toBe("https://api.deepseek.com/models");
  expect(release).toHaveBeenCalledOnce();
  expect(result?.outcomes).toMatchObject([
    { provider: "deepseek", status: "ready", modelIdCatalog: { modelIds: listed } },
  ]);
  const configs = normalizePluginDiscoveryResult({ provider, result });
  const rows = runtimeRows(expectDefined(configs.deepseek, "DeepSeek live catalog"));
  expect(rows.map((row) => row.id).toSorted()).toEqual(listed.toSorted());
  for (const row of rows.filter((entry) => previews.includes(entry.id))) {
    expect(hasProfileDefaultOrigin(row.compat)).toBe(false);
    expect(
      resolveThinkingSelectionForModel({
        provider: provider.id,
        model: row.id,
        agentRuntime: "openclaw",
        catalog: [row],
        preparedModelProfile: prepareThinkingProfileFixture({
          provider: provider.id,
          modelId: row.id,
          wireModelId: row.id,
          level: "low",
        }),
      }),
    ).toStrictEqual({ requestedLevel: "high", level: "high", supported: true });
  }
  return rows;
}

it("carries the admitted V4 Pro, Flash and legacy vision defaults through each catalog to the request", async () => {
  await using cache = createPluginCache();
  await withPluginCache(cache, async () => {
    const discovery = discoverOpenClawPlugins({
      rootScope: "bundled",
      bundledRoot: path.join(repoRoot, "extensions"),
      installRecords: {},
    });
    const candidate = expectDefined(
      discovery.candidates.find((entry) => path.resolve(entry.rootDir) === pluginRoot),
      "discovered DeepSeek candidate",
    );
    expect(candidate.origin).toBe("bundled");
    const registry = loadPluginManifestRegistryCore({
      installRecords: {},
      candidates: [candidate],
    });
    const record = expectDefined(
      registry.plugins.find((entry) => entry.id === "deepseek"),
      "admitted DeepSeek manifest",
    );
    const admittedDefaults = expectDefined(record.manifestModelDefaults, "admitted model defaults");
    const defaults = expectDefined(admittedDefaults.deepseek, "DeepSeek defaults");
    const profiles = catalogProfiles.map((profile) => {
      const admitted = expectDefined(
        defaults.models.find((entry) => entry.id === profile.modelId),
        profile.modelId,
      );
      const sources = captureProfileDefaultSources([admitted.compat]);
      expect(sources).toStrictEqual([
        {
          profileId: profile.profileId,
          pluginId: "deepseek",
          providerCatalogEntry: "./provider-discovery.ts",
          packagedProviderCatalogEntry: "./dist/provider-discovery.js",
          provider: "deepseek",
          model: profile.modelId,
          scope: "catalog",
          defaultThinkingLevel: "high",
        },
      ]);
      return { profile, source: sources[0] };
    });
    const resolveCold = createBundledStaticCatalogModelResolver({
      includeRuntimeDiscovery: true,
      metadataSnapshot: createPluginMetadataSnapshotFixture(registry),
    });
    const cold = ids.map((id) =>
      expectDefined(resolveCold({ provider: "deepseek", modelId: id }), id),
    );
    expect(cold.map((row) => row.id)).toEqual(ids);
    const { default: discoveryProvider } = await loadBundledPluginFacade<{
      default: ProviderPlugin;
    }>({ pluginId: "deepseek", artifactBasename: "provider-discovery.js" });
    const { default: deepseekPlugin } = await loadBundledPluginFacade<{
      default: Parameters<typeof registerSingleProviderPlugin>[0];
    }>({ pluginId: "deepseek", artifactBasename: "index.js" });
    const provider = bindProviderManifestModelDefaults(
      await registerSingleProviderPlugin(deepseekPlugin),
      admittedDefaults,
    );
    const standalone = await staticRows(
      bindProviderManifestModelDefaults(discoveryProvider, admittedDefaults),
    );
    const registered = await staticRows(provider);
    clearLiveCatalogCacheForTests();
    const live = await liveRows(provider);
    for (const models of [cold, standalone, registered, live]) {
      for (const row of models) {
        expect(row.compat?.defaultThinkingLevel, row.id).toBe("high");
        const source = captureProfileDefaultSources([row.compat])[0];
        const admitted = defaults.models.find((entry) => entry.id === row.id);
        expect(source, row.id).toBe(captureProfileDefaultSources([admitted?.compat])[0]);
        if (source) {
          expect(source.model).toBe(row.id);
        }
        for (const { profile, source: expectedSource } of profiles) {
          if (row.id === profile.modelId) {
            expect(source).toBe(expectedSource);
            await verifySelection(provider, row, profile);
          } else if (source) {
            expect(source.profileId).not.toBe(profile.profileId);
          }
        }
      }
    }
  });
});
