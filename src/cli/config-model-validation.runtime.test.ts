import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import { isAgentHarnessProvider } from "../agents/model-selection-cli.js";
import {
  prepareModelRuntimeSnapshot,
  PreparedModelRuntimeOwnerNotPublishedError,
} from "../agents/prepared-model-runtime.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../agents/prepared-model-runtime.test-support.js";
import { requireKnownModelProvider } from "../commands/models/shared.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { buildCatalogModel } from "../plugin-sdk/provider-catalog.test-support.js";
import {
  cleanupPluginLoaderFixturesForTest,
  clearPluginLoaderCache,
  loadOpenClawPlugins,
  writePlugin,
} from "../plugins/loader.test-fixtures.js";
import { waitForPluginCacheRetirement } from "../plugins/plugin-cache.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { writeFixtureJsonSync } from "./cli-fixtures.test-support.js";
import { checkTouchedTextModelRefs } from "./config-model-validation.js";

const primary = "pin-alpha/exact-supported";
const fallback = "pin-beta/exact-supported";
const providerIds = ["pin-alpha", "pin-beta", "pin-unrelated"];

function writeProvider(
  state: OpenClawTestState,
  id: string,
  modelContexts: Record<string, number>,
  options: {
    aliases?: Record<string, string>;
    runtimeAliases?: Record<string, string>;
    checkCandidate?: boolean;
    liveCatalog?: boolean;
  } = {},
) {
  const plugin = writePlugin({
    id,
    dir: state.path("plugins", id),
    body: `
const fs = require("node:fs");
const id = ${JSON.stringify(id)};
const modelContexts = ${JSON.stringify(modelContexts)};
const runtimeAliases = ${JSON.stringify(options.runtimeAliases)};
fs.writeFileSync(${JSON.stringify(state.path(`${id}.imported`))}, "loaded");
module.exports = {
  id,
  register(api) {
    ${options.checkCandidate ? `if (api.runtime.config.current().plugins.entries[id].enabled !== true) throw new Error("Model validation did not publish the candidate config");` : ""}
    api.registerProvider({
      id, label: id, auth: [],
      ...(runtimeAliases ? { normalizeModelId({ modelId }) { return runtimeAliases[modelId]; } } : {}),
      catalog: ${options.liveCatalog === true} ? {
        order: "simple",
        async run() {
          fs.writeFileSync(${JSON.stringify(state.path(`${id}.discovered`))}, "loaded");
          return { provider: {
            baseUrl: "https://provider.invalid/v1", api: "openai-completions",
            models: [{ id: "proxy-model", name: "Proxy model", input: ["text"], contextWindow: 64000, maxTokens: 4096 }],
          } };
        },
      } : undefined,
      normalizeResolvedModel({ model }) {
        fs.writeFileSync(${JSON.stringify(state.path(`${id}.resolved`))}, JSON.stringify({
          provider: model.provider, id: model.id, contextWindow: model.contextWindow,
        }));
        return model;
      },
      resolveDynamicModel({ modelId }) {
        if (modelId === "resolution-error") throw new Error("fixture dynamic resolution failed");
        const contextWindow = modelContexts[modelId];
        if (contextWindow === undefined) return undefined;
        return {
          id: modelId, name: modelId, provider: id, api: "openai-completions",
          baseUrl: "https://provider.invalid/v1", reasoning: false, input: ["text"],
          contextWindow, maxTokens: 4096,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
      },
    });
  },
};`,
  });
  writeFixtureJsonSync(path.join(plugin.dir, "openclaw.plugin.json"), {
    id,
    configSchema: { type: "object", additionalProperties: false, properties: {} },
    providers: [id],
    modelCatalog: {
      providers: { [id]: { models: [{ id: "catalog-model" }] } },
      ...(options.liveCatalog ? { discovery: { [id]: "runtime" } } : {}),
    },
    ...(options.aliases
      ? { modelIdNormalization: { providers: { [id]: { aliases: options.aliases } } } }
      : {}),
  });
  return plugin;
}

