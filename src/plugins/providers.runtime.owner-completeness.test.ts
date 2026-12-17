import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { resolvePreparedProviderRuntimeHandle } from "../agents/runtime-plan/build.js";
import { applyPluginAutoEnable } from "../config/plugin-auto-enable.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import * as activationPlanner from "./activation-planner.js";
import {
  cleanupPluginLoaderFixturesForTest,
  clearPluginLoaderCache,
  EMPTY_PLUGIN_SCHEMA,
  loadOpenClawPlugins,
  makePluginLoaderTempDir,
  writePlugin,
} from "./loader.test-fixtures.js";
import {
  createPluginGenerationMetrics,
  withPluginGenerationMetrics,
} from "./plugin-generation-metrics.js";
import { createPluginMetadataSnapshotFixture } from "./plugin-metadata.test-support.js";
import {
  resolveLoadedProviderPluginsForHooks,
  resolveProviderPluginsForHooks,
  resolveProviderRuntimePluginHandle,
  withProviderRuntimePlugin,
} from "./provider-hook-runtime.js";
import { findProviderRuntimeRegistrationInRegistry } from "./provider-registry-selection.js";
import { resolvePluginProvidersCore, withPluginProviders } from "./providers.runtime.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import { setActivePluginRegistry } from "./runtime.js";
import { withPluginRuntimeRegistryScope } from "./runtime/gateway-request-scope.js";
import { withPluginRuntimeGenerationScope } from "./runtime/generation-scope.js";
import { createPluginServiceScheduler } from "./service-scheduler.js";
import type { ProviderPlugin } from "./types.js";

function fixture(
  declaration: "setup" | "activation" | "cli",
  registersProvider = true,
  triggerProvider = "helper-provider",
) {
  const root = makePluginLoaderTempDir();
  const marker = path.join(root, "registrations.log");
  const helper = writePlugin({
    id: "helper-owner",
    dir: root,
    filename: "index.cjs",
    body: `module.exports={id:"helper-owner",register(api){
      require("node:fs").appendFileSync(${JSON.stringify(marker)},"registered");
      ${registersProvider ? 'api.registerProvider({id:"helper-provider",label:"Helper",auth:[]});' : ""}
    }};`,
  });
  const other = writePlugin({
    id: "other-owner",
    filename: "index.cjs",
    body: 'module.exports={id:"other-owner",register(api){api.registerProvider({id:"other-provider",label:"Other",auth:[]});}};',
  });
  const setupSource = path.join(root, "setup.cjs");
  writeFileSync(
    setupSource,
    'module.exports={plugin:{id:"setup-channel",meta:{id:"setup-channel",label:"Setup",selectionLabel:"Setup",docsPath:"/synthetic",blurb:"Synthetic"},capabilities:{chatTypes:["direct"]},config:{listAccountIds:()=>[],resolveAccount:()=>({})}}};',
  );
  const helperManifest = {
    id: "helper-owner",
    origin: "global" as const,
    rootDir: root,
    source: helper.file,
    setupSource,
    channels: ["setup-channel"],
    providers: [],
    configSchema: EMPTY_PLUGIN_SCHEMA,
    ...(declaration === "setup"
      ? { setup: { providers: [{ id: "helper-provider" }] } }
      : declaration === "activation"
        ? { activation: { onProviders: [triggerProvider] } }
        : { cliBackends: ["helper-cli"] }),
  };
  const otherManifest = {
    id: "other-owner",
    origin: "global" as const,
    rootDir: other.dir,
    source: other.file,
    providers: ["other-provider"],
    configSchema: EMPTY_PLUGIN_SCHEMA,
  };
  for (const manifest of [helperManifest, otherManifest]) {
    writeFileSync(path.join(manifest.rootDir, "openclaw.plugin.json"), JSON.stringify(manifest));
  }
  const snapshot = createPluginMetadataSnapshotFixture({
    plugins: [helperManifest, otherManifest],
  });
  const config = {
    plugins: {
      allow: ["helper-owner", "other-owner"],
      entries: { "helper-owner": { enabled: true }, "other-owner": { enabled: true } },
    },
  };
  const query = {
    config,
    env: {},
    pluginMetadataSnapshot: snapshot,
    providerRefs: [declaration === "cli" ? "helper-cli" : "helper-provider", "other-provider"],
    onlyPluginIds: ["helper-owner", "other-owner"],
  };
  return {
    query,
    snapshot,
    helperSource: helper.file,
    otherSource: other.file,
    registrations: () => (existsSync(marker) ? readFileSync(marker, "utf8") : ""),
    load: (channelPluginLoadIntent: "setup" | "full", onlyPluginIds = query.onlyPluginIds) =>
      loadOpenClawPlugins({
        config,
        env: {},
        installRecords: {},
        onlyPluginIds,
        manifestRegistry: snapshot.manifestRegistry,
        channelPluginLoadIntent,
        activate: false,
      }),
  };
}

