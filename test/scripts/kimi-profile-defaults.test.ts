import path from "node:path";
import { streamSimpleAnthropic } from "@openclaw/ai/internal/anthropic";
import { assert, expect, it, onTestFinished } from "vitest";
import { authStore } from "../../src/agents/model-catalog-fixtures.test-support.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import { parseModelRef } from "../../src/agents/model-selection.js";
import {
  prepareImplicitProviderStaticCatalog,
  resolveImplicitProviders,
} from "../../src/agents/models-config.providers.implicit.js";
import { makeProviderModelFixture } from "../../src/agents/test-helpers/provider-model-fixture.js";
import { resolveThinkingSelectionForModel } from "../../src/auto-reply/thinking.js";
import { discoverConfiguredPluginLoadPaths } from "../../src/plugins/discovery.js";
import { createPluginRecord } from "../../src/plugins/loader-records.js";
import { loadPluginManifestRegistryCore } from "../../src/plugins/manifest-registry.js";
import { createPluginCache, withPluginCache } from "../../src/plugins/plugin-cache.js";
import { createPluginMetadataSnapshotFixture } from "../../src/plugins/plugin-metadata.test-support.js";
import {
  normalizePluginDiscoveryResult,
  runProviderCatalog,
} from "../../src/plugins/provider-discovery.js";
import {
  captureProfileDefaultSources,
  hasProfileDefaultOrigin,
} from "../../src/plugins/provider-manifest-defaults.js";
import { findProviderRuntimeRegistrationInRegistry } from "../../src/plugins/provider-registry-selection.js";
import { loadPluginPublicArtifactModuleSync } from "../../src/plugins/public-surface-loader.js";
import { createRuntimeTestRegistry } from "../../src/plugins/registry-runtime.test-helpers.js";
import { disposePluginRegistryInstances } from "../../src/plugins/runtime.js";
import { withPluginRuntimeGenerationRegistryScope } from "../../src/plugins/runtime/generation-state.js";
import { createPluginRuntime } from "../../src/plugins/runtime/index.js";
import type { OpenClawPluginApi } from "../../src/plugins/types.js";
import { expectPublishedProfileDefaults } from "./model-profile-publication.test-support.js";

const extensions = path.resolve(import.meta.dirname, "../../extensions");
const pluginRoot = path.join(extensions, "kimi-coding");
const expectedDefaults = {
  k3: "high",
  "k3-256k": "high",
  "k3.1-pro": "high",
  "k3.1-pro-highspeed": "high",
  "k3.2-flash": "high",
  "kimi-for-coding": "high",
  "kimi-for-coding-highspeed": undefined,
} as const;

const installedProfiles = {
  k3: "openclaw/kimi-k3",
  "k3-256k": "openclaw/kimi-k3-256k",
  "k3.1-pro": "openclaw/kimi-k3-1-pro",
  "k3.1-pro-highspeed": "openclaw/kimi-k3-1-pro",
  "k3.2-flash": "openclaw/kimi-k3-2-flash",
  "kimi-for-coding": "openclaw/kimi-k2-8-preview",
};
const enabledOnlyProfileFiles: Record<string, string> = {
  "openclaw/kimi-k3-1-pro": "model-profiles/k3-1-pro.yml",
  "openclaw/kimi-k3-2-flash": "model-profiles/k3-2-flash.yml",
  "openclaw/kimi-k2-8-preview": "model-profiles/k2-8-preview.yml",
};
const leaves = Object.entries(installedProfiles);
const ids = Object.keys(installedProfiles).toSorted();

it.each(leaves)(
  "publishes and installs %s without changing siblings",
  async (modelId, profileId) => {
    const enabledOnlyFile = enabledOnlyProfileFiles[profileId];
    await expectPublishedProfileDefaults({
      pluginDir: "kimi-coding",
      provider: "kimi",
      profileFile: enabledOnlyFile ?? `model-profiles/${modelId}.yml`,
      modelId,
      providerCatalogEntry: null,
      installedProfiles,
      alternate: enabledOnlyFile ? "low" : "off",
      expectedDefaults,
    });
  },
);