async function clearRuntimeState() {
  await resetPreparedModelRuntimeSnapshotsForTest();
  clearPluginLoaderCache();
  const { failures } = await waitForPluginCacheRetirement(true);
  if (failures.length > 0) {
    throw new AggregateError(failures, "Plugin cache retirement failed during test cleanup");
  }
}

async function withProviderFixtures(
  run: (fixture: {
    config: OpenClawConfig;
    state: OpenClawTestState;
    imported: (provider: string) => boolean;
    resolved: (provider: string) => unknown;
  }) => Promise<void>,
  options: {
    aliases?: Record<string, string>;
    runtimeAliases?: Record<string, string>;
    provider?: string;
    liveCatalog?: boolean;
  } = {},
) {
  await withOpenClawTestState(
    {
      label: "config-model-runtime",
      env: {
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        OPENCLAW_BUNDLED_PLUGINS_DIR: undefined,
      },
    },
    async (state) => {
      const imported = (provider: string) => fs.existsSync(state.path(`${provider}.imported`));
      const resolved = (provider: string): unknown => {
        const file = state.path(`${provider}.resolved`);
        return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined;
      };
      const normalizationProvider = options.provider ?? "pin-alpha";
      const fixtureProviderIds = [normalizationProvider, "pin-beta", "pin-unrelated"];
      const plugins = fixtureProviderIds.map((id) => {
        const modelContexts: Record<string, number> =
          id === normalizationProvider && (options.aliases || options.runtimeAliases)
            ? {
                "exact-supported": 65536,
                middle: 32000,
                final: 4096,
                ...(options.runtimeAliases
                  ? {
                      entry: 12000,
                      "runtime-selected": 48000,
                      "middle-runtime": 64000,
                      "final-runtime": 96000,
                    }
                  : {}),
              }
            : { "exact-supported": 32000 };
        return writeProvider(
          state,
          id,
          modelContexts,
          id === normalizationProvider ? options : { liveCatalog: options.liveCatalog },
        );
      });
      const config: OpenClawConfig = {
        agents: {
          defaults: { workspace: state.workspaceDir, model: { primary } },
          entries: { main: {} },
        },
        plugins: {
          allow: fixtureProviderIds,
          load: { paths: plugins.map((plugin) => plugin.file) },
          entries: Object.fromEntries(fixtureProviderIds.map((id) => [id, { enabled: true }])),
        },
      };
      try {
        await run({ config, state, imported, resolved });
      } finally {
        await clearRuntimeState();
      }
    },
  );
}