function labels(providers: readonly ProviderPlugin[] | undefined) {
  return providers?.map((provider) => provider.label);
}

afterEach(clearPluginLoaderCache);
afterAll(cleanupPluginLoaderFixturesForTest);

describe("provider selection registration coverage", () => {
  it.each(["providers", "runtime", "exact", "config mismatch"] as const)(
    "preserves configured peers during fresh %s registration despite an active owner",
    async (route) => {
      const proof = fixture("setup");
      writeFileSync(
        proof.otherSource,
        `module.exports={id:"other-owner",register(api){
        const allow = api.config.plugins?.allow;
        if (!allow?.length || allow.includes("helper-owner")) {
          api.registerProvider({id:"other-provider",label:"Other",auth:[]});
        }
      }};`,
      );
      const config = { plugins: { entries: proof.query.config.plugins.entries } };
      const loaded = loadOpenClawPlugins({
        config,
        env: {},
        installRecords: {},
        activate: false,
        onlyPluginIds: ["other-owner"],
        manifestRegistry: proof.snapshot.manifestRegistry,
      });
      expect(loaded.providers.map(({ provider }) => provider.label)).toEqual(["Other"]);
      setActivePluginRegistry(loaded, "fresh-registration");
      const lookup = async (applyAutoEnable?: boolean) => {
        const query = {
          config:
            route === "config mismatch"
              ? {
                  plugins: {
                    entries: {
                      ...config.plugins.entries,
                      "helper-owner": { enabled: true, config: { changed: true } },
                    },
                  },
                }
              : config,
          env: {},
          pluginMetadataSnapshot: proof.snapshot,
          providerRefs: ["other-provider"],
          cache: false,
          applyAutoEnable,
        };
        if (route === "providers") {
          return withPluginProviders({ ...query, mode: "runtime" }, async (providers) =>
            labels(providers),
          );
        }
        if (route === "runtime") {
          return withProviderRuntimePlugin(
            { ...query, provider: "other-provider" },
            async (plugin) => (plugin ? [plugin.label] : []),
          );
        }
        return labels(
          resolvePluginProvidersCore({
            ...query,
            registryScope: route === "exact" ? "exact" : undefined,
          }),
        );
      };
      expect(await lookup(true)).toEqual(["Other"]);
      expect(await lookup(false)).toEqual([]);
      expect(await lookup()).toEqual(["Other"]);
    },
  );

  it("keeps configured provider allowlist repair for explicit lookups", () => {
    const [helper, other] = fixture("setup").snapshot.plugins;
    const pluginMetadataSnapshot = createPluginMetadataSnapshotFixture({
      plugins: [helper!, { ...other!, autoEnableWhenConfiguredProviders: ["other-provider"] }],
    });
    const config = {
      plugins: { allow: ["helper-owner"] },
      models: {
        providers: { "other-provider": { baseUrl: "https://fixture.invalid", models: [] } },
      },
    };
    const query = {
      config,
      env: {},
      pluginMetadataSnapshot,
      providerRefs: ["other-provider"],
      onlyPluginIds: ["other-owner"],
    };
    expect(resolveProviderPluginsForHooks({ ...query, applyAutoEnable: false })).toEqual([]);
    expect(labels(resolveProviderPluginsForHooks(query))).toEqual(["Other"]);
    const activated = applyPluginAutoEnable({
      config,
      env: query.env,
      manifestRegistry: pluginMetadataSnapshot.manifestRegistry,
    });
    expect(activated.config.plugins?.allow).toContain("other-owner");
    expect(
      labels(
        resolveProviderPluginsForHooks({
          ...query,
          onlyPluginIds: undefined,
          config: activated.config,
        }),
      ),
    ).toEqual(["Other"]);
  });

  it.each([
    { caller: "agent", bundled: false },
    { caller: "scheduled service", bundled: false },
    { caller: "agent", bundled: true },
    { caller: "scheduled service", bundled: true },
  ])(
    "prepares an active $caller provider without unrelated setup captures (default-on bundled: $bundled)",
    async ({ caller, bundled }) => {
      const proof = fixture("setup");
      const [helper, other] = proof.snapshot.plugins;
      const snapshot = bundled
        ? createPluginMetadataSnapshotFixture({
            plugins: [helper!, { ...other!, origin: "bundled", enabledByDefault: true }],
          })
        : proof.snapshot;
      const root = path.dirname(proof.helperSource);
      const dependency = path.join(root, "node_modules", "fixture");
      mkdirSync(dependency, { recursive: true });
      writeFileSync(
        path.join(root, "package.json"),
        '{"name":"helper-owner","dependencies":{"fixture":"1"}}',
      );
      writeFileSync(path.join(dependency, "package.json"), '{"name":"fixture"}');
      for (let i = 0; i < 32; i++) {
        writeFileSync(path.join(dependency, `${i}.txt`), "unrelated");
      }
      const entries = {
        "helper-owner": { enabled: true, config: {} },
        ...(!bundled ? { "other-owner": { enabled: true } } : {}),
      };
      const loaded = loadOpenClawPlugins({
        config: { plugins: { entries } },
        env: {},
        installRecords: {},
        activate: false,
        onlyPluginIds: ["other-owner"],
        manifestRegistry: snapshot.manifestRegistry,
      });
      setActivePluginRegistry(loaded, "provider-capture");
      const metrics = createPluginGenerationMetrics();
      const lookup = () =>
        withPluginGenerationMetrics(
          metrics,
          () =>
            resolvePreparedProviderRuntimeHandle({
              provider: "other-provider",
              modelId: "selected-model",
              config: { plugins: { entries } },
              metadataSnapshot: snapshot,
            }).plugin?.label,
        );
      const selected: Array<string | undefined> = [];
      if (caller === "scheduled service") {
        const clock = createGatewaySchedulerClock();
        const gateway = createTestGatewayScheduler(clock.clock);
        const service = createPluginServiceScheduler(gateway).scheduler;
        try {
          service.schedule({
            id: "prepare",
            delayMs: 1,
            run: () => {
              selected.push(lookup());
            },
          });
          await clock.advanceBy(1);
        } finally {
          await service.stop();
          await gateway.stop();
        }
      } else {
        selected.push(lookup());
      }
      expect(selected).toEqual(["Other"]);
      expect(metrics.dependencyFiles).toBe(0);
      expect(metrics.captures).toBe(0);
    },
  );

  it.each(["active", "request", "unowned request", "disabled", "replaced"] as const)(
    "uses a %s runtime alias owner only as an independent inspection hint",
    async (state) => {
      const proof = fixture("cli");
      writeFileSync(
        proof.otherSource,
        'let calls=0; module.exports={id:"other-owner",register(api){api.registerProvider({id:"other-provider",label:"Other",auth:[],hookAliases:["runtime-alias"],normalizeModelId:()=>String(++calls)});}};',
      );
      const loaded = proof.load("full", ["other-owner"]);
      const callback = loaded.providers[0]!.provider.normalizeModelId!;
      expect(callback({ provider: "runtime-alias", modelId: "before" })).toBe("1");
      setActivePluginRegistry(
        state.includes("request") ? createEmptyPluginRegistry() : loaded,
        "runtime-alias-owner",
      );
      const replacement = path.join(path.dirname(proof.otherSource), "replacement.cjs");
      writeFileSync(replacement, 'throw new Error("replacement must not be selected");');
      const inspect = () =>
        withPluginProviders(
          {
            ...proof.query,
            mode: "runtime",
            applyAutoEnable: false,
            providerRefs: ["runtime-alias"],
            onlyPluginIds: undefined,
            ...(state === "disabled"
              ? {
                  config: {
                    plugins: {
                      ...proof.query.config.plugins,
                      entries: { "other-owner": { enabled: false } },
                    },
                  },
                }
              : {}),
            ...(state === "replaced"
              ? {
                  pluginMetadataSnapshot: createPluginMetadataSnapshotFixture({
                    plugins: proof.snapshot.plugins.map((plugin) =>
                      plugin.id === "other-owner" ? { ...plugin, source: replacement } : plugin,
                    ),
                  }),
                }
              : {}),
          },
          async (providers) =>
            providers.map((provider) => ({
              id: provider.id,
              call: provider.normalizeModelId?.({ provider: "runtime-alias", modelId: "after" }),
            })),
        );
      const selected = await (state.includes("request")
        ? withPluginRuntimeRegistryScope(
            state === "request"
              ? loaded
              : {
                  ...createEmptyPluginRegistry(),
                  plugins: loaded.plugins,
                  providers: loaded.providers,
                },
            inspect,
          )
        : inspect());
      expect(selected).toEqual(
        state === "active" || state === "request" ? [{ id: "other-provider", call: "1" }] : [],
      );
      expect(callback({ provider: "runtime-alias", modelId: "after" })).toBe("2");
      expect(proof.registrations()).toBe("");
    },
  );

  it("activates the Bedrock API owner for a custom provider without loading other owners", () => {
    const manifest = JSON.parse(
      readFileSync(
        new URL("../../extensions/amazon-bedrock/openclaw.plugin.json", import.meta.url),
        "utf8",
      ),
    );
    const root = makePluginLoaderTempDir();
    const marker = path.join(root, "registrations.log");
    const bedrock = writePlugin({
      id: manifest.id,
      dir: root,
      filename: "index.cjs",
      body: `module.exports={id:"amazon-bedrock",register(api){
        require("node:fs").appendFileSync(${JSON.stringify(marker)},"bedrock");
        api.registerProvider({id:"amazon-bedrock",label:"Bedrock",auth:[],hookAliases:["bedrock-converse-stream"]});
      }};`,
    });
    const unrelated = writePlugin({
      id: "unrelated-owner",
      filename: "index.cjs",
      body: 'module.exports={id:"unrelated-owner",register(){throw new Error("unrelated owner loaded");}};',
    });
    const plugins = [
      { ...manifest, origin: "global" as const, rootDir: root, source: bedrock.file },
      {
        id: "unrelated-owner",
        providers: ["unrelated"],
        origin: "global" as const,
        rootDir: unrelated.dir,
        source: unrelated.file,
        configSchema: EMPTY_PLUGIN_SCHEMA,
      },
    ];
    for (const plugin of plugins) {
      writeFileSync(path.join(plugin.rootDir, "openclaw.plugin.json"), JSON.stringify(plugin));
    }
    const snapshot = createPluginMetadataSnapshotFixture({ plugins });
    const config: OpenClawConfig = {
      plugins: { allow: ["amazon-bedrock", "unrelated-owner"] },
      models: {
        providers: {
          "amazon-bedrock-east1": {
            api: "bedrock-converse-stream",
            auth: "aws-sdk",
            baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
            models: [],
          },
        },
      },
    };
    const handle = resolveProviderRuntimePluginHandle({
      provider: "amazon-bedrock-east1",
      config,
      env: {},
      pluginMetadataSnapshot: snapshot,
    });
    expect(handle.plugin?.id).toBe("amazon-bedrock");
    expect(readFileSync(marker, "utf8")).toBe("bedrock");
  });

  it("reselects retained API owners from current config without activating plugins", async () => {
    const ids = ["ollama", "github-copilot"];
    const metadataSnapshot = createPluginMetadataSnapshotFixture({
      plugins: ids.map((id) => ({ id, providers: [id] })),
    });
    const pluginRegistry = createEmptyPluginRegistry();
    pluginRegistry.providers = ids.map((id) => ({
      pluginId: id,
      source: `/plugins/${id}/index.js`,
      provider: { id, label: id, auth: [] },
    }));
    const config: OpenClawConfig = {
      models: {
        providers: { custom: { api: "ollama", baseUrl: "https://example.test", models: [] } },
      },
    };
    const lookup = () => resolveProviderRuntimePluginHandle({ provider: "custom", config });
    const plan = vi.spyOn(activationPlanner, "resolveManifestActivationPluginIds");
    try {
      await withPluginRuntimeGenerationScope({ metadataSnapshot, pluginRegistry }, async () => {
        expect(lookup().plugin?.id).toBe("ollama");
        await Promise.resolve();
        config.models!.providers!.custom!.api = "github-copilot";
        expect(lookup().plugin?.id).toBe("github-copilot");
        expect(
          withPluginRuntimeGenerationScope({ metadataSnapshot }, lookup).plugin,
        ).toBeUndefined();
        expect(plan).not.toHaveBeenCalled();
      });
    } finally {
      plan.mockRestore();
    }
  });

  it.each(["active", "retained"] as const)(
    "keeps current policy separate from a mixed %s receiver projection",
    (scope) => {
      const proof = fixture("setup");
      const loaded = proof.load("full");
      const all = ["Helper", "Other"];
      expect(loaded.providers.map(({ provider }) => provider.label)).toEqual(all);
      const query = {
        ...proof.query,
        config: {
          plugins: {
            ...proof.query.config.plugins,
            entries: {
              ...proof.query.config.plugins.entries,
              "helper-owner": { enabled: false },
            },
          },
        },
      };
      const verify = () => {
        const expected = scope === "retained" ? all : ["Other"];
        expect(labels(resolveLoadedProviderPluginsForHooks(query))).toEqual(expected);
        expect(labels(resolveProviderPluginsForHooks(query))).toEqual(expected);
        expect(loaded.providers.map(({ provider }) => provider.label)).toEqual(all);
        expect(proof.registrations()).toBe("registered");
        expect(labels(resolveProviderPluginsForHooks(proof.query))).toEqual(all);
        expect(
          labels(resolveProviderPluginsForHooks({ ...query, providerRefs: ["other-provider"] })),
        ).toEqual(["Other"]);
        expect(
          labels(resolveProviderPluginsForHooks({ ...query, providerRefs: ["helper-provider"] })),
        ).toEqual(scope === "retained" ? ["Helper"] : []);
        expect(labels(resolvePluginProvidersCore({ ...query, registryScope: "exact" }))).toEqual(
          expected,
        );
      };
      if (scope === "retained") {
        withPluginRuntimeGenerationScope(
          { metadataSnapshot: proof.snapshot, pluginRegistry: loaded },
          verify,
        );
      } else {
        setActivePluginRegistry(loaded, "mixed-current-policy");
        verify();
      }
    },
  );

  it("runs an activation helper beside the declared provider without projecting it as the receiver", () => {
    const proof = fixture("activation", false, "other-provider");
    expect(
      labels(resolveProviderPluginsForHooks({ ...proof.query, providerRefs: ["other-provider"] })),
    ).toEqual(["Other"]);
    expect(proof.registrations()).toBe("registered");
  });

  it.each([
    "missing helper",
    "disabled alias owner",
    "replaced alias owner",
    "retained disabled owner",
  ] as const)("resolves runtime aliases beside activation helpers in the %s registry", (scope) => {
    const proof = fixture("activation", false);
    const aliasCalls = path.join(path.dirname(proof.otherSource), "alias-calls");
    writeFileSync(
      proof.otherSource,
      `module.exports={id:"other-owner",register(api){api.registerProvider({id:"other-provider",label:"Other",auth:[],hookAliases:["helper-provider"],normalizeModelId(){require("node:fs").appendFileSync(${JSON.stringify(aliasCalls)}, "called");return "alias-current";}});}};`,
    );
    const blockedAlias = scope === "disabled alias owner" || scope === "replaced alias owner";
    const missingHelper = scope === "missing helper" || scope === "replaced alias owner";
    const loaded = proof.load("full", missingHelper ? ["other-owner"] : undefined);
    expect(proof.registrations()).toBe(missingHelper ? "" : "registered");
    const unexpectedImport = path.join(path.dirname(proof.otherSource), "replacement-imported");
    const replacementSource = path.join(path.dirname(proof.otherSource), "replacement.cjs");
    if (scope === "replaced alias owner") {
      writeFileSync(
        replacementSource,
        `require("node:fs").writeFileSync(${JSON.stringify(unexpectedImport)}, "imported");
          module.exports={id:"other-owner",register(api){api.registerProvider({id:"other-provider",label:"Replacement",auth:[],hookAliases:["helper-provider"]});}};`,
      );
    }
    const query = {
      ...proof.query,
      ...(scope === "disabled alias owner" || scope === "retained disabled owner"
        ? {
            config: {
              plugins: {
                ...proof.query.config.plugins,
                entries: {
                  ...proof.query.config.plugins.entries,
                  "other-owner": { enabled: false },
                },
              },
            },
          }
        : {}),
      ...(scope === "replaced alias owner"
        ? {
            pluginMetadataSnapshot: createPluginMetadataSnapshotFixture({
              plugins: proof.snapshot.plugins.map((plugin) =>
                plugin.id === "other-owner" ? { ...plugin, source: replacementSource } : plugin,
              ),
            }),
          }
        : {}),
      providerRefs: ["helper-provider"],
      onlyPluginIds: missingHelper ? undefined : proof.query.onlyPluginIds,
    };
    const verify = () => {
      expect(labels(resolveLoadedProviderPluginsForHooks(query))).toEqual(
        missingHelper || blockedAlias ? undefined : ["Other"],
      );
      expect(proof.registrations()).toBe(missingHelper ? "" : "registered");
      expect(labels(resolveProviderPluginsForHooks(query))).toEqual(blockedAlias ? [] : ["Other"]);
      const expectedRegistrations =
        scope === "disabled alias owner" ? "registeredregistered" : "registered";
      expect(proof.registrations()).toBe(expectedRegistrations);
      const handle = resolveProviderRuntimePluginHandle({ ...query, provider: "helper-provider" });
      expect(handle.plugin?.id).toBe(blockedAlias ? undefined : "other-provider");
      expect(
        handle.plugin?.normalizeModelId?.({ provider: "helper-provider", modelId: "legacy" }),
      ).toBe(blockedAlias ? undefined : "alias-current");
      expect(existsSync(aliasCalls) ? readFileSync(aliasCalls, "utf8") : "").toBe(
        blockedAlias ? "" : "called",
      );
      expect(proof.registrations()).toBe(expectedRegistrations);
      expect(existsSync(unexpectedImport)).toBe(false);
      expect(resolveProviderPluginsForHooks({ ...query, onlyPluginIds: ["helper-owner"] })).toEqual(
        [],
      );
    };
    if (scope === "retained disabled owner") {
      withPluginRuntimeGenerationScope(
        { metadataSnapshot: proof.snapshot, pluginRegistry: loaded },
        verify,
      );
    } else {
      setActivePluginRegistry(loaded, "active-alias");
      verify();
    }
  });

  it("keeps a failed declared receiver reserved for raw parser and hook lookups", () => {
    const proof = fixture("setup");
    writeFileSync(
      proof.helperSource,
      'module.exports={id:"helper-owner",register(){throw new Error("synthetic registration failure");}};',
    );
    writeFileSync(
      proof.otherSource,
      'module.exports={id:"other-owner",register(api){api.registerProvider({id:"other-provider",label:"Other",auth:[],hookAliases:["helper-provider"],normalizeModelId:()=>"wrong-owner"});}};',
    );
    const registry = proof.load("full");
    setActivePluginRegistry(registry, "failed-receiver");
    const lookup = () =>
      findProviderRuntimeRegistrationInRegistry({
        registry,
        provider: "helper-provider",
        ownerRefs: [],
      });
    expect(lookup()).toBeUndefined();
    withPluginRuntimeGenerationScope(
      { metadataSnapshot: proof.snapshot, pluginRegistry: registry },
      () => {
        expect(lookup()).toBeUndefined();
        expect(
          resolveProviderPluginsForHooks({ ...proof.query, providerRefs: ["helper-provider"] }),
        ).toEqual([]);
      },
    );
    expect(
      resolveProviderPluginsForHooks({ ...proof.query, providerRefs: ["helper-provider"] }),
    ).toEqual([]);
  });

  it("completes a provider selected through setup metadata", () => {
    const proof = fixture("setup");
    const partial = proof.load("setup");
    setActivePluginRegistry(partial, "partial");
    expect(partial.providers.map((entry) => entry.provider.label)).toEqual(["Other"]);
    expect(resolveLoadedProviderPluginsForHooks(proof.query)).toBeUndefined();
    expect(labels(resolveProviderPluginsForHooks(proof.query))).toEqual(["Helper", "Other"]);
    expect(proof.load("full").providers.map((entry) => entry.provider.label)).toEqual([
      "Helper",
      "Other",
    ]);
  });

  it("reuses a complete active registry after a partial request with activation metadata", () => {
    const proof = fixture("activation");
    const partial = proof.load("setup");
    const complete = proof.load("full");
    setActivePluginRegistry(complete, "complete-active");
    expect(partial.providers.map(({ provider }) => provider.label)).toEqual(["Other"]);
    withPluginRuntimeRegistryScope(partial, () => {
      expect(labels(resolveLoadedProviderPluginsForHooks(proof.query))).toEqual([
        "Helper",
        "Other",
      ]);
      expect(labels(resolveProviderPluginsForHooks(proof.query))).toEqual(["Helper", "Other"]);
    });
    expect(proof.registrations()).toBe("registered");
  });

  it("completes a non-provider activation helper's setup registration", () => {
    const proof = fixture("activation", false);
    const registry = proof.load("setup");
    setActivePluginRegistry(registry, "setup");
    expect(proof.registrations()).toBe("");
    withPluginRuntimeGenerationScope(
      { metadataSnapshot: proof.snapshot, pluginRegistry: registry },
      () => {
        expect(labels(resolveProviderPluginsForHooks(proof.query))).toEqual(["Other"]);
        expect(proof.registrations()).toBe("");
      },
    );
    expect(resolveLoadedProviderPluginsForHooks(proof.query)).toBeUndefined();
    expect(labels(resolveProviderPluginsForHooks(proof.query))).toEqual(["Other"]);
    expect(proof.registrations()).toBe("registered");
  });

  it("does not require provider registration from a CLI-backend-only owner", () => {
    const proof = fixture("cli", false);
    setActivePluginRegistry(proof.load("setup"), "cli-only");
    expect(labels(resolveLoadedProviderPluginsForHooks(proof.query))).toEqual(["Other"]);
    expect(labels(resolveProviderPluginsForHooks(proof.query))).toEqual(["Other"]);
    expect(proof.registrations()).toBe("");
  });
});