it.each(leaves)("keeps %s across aliases and both Anthropic hooks", async (modelId, profileId) => {
  await using cache = createPluginCache();
  await withPluginCache(cache, async () => {
    const env = {
      OPENCLAW_BUNDLED_PLUGINS_DIR: extensions,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0",
      OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
    };
    const discovery = discoverConfiguredPluginLoadPaths({ loadPaths: [pluginRoot], env });
    const candidate = discovery.candidates.find(
      (entry) => path.resolve(entry.rootDir) === pluginRoot,
    );
    assert(candidate?.origin === "bundled");
    const registry = loadPluginManifestRegistryCore({
      installRecords: {},
      candidates: [candidate],
      env,
    });
    const scope = {
      env,
      config: { models: { catalogRefresh: { enabled: false } } },
      pluginMetadataSnapshot: createPluginMetadataSnapshotFixture(registry),
      providerDiscoveryProviderIds: ["kimi"],
    };
    const preparedStaticProviderCatalog = await prepareImplicitProviderStaticCatalog(scope);
    const offline = await resolveImplicitProviders({
      ...scope,
      agentDir: "/agent",
      authStore: authStore(),
      providerDiscoveryEntriesOnly: true,
      preparedStaticProviderCatalog,
    });
    assert(offline?.kimi);
    expect(Object.keys(offline)).toEqual(["kimi"]);
    expect(offline.kimi).not.toHaveProperty("apiKey");
    expect(preparedStaticProviderCatalog.providers).toHaveLength(1);
    const staticRow = offline.kimi.models.find((entry) => entry.id === modelId);
    assert(staticRow);
    const manifest = registry.plugins.find((entry) => entry.id === "kimi");
    assert(manifest);
    expect(manifest.providerDiscoverySource).toBeUndefined();
    const defaults = manifest.manifestModelDefaults;
    assert(defaults?.kimi);
    const originalDefaults = JSON.stringify(defaults);
    expect(Object.keys(defaults)).toEqual(["kimi"]);
    expect(defaults.kimi.models.map(({ id }) => id).toSorted()).toEqual(ids);
    const source = captureProfileDefaultSources(defaults.kimi.models.map((row) => row.compat)).find(
      (entry) => entry.model === modelId,
    );
    expect(source).toStrictEqual({
      profileId,
      scope: "catalog",
      pluginId: "kimi",
      provider: "kimi",
      model: modelId,
      defaultThinkingLevel: "high",
    });
    const plugin = loadPluginPublicArtifactModuleSync<{
      default: { register(api: OpenClawPluginApi): void };
    }>({ pluginRoot: candidate.rootDir, origin: candidate.origin, artifactBasename: "index.js" });
    const runtime = createRuntimeTestRegistry(createPluginRuntime());
    onTestFinished(async () => void (await disposePluginRegistryInstances(runtime.registry)));
    const record = createPluginRecord({
      id: "kimi",
      source: candidate.source,
      rootDir: candidate.rootDir,
      origin: candidate.origin,
      enabled: true,
      configSchema: true,
      manifestModelDefaults: defaults,
    });
    plugin.default.register(runtime.createApi(record, { config: {} }));
    const provider = runtime.registry.providers.find(
      (entry) => entry.provider.id === "kimi",
    )?.provider;
    assert(provider);
    expect(provider.aliases).toEqual(["kimi-code", "kimi-coding"]);
    expect(provider.envVars).toEqual(["KIMI_API_KEY", "KIMICODE_API_KEY"]);
    const apiKey = "synthetic-kimi-key";
    const auth = {
      config: {},
      env: {},
      resolveProviderApiKey: (id?: string) => {
        expect(id).toBe("kimi");
        return { apiKey };
      },
      resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }) as const,
    };
    await expect(
      runProviderCatalog({
        provider,
        ...auth,
        resolveProviderApiKey: () => ({ apiKey: undefined }),
      }),
    ).resolves.toBeNull();
    const authenticated = await runProviderCatalog({ provider, ...auth });
    assert(authenticated && "provider" in authenticated);
    expect(authenticated.provider).toMatchObject({
      apiKey,
      baseUrl: "https://api.kimi.com/coding/",
      headers: { "User-Agent": "claude-code/0.1.0" },
    });
    const catalogs = normalizePluginDiscoveryResult({ provider, result: authenticated });
    expect(Object.keys(catalogs).toSorted()).toEqual(["kimi", "kimi-code", "kimi-coding"]);
    await withPluginRuntimeGenerationRegistryScope(runtime.registry, async () => {
      const entries = [...Object.entries(offline), ...Object.entries(catalogs)];
      for (const [providerId, catalog] of entries) {
        expect(catalog.models).toHaveLength(Object.keys(expectedDefaults).length);
        expect(
          Object.fromEntries(
            catalog.models.map(({ id, compat }) => [id, compat?.defaultThinkingLevel]),
          ),
        ).toStrictEqual(expectedDefaults);
        for (const id of ["kimi-for-coding-highspeed"]) {
          const coding = catalog.models.find((r) => r.id === id);
          assert(coding);
          expect(hasProfileDefaultOrigin(coding.compat)).toBe(false);
          const preparedModelProfile = prepareCandidateModelProfile({
            provider: providerId,
            modelId: id,
            wireModelId: id,
            runtime: "openclaw",
          });
          expect(preparedModelProfile.modelProfile.resolved.profileId).toBe("openclaw/kimi-coding");
          const selected = resolveThinkingSelectionForModel({
            provider: providerId,
            model: id,
            agentRuntime: "openclaw",
            catalog: [{ ...coding, api: catalog.api, provider: providerId }],
            preparedModelProfile,
          });
          expect(selected).toStrictEqual({
            requestedLevel: "low",
            level: "low",
            supported: true,
            requestedProfileDefault: true,
          });
        }
        const raw = modelId === "k3" ? "k3[1m]" : modelId;
        const ref = parseModelRef(`${providerId}/${raw}`, "kimi", {
          manifestPlugins: registry.plugins,
        });
        expect(ref).toEqual({ provider: providerId, model: modelId });
        assert(ref);
        const selectedProvider = findProviderRuntimeRegistrationInRegistry({
          registry: runtime.registry,
          provider: ref.provider,
          ownerRefs: [],
        })?.provider;
        expect(selectedProvider).toBe(provider);
        assert(selectedProvider);
        const row = catalog.models.find((entry) => entry.id === ref.model);
        assert(row);
        expect(row.compat).toStrictEqual(staticRow.compat);
        expect(captureProfileDefaultSources([row.compat])[0]).toBe(source);
        expect(
          catalog.models
            .filter((entry) => hasProfileDefaultOrigin(entry.compat))
            .map(({ id }) => id)
            .toSorted(),
        ).toEqual(ids);
        const route = { provider: ref.provider, modelId: ref.model, wireModelId: row.id };
        const authored = prepareCandidateModelProfile({ ...route, runtime: "openclaw" });
        expect(authored.modelProfile.resolved.profileId).toBe(profileId);
        expect(
          prepareCandidateModelProfile({
            ...route,
            runtime: "openclaw",
            config: { agents: { defaults: { modelProfile: profileId } } },
          }).modelProfile.resolved.profileId,
        ).toBe(profileId);
        const alternate = enabledOnlyProfileFiles[profileId] ? "low" : "off";
        for (const [preparedModelProfile, expected] of [
          [authored, "high"],
          [prepareThinkingProfileFixture({ ...route, level: alternate }), alternate],
        ] as const) {
          const selection = resolveThinkingSelectionForModel({
            provider: ref.provider,
            model: row.id,
            catalog: [{ ...row, provider: ref.provider }],
            agentRuntime: "openclaw",
            preparedModelProfile,
          });
          expect(selection).toMatchObject({
            requestedLevel: expected,
            requestedProfileDefault: true,
            supported: true,
          });
          assert(selection.level === expected);
          const model = makeProviderModelFixture({
            provider: ref.provider,
            id: row.id,
            api: "anthropic-messages",
            baseUrl: catalog.baseUrl,
            reasoning: row.reasoning,
            thinkingLevelMap: row.thinkingLevelMap,
            compat: row.compat,
          });
          for (const hook of ["wrapStreamFn", "wrapSimpleCompletionStreamFn"] as const) {
            const simple = hook === "wrapSimpleCompletionStreamFn";
            const wrapped = selectedProvider[hook]?.({
              provider: ref.provider,
              modelId: row.id,
              model,
              ...(simple ? { sourceApi: model.api } : { thinkingLevel: selection.level }),
              streamFn: (runtimeModel, context, options) =>
                streamSimpleAnthropic(
                  { ...runtimeModel, api: "anthropic-messages" },
                  context,
                  options,
                ),
            });
            assert(wrapped);
            let payload: unknown;
            const stream = await wrapped(
              model,
              { messages: [{ role: "user", content: "Reply with one word.", timestamp: 0 }] },
              {
                apiKey,
                ...(simple ? { reasoning: selection.level } : {}),
                onPayload: (value) => {
                  payload = value;
                  throw new Error("stop before network");
                },
              },
            );
            expect(await stream.result()).toMatchObject({ errorMessage: "stop before network" });
            expect(payload).toMatchObject({ model: modelId });
            expect(payload).not.toHaveProperty("thinking.budget_tokens");
            if (expected === "off") {
              expect(payload).toMatchObject({ thinking: { type: "disabled" } });
              expect(payload).not.toHaveProperty("output_config.effort");
            } else {
              expect(payload).toMatchObject({
                thinking: { type: "adaptive", display: "summarized" },
                output_config: { effort: expected },
              });
            }
          }
          expect(row.compat?.defaultThinkingLevel).toBe("high");
        }
      }
    });
    expect(JSON.stringify(defaults)).toBe(originalDefaults);
  });
});