describe("config model validation with provider runtime", () => {
  beforeEach(async () => {
    await clearRuntimeState();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("Unexpected network request during config model validation");
    });
  });

  afterEach(async () => {
    try {
      expect(globalThis.fetch).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      await clearRuntimeState();
    }
  });

  afterAll(cleanupPluginLoaderFixturesForTest);

  it("accepts a live-only model on a cold profile without discovering unrelated providers", async () => {
    await withProviderFixtures(
      async ({ config, state }) => {
        config.agents!.defaults!.model = { primary: "pin-alpha/proxy-model" };
        const result = await checkTouchedTextModelRefs({
          config,
          touchedPaths: [["agents", "defaults", "model", "primary"]],
        });
        expect(result).toEqual({ refsChecked: 1, refsTotal: 1, errors: [] });
        expect(providerIds.filter((id) => fs.existsSync(state.path(`${id}.discovered`)))).toEqual([
          "pin-alpha",
        ]);
      },
      { liveCatalog: true },
    );
  });

  it("materializes a cold fallback alias exactly once", async () => {
    await withProviderFixtures(
      async ({ config, imported, resolved }) => {
        config.agents!.defaults!.model = { primary, fallbacks: ["pin-alpha/middle"] };
        const original = structuredClone(config);
        expect(providerIds.some(imported)).toBe(false);

        const result = await checkTouchedTextModelRefs({
          config,
          touchedPaths: [["agents", "defaults", "model", "fallbacks"]],
        });

        expect(result).toEqual({ refsChecked: 1, refsTotal: 1, errors: [] });
        expect(resolved("pin-alpha")).toEqual({
          provider: "pin-alpha",
          id: "final",
          contextWindow: 4096,
        });
        expect(config).toEqual(original);
        expect(imported("pin-unrelated")).toBe(false);
      },
      { aliases: { entry: "middle", middle: "final" } },
    );
  });

  it.each([
    { ambient: "matching", expected: "middle-runtime", contextWindow: 64000 },
    { ambient: "foreign", expected: "middle", contextWindow: 32000 },
  ])(
    "applies manifest normalization before runtime hooks for fallback ($ambient)",
    async ({ ambient, expected, contextWindow }) => {
      await withProviderFixtures(
        async ({ config, state, imported, resolved }) => {
          config.agents!.defaults!.model = { primary, fallbacks: ["pin-alpha/entry"] };
          const original = structuredClone(config);
          const ambientConfig = structuredClone(config);
          if (ambient === "foreign") {
            ambientConfig.plugins!.entries!["pin-alpha"] = { enabled: false };
          }
          loadOpenClawPlugins({
            config: ambientConfig,
            workspaceDir: state.workspaceDir,
            onlyPluginIds: [ambient === "matching" ? "pin-alpha" : "pin-beta"],
            activate: true,
          });

          const result = await checkTouchedTextModelRefs({
            config,
            touchedPaths: [["agents", "defaults", "model", "fallbacks"]],
          });

          expect(result).toEqual({ refsChecked: 1, refsTotal: 1, errors: [] });
          expect(resolved("pin-alpha")).toEqual({
            provider: "pin-alpha",
            id: expected,
            contextWindow,
          });
          expect(config).toEqual(original);
          expect(imported("pin-unrelated")).toBe(false);
        },
        {
          aliases: { entry: "middle", middle: "final" },
          runtimeAliases: {
            entry: "runtime-selected",
            middle: "middle-runtime",
            final: "final-runtime",
          },
        },
      );
    },
  );

  it("normalizes an unqualified primary through the default provider before validation", async () => {
    await withProviderFixtures(
      async ({ config, resolved, imported }) => {
        config.agents!.defaults!.model = { primary: "entry" };
        const original = structuredClone(config);
        const result = await checkTouchedTextModelRefs({
          config,
          touchedPaths: [["agents", "defaults", "model", "primary"]],
        });
        expect(result).toEqual({ refsChecked: 1, refsTotal: 1, errors: [] });
        expect(resolved(DEFAULT_PROVIDER)).toEqual({
          provider: DEFAULT_PROVIDER,
          id: "middle",
          contextWindow: 32000,
        });
        expect(config).toEqual(original);
        expect(imported("pin-unrelated")).toBe(false);
      },
      { provider: DEFAULT_PROVIDER, aliases: { entry: "middle", middle: "final" } },
    );
  });

  it.each([
    { modelId: "unsupported", refsChecked: 1, error: "Unknown model: pin-alpha/unsupported" },
    {
      modelId: "resolution-error",
      refsChecked: 0,
      error: "Unable to validate model reference: fixture dynamic resolution failed",
    },
  ])(
    "rejects $modelId and releases its isolated runtime owner",
    async ({ modelId, refsChecked, error }) => {
      await withProviderFixtures(async ({ config, state, imported }) => {
        config.agents!.defaults!.model = { primary: `pin-alpha/${modelId}` };

        const result = await checkTouchedTextModelRefs({
          config,
          touchedPaths: [["agents", "defaults", "model", "primary"]],
        });

        expect(result).toEqual({
          refsChecked,
          refsTotal: 1,
          errors: [expect.stringContaining(error)],
        });
        expect(imported("pin-unrelated")).toBe(false);
        await expect(
          prepareModelRuntimeSnapshot({
            config,
            agentId: "main",
            agentDir: state.agentDir(),
            workspaceDir: state.workspaceDir,
            readOnly: true,
            loadRuntimePlugins: true,
            runtimePluginSelections: [{ provider: "pin-alpha", modelId, agentId: "main" }],
          }),
        ).rejects.toBeInstanceOf(PreparedModelRuntimeOwnerNotPublishedError);
      });
    },
  );

  it("validates distinct primary and fallback providers for every inheriting agent in one operation", async () => {
    await withProviderFixtures(async ({ config, state, imported }) => {
      config.agents!.defaults!.model = { primary, fallbacks: [fallback] };
      config.agents!.entries!.ops = { workspace: state.workspaceDir };
      const original = structuredClone(config);

      const result = await checkTouchedTextModelRefs({
        config,
        touchedPaths: [["agents", "defaults", "model"]],
      });

      expect(config).toEqual(original);
      expect(imported("pin-unrelated")).toBe(false);
      expect(result).toEqual({ refsChecked: 4, refsTotal: 4, errors: [] });
    });
  });

  it.each([
    { stateName: "ready", enabled: true, supported: true, status: "ready" },
    { stateName: "offline", enabled: true, supported: true, status: "unavailable" },
    { stateName: "sign-in required", enabled: true, supported: true, status: "auth-rejected" },
    { stateName: "off by default", enabled: false, supported: false, status: "ready" },
    { stateName: "app disabled", enabled: true, supported: false, status: "ready" },
  ])(
    "validates a harness-owned model against its runtime ($stateName)",
    async ({ enabled, supported, status }) => {
      await withProviderFixtures(async ({ config, state, imported }) => {
        const bundled = state.path("bundled");
        const unrelatedCatalog = state.path("other-catalog.loaded");
        const modelIds = status === "ready" ? ["listed-model", "sibling"] : [];
        const harness = writePlugin({
          id: "harness-fixture",
          dir: path.join(bundled, "harness-fixture"),
          filename: "index.cjs",
          body: `require("node:fs").writeFileSync(${JSON.stringify(state.path("acp-fixture.imported"))}, "loaded");
module.exports = { id: "harness-fixture", register(api) {
  api.registerAgentHarness({
    id: "acp-other",
    label: "Other",
    authBootstrap: "harness",
    autoSelection: { providerIds: ["acp-other"] },
    supports: ({ provider }) => ({ supported: provider === "acp-other" }),
    loadModelCatalog: async () => {
      require("node:fs").writeFileSync(${JSON.stringify(unrelatedCatalog)}, "loaded");
      return [];
    },
    runAttempt: async () => ({ ok: false, error: "unused" }),
  });
  api.registerAgentHarness({
    id: "acp-fixture",
    label: "Fixture",
    authBootstrap: "harness",
    autoSelection: { providerIds: ["acp-fixture"] },
    supports: () => (${JSON.stringify(supported ? { supported: true } : { supported: false, reason: "app disabled" })}),
    loadModelCatalog: async () => ({
      entries: ${JSON.stringify(modelIds)}.map(id => ({ id, name: id, provider: "acp-fixture", nativeRuntime: "acp-fixture" })),
      outcomes: [{ provider: "acp-fixture", status: ${JSON.stringify(status)} }],
    }),
    runAttempt: async () => ({ ok: false, error: "unused" }),
  });
} };`,
        });
        writeFixtureJsonSync(path.join(harness.dir, "openclaw.plugin.json"), {
          id: "harness-fixture",
          configSchema: { type: "object", additionalProperties: false, properties: {} },
          activation: { onAgentHarnesses: ["acp-fixture", "acp-other"] },
        });
        config.plugins!.allow = [];
        if (enabled) {
          config.plugins!.entries!["harness-fixture"] = { enabled: true };
        }
        const check = (model: string) =>
          checkTouchedTextModelRefs({
            config: {
              ...structuredClone(config),
              agents: { ...config.agents, defaults: { ...config.agents!.defaults, model } },
            },
            touchedPaths: [["agents", "defaults", "model"]],
          });

        await withEnvAsync(
          { OPENCLAW_BUNDLED_PLUGINS_DIR: bundled, OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined },
          async () => {
            clearPluginMetadataLifecycleCaches();
            expect((await check("acp-fixture/sibling")).errors).toHaveLength(supported ? 0 : 1);
            expect(fs.existsSync(unrelatedCatalog)).toBe(false);
            const models = () =>
              requireKnownModelProvider(config, { provider: "acp-fixture", model: "sibling" });
            if (enabled) {
              expect(models().status).toBe("uncatalogued-provider");
            } else {
              expect(models).toThrow('Unknown model provider "acp-fixture"');
              expect(imported("acp-fixture")).toBe(false);
            }
            expect((await check("pin-alpha/typo-model")).errors).toHaveLength(1);
            const entries = [buildCatalogModel("listed-model", { contextTokens: 64_000 })];
            config.models = { providers: { "acp-fixture": { baseUrl: "", models: entries } } };
            expect((await check("acp-fixture/sibling")).errors).toHaveLength(supported ? 0 : 1);
            expect((await check("acp-fixture/siblin")).errors).toHaveLength(
              status === "ready" ? 1 : 0,
            );
            expect((await check("acp-fixture/listed-model")).errors).toHaveLength(
              supported ? 0 : 1,
            );
            if (supported) {
              for (const ref of ["acp-fixture/sibling", "acp-fixture/listed-model"]) {
                config.agents!.defaults!.models = { [ref]: { agentRuntime: { id: "openclaw" } } };
                expect((await check(ref)).errors).toEqual([
                  expect.stringContaining(`Unknown model: ${ref}`),
                ]);
              }
            }
            config.models = {
              providers: {
                "acp-fixture": { baseUrl: "https://provider.invalid", models: entries },
              },
            };
            expect(isAgentHarnessProvider("acp-fixture", config)).toBe(false);
            expect((await check("acp-fixture/listed-model")).errors).toEqual([]);
          },
        );
      });
    },
  );

  it("publishes the candidate config before provider plugins register", async () => {
    await withProviderFixtures(async ({ config, state }) => {
      const id = "pin-config";
      const plugin = writeProvider(
        state,
        id,
        { "exact-supported": 32000 },
        { checkCandidate: true },
      );
      config.plugins!.allow!.push(id);
      config.plugins!.load!.paths!.push(plugin.file);
      config.plugins!.entries![id] = { enabled: true };
      config.agents!.defaults!.model = { primary: `${id}/exact-supported` };

      const result = await checkTouchedTextModelRefs({
        config,
        touchedPaths: [["agents", "defaults", "model", "primary"]],
      });

      expect(result).toEqual({ refsChecked: 1, refsTotal: 1, errors: [] });
    });
  });

  it.each([
    {
      modelId: "native-media",
      runtime: "pin-native",
      declinesRoute: false,
      errors: ["doesn't support chat"],
    },
    { modelId: "native-only", runtime: "pin-native", declinesRoute: false, errors: [] },
    {
      modelId: "exact-supported",
      runtime: "pin-native",
      declinesRoute: false,
      catalogError: "Error",
      errors: [],
    },
    {
      modelId: "host-typo",
      runtime: "pin-native",
      declinesRoute: false,
      catalogError: "Error",
      errors: ["Unknown model: pin-alpha/host-typo"],
    },
    {
      modelId: "exact-supported",
      runtime: "pin-native",
      declinesRoute: false,
      catalogError: "AbortError",
      errors: ["Unable to validate model reference: catalog interrupted"],
    },
    {
      modelId: "exact-supported",
      runtime: "pin-native",
      declinesRoute: false,
      catalogError: "PREPARED_MODEL_RUNTIME_PUBLICATION_SUPERSEDED",
      errors: ["Unable to validate model reference: catalog interrupted"],
    },
    {
      modelId: "native-only",
      runtime: "pin-native",
      declinesRoute: true,
      errors: ["Unknown model: pin-alpha/native-only"],
    },
    {
      modelId: "native-unlisted",
      runtime: "pin-native",
      declinesRoute: false,
      errors: ["Unknown model: pin-alpha/native-unlisted"],
    },
    {
      modelId: "native-only",
      runtime: "openclaw",
      declinesRoute: false,
      errors: ["Unknown model: pin-alpha/native-only"],
    },
  ])(
    "validates $modelId on $runtime (declines route: $declinesRoute, catalog error: $catalogError)",
    async ({ modelId, runtime, declinesRoute, catalogError, errors }) => {
      await withProviderFixtures(async ({ config, state }) => {
        const id = "pin-native";
        const plugin = writePlugin({
          id,
          dir: state.path("plugins", id),
          body: `module.exports = {
  id: ${JSON.stringify(id)},
  register(api) {
    api.registerAgentHarness({
      id: ${JSON.stringify(id)},
      label: ${JSON.stringify(id)},
      authBootstrap: "harness",
      supports: () => (${JSON.stringify(
        declinesRoute
          ? { supported: false, reason: "fixture route", fallbackRuntime: "openclaw" }
          : { supported: true },
      )}),
      runAttempt: async () => ({ ok: false, error: "unused" }),
      loadModelCatalog: async () => {
        const failure = ${JSON.stringify(catalogError)};
        if (failure) throw Object.assign(new Error("catalog interrupted"), { name: failure, code: failure });
        return [
          { id:"native-media",name:"Native audio",provider:"pin-alpha",nativeRuntime:${JSON.stringify(id)},inference:{chat:false} },
          { id: "native-only", name: "Native only", provider: "pin-alpha", nativeRuntime: ${JSON.stringify(id)} },
        ];
      },
    });
  },
};`,
        });
        writeFixtureJsonSync(path.join(plugin.dir, "openclaw.plugin.json"), {
          id,
          configSchema: { type: "object", additionalProperties: false, properties: {} },
          activation: { onAgentHarnesses: [id] },
        });
        config.plugins!.allow!.push(id);
        config.plugins!.load!.paths!.push(plugin.file);
        config.plugins!.entries![id] = { enabled: true };
        const ref = `pin-alpha/${modelId}`;
        config.agents!.defaults!.model = { primary: ref };
        config.agents!.defaults!.models = {
          "pin-alpha/harness-anchor": { agentRuntime: { id } },
          [ref]: { agentRuntime: { id: runtime } },
        };

        const result = await checkTouchedTextModelRefs({
          config,
          touchedPaths: [["agents", "defaults", "model", "primary"]],
        });

        expect(result).toEqual({
          refsChecked:
            modelId === "native-media" || (catalogError && catalogError !== "Error") ? 0 : 1,
          refsTotal: 1,
          errors: errors.map((error) => expect.stringContaining(error)),
        });
      });
    },
  );

  it.each(["disabled", "denied", "not allowed"] as const)(
    "rejects a %s provider even when an ambient registry has its hook",
    async (policy) => {
      await withProviderFixtures(async ({ config, state, imported }) => {
        const ambient = loadOpenClawPlugins({
          config,
          workspaceDir: state.workspaceDir,
          onlyPluginIds: ["pin-alpha"],
          activate: true,
        });
        expect(ambient.providers).toContainEqual(
          expect.objectContaining({
            provider: expect.objectContaining({
              id: "pin-alpha",
              resolveDynamicModel: expect.any(Function),
            }),
          }),
        );
        const blocked = structuredClone(config);
        if (policy === "disabled") {
          blocked.plugins!.entries!["pin-alpha"] = { enabled: false };
        } else if (policy === "denied") {
          blocked.plugins!.deny = ["pin-alpha"];
        } else {
          blocked.plugins!.allow = ["pin-beta", "pin-unrelated"];
        }

        const result = await checkTouchedTextModelRefs({
          config: blocked,
          touchedPaths: [["agents", "defaults", "model", "primary"]],
        });

        expect(result).toEqual({
          refsChecked: 1,
          refsTotal: 1,
          errors: [expect.stringContaining("Unknown model: pin-alpha/exact-supported")],
        });
        expect(imported("pin-unrelated")).toBe(false);
      });
    },
  );
});
