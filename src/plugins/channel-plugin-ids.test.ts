import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { applyPluginAutoEnable } from "../config/plugin-auto-enable.js";
import { createInstalledPluginIndexFixture } from "./gateway-startup.test-helpers.js";
import type { PluginManifestRecord, PluginManifestRegistry } from "./manifest-registry.js";
import { loadPluginMetadataSnapshot } from "./plugin-metadata-snapshot.js";
import { createPluginManifestRecordFixture } from "./plugin-metadata.test-support.js";

const listPotentialConfiguredChannelIds = vi.hoisted(() => vi.fn());
const listExplicitlyDisabledChannelIdsForConfig = vi.hoisted(() =>
  vi.fn((config: OpenClawConfig) => {
    return Object.entries(config.channels ?? {})
      .filter(([, value]) => {
        return (
          Boolean(value) &&
          typeof value === "object" &&
          !Array.isArray(value) &&
          (value as { enabled?: unknown }).enabled === false
        );
      })
      .map(([channelId]) => channelId.toLowerCase());
  }),
);
const listPotentialConfiguredChannelPresenceSignals = vi.hoisted(() => vi.fn());
const hasMeaningfulChannelConfig = vi.hoisted(() =>
  vi.fn((value: unknown) => {
    return (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).some((key) => key !== "enabled")
    );
  }),
);
const loadPluginManifestRegistryCore = vi.hoisted(() => vi.fn());
const loadPluginManifestRegistryForInstalledIndex = vi.hoisted(() => vi.fn());
const loadPluginManifestRegistryForPluginRegistry = vi.hoisted(() => vi.fn());
const loadPluginRegistrySnapshot = vi.hoisted(() => vi.fn());
const resolveConfigWidePluginManifestRegistry = vi.hoisted(() => vi.fn());

vi.mock("../channels/config-presence.js", () => ({
  listPotentialConfiguredChannelIds,
  listExplicitlyDisabledChannelIdsForConfig,
  listPotentialConfiguredChannelPresenceSignals,
  hasMeaningfulChannelConfig,
}));

vi.mock("./manifest-registry-installed.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./manifest-registry-installed.js")>();
  return {
    ...actual,
    loadPluginManifestRegistryForInstalledIndex,
  };
});

vi.mock("./plugin-registry-snapshot.js", () => ({
  loadPluginRegistrySnapshot,
  loadPluginRegistrySnapshotWithMetadata: (params: unknown) => ({
    snapshot: loadPluginRegistrySnapshot(params),
    diagnostics: [],
  }),
}));

vi.mock("./plugin-registry-contributions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./plugin-registry-contributions.js")>();
  return {
    ...actual,
    loadPluginManifestRegistryForPluginRegistry,
  };
});

vi.mock("../config/io.plugin-metadata.js", () => ({
  resolveConfigWidePluginManifestRegistry,
}));

import {
  listConfiguredAnnounceChannelIdsForConfig,
  listConfiguredChannelIdsForReadOnlyScope,
  listExplicitConfiguredChannelIdsForConfig,
  resolveConfiguredChannelPluginIds,
  resolveConfiguredChannelPresencePolicy,
  createGatewayStartupMetadataPluginIdScope,
  loadGatewayStartupPluginPlanWithMetadata,
  resolveGatewayStartupMetadataPluginIds,
  resolveGatewayStartupPluginPlanFromRegistry,
} from "./channel-plugin-ids.js";

function withManifestLoadPaths(
  plugin: Pick<PluginManifestRecord, "id"> & Partial<PluginManifestRecord>,
): PluginManifestRecord {
  return createPluginManifestRecordFixture({
    rootDir: `/tmp/plugins/${plugin.id}`,
    source: `/tmp/plugins/${plugin.id}/index.ts`,
    manifestPath: `/tmp/plugins/${plugin.id}/openclaw.plugin.json`,
    ...plugin,
  });
}

function createManifestRegistryFixture(): PluginManifestRegistry {
  const plugins = [
    { id: "demo-channel", channels: ["demo-channel"] },
    { id: "demo-other-channel", channels: ["demo-other-channel"] },
    {
      id: "browser",
      activation: { onStartup: true, onConfigPaths: ["browser"] },
      enabledByDefault: true,
    },
    {
      id: "demo-provider-plugin",
      providers: ["demo-provider"],
      cliBackends: ["demo-cli"],
    },
    {
      id: "microsoft",
      enabledByDefault: true,
      contracts: { speechProviders: ["microsoft", "edge"] },
    },
    {
      id: "tts-local-cli",
      enabledByDefault: true,
      contracts: { speechProviders: ["tts-local-cli", "cli"] },
    },
    { id: "gradium", origin: "global", contracts: { speechProviders: ["gradium"] } },
    {
      id: "anthropic",
      enabledByDefault: true,
      providers: ["anthropic"],
      modelSupport: { modelPrefixes: ["claude-"] },
      cliBackends: ["claude-cli"],
    },
    {
      id: "openai",
      enabledByDefault: true,
      providers: ["openai", "openai-codex"],
      modelSupport: { modelPrefixes: ["gpt-"] },
      contracts: {
        speechProviders: ["openai"],
        realtimeTranscriptionProviders: ["openai"],
        realtimeVoiceProviders: ["openai"],
        imageGenerationProviders: ["openai"],
        videoGenerationProviders: ["openai"],
        embeddingProviders: ["openai"],
      },
    },
    {
      id: "xai",
      enabledByDefault: true,
      contracts: { realtimeVoiceProviders: ["xai", "grok-voice"] },
    },
    {
      id: "ollama",
      enabledByDefault: true,
      providers: ["ollama"],
      contracts: { embeddingProviders: ["ollama"] },
    },
    {
      id: "llama-cpp",
      origin: "global",
      enabledByDefault: true,
      contracts: { embeddingProviders: ["local"] },
    },
    {
      id: "google",
      enabledByDefault: true,
      providers: ["google", "google-gemini-cli"],
      cliBackends: ["google-gemini-cli"],
      contracts: {
        realtimeVoiceProviders: ["google"],
        imageGenerationProviders: ["google"],
        videoGenerationProviders: ["google"],
        musicGenerationProviders: ["google"],
      },
    },
    { id: "amazon-bedrock", enabledByDefault: true, providers: ["amazon-bedrock"] },
    { id: "brave", origin: "global", contracts: { webSearchProviders: ["brave"] } },
    {
      id: "default-search",
      enabledByDefault: true,
      contracts: { webSearchProviders: ["default-search"] },
    },
    { id: "codex", providers: ["codex"], activation: { onAgentHarnesses: ["codex"] } },
    {
      id: "activation-only-channel-plugin",
      activation: { onChannels: ["activation-only-channel"] },
    },
    {
      id: "workspace-activation-channel-plugin",
      origin: "workspace",
      activation: { onChannels: ["workspace-activation-channel"] },
    },
    {
      id: "global-activation-channel-plugin",
      origin: "global",
      activation: { onChannels: ["global-activation-channel"] },
    },
    {
      id: "external-env-channel-plugin",
      origin: "config",
      channels: ["external-env-channel"],
      packageChannel: {
        id: "external-env-channel",
        configuredState: {
          env: { allOf: ["EXTERNAL_ENV_CHANNEL_HOST", "EXTERNAL_ENV_CHANNEL_NICK"] },
        },
      },
    },
    { id: "voice-call", activation: { onStartup: true } },
    { id: "memory-core", kind: "memory" },
    { id: "memory-lancedb", kind: "memory" },
    {
      id: "demo-global-explicit-startup",
      origin: "global",
      activation: { onStartup: true },
    },
    {
      id: "source-external-startup",
      enabledByDefault: true,
      activation: { onStartup: true },
      channels: ["source-external-channel"],
      providers: ["source-external-provider"],
      packageManifest: { build: { bundledDist: false } },
    },
    {
      id: "external-config-startup",
      origin: "global",
      activation: {
        onStartup: false,
        onConfigPaths: ["plugins.entries.external-config-startup.config.autoStart"],
      },
    },
    {
      id: "external-hook-capability",
      origin: "global",
      activation: { onCapabilities: ["hook"] },
    },
    { id: "external-hook-policy", origin: "global" },
    {
      id: "external-trusted-policy",
      origin: "global",
      contracts: { trustedToolPolicies: ["workflow-budget"] },
    },
    {
      id: "lossless-claw",
      kind: "context-engine",
      origin: "installed" as PluginManifestRecord["origin"],
    },
    {
      id: "qa-lab",
      activation: { onStartup: false },
      contracts: { workerProviders: ["static-ssh"] },
    },
    {
      id: "external-worker-provider",
      origin: "global",
      contracts: { workerProviders: ["external-ssh"] },
    },
    {
      id: "storage-fixture",
      activation: { onStartup: false },
      contracts: { storageProviders: ["archive-objects"] },
    },
  ] satisfies Array<Pick<PluginManifestRecord, "id"> & Partial<PluginManifestRecord>>;

  return {
    plugins: plugins.map(withManifestLoadPaths),
    diagnostics: [],
  };
}

function createManifestRegistryFixtureWithWorkspaceDemoChannel(): PluginManifestRegistry {
  const fixture = createManifestRegistryFixture();
  fixture.plugins.push(
    withManifestLoadPaths({
      id: "workspace-demo-channel-plugin",
      channels: ["demo-channel"],
      origin: "workspace",
    }),
  );
  return fixture;
}

function filterManifestRegistryForInstalledIndex(params: {
  pluginIds?: readonly string[];
}): PluginManifestRegistry {
  const registry = loadPluginManifestRegistryCore() as PluginManifestRegistry;
  const pluginIdSet = params.pluginIds?.length ? new Set(params.pluginIds) : null;
  return {
    ...registry,
    plugins: pluginIdSet
      ? registry.plugins.filter((plugin) => pluginIdSet.has(plugin.id))
      : registry.plugins,
  };
}

function useManifestRegistryFixture(
  registry: PluginManifestRegistry = createManifestRegistryFixture(),
) {
  const index = createInstalledPluginIndexFixture(registry);
  loadPluginManifestRegistryCore.mockReset().mockReturnValue(registry);
  loadPluginManifestRegistryForPluginRegistry
    .mockReset()
    .mockImplementation(() => loadPluginManifestRegistryCore());
  loadPluginRegistrySnapshot.mockReset().mockReturnValue(index);
  resolveConfigWidePluginManifestRegistry.mockReset().mockReturnValue(registry);
  return { registry, index };
}

function expectStartupPluginIds(params: {
  config: OpenClawConfig;
  activationSourceConfig?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  workerProviderIds?: readonly string[];
  preparedAuthProviderIds?: ReadonlySet<string>;
  expected: readonly string[];
}) {
  const { expected, ...options } = params;
  const manifestRegistry = loadPluginManifestRegistryCore() as PluginManifestRegistry;
  expect(
    resolveGatewayStartupPluginPlanFromRegistry({
      ...options,
      env: params.env ?? {},
      index: createInstalledPluginIndexFixture(manifestRegistry),
      manifestRegistry,
    }).pluginIds,
  ).toEqual(expected);
}

function resolveStartupMetadataScope(
  config: OpenClawConfig,
  index = createInstalledPluginIndexFixture(loadPluginManifestRegistryCore()),
) {
  return resolveGatewayStartupMetadataPluginIds({ config, env: {}, index });
}

function modelDefaults(modelId: string) {
  return { defaults: { model: { primary: modelId }, models: { [modelId]: {} } } };
}

function pluginsWithoutChannels(plugins: NonNullable<OpenClawConfig["plugins"]>): OpenClawConfig {
  return { channels: {}, plugins };
}

function enabledChannel(id: string, plugins?: OpenClawConfig["plugins"]): OpenClawConfig {
  return { channels: { [id]: { enabled: true } }, ...(plugins ? { plugins } : {}) };
}

function demoChannel(plugins: NonNullable<OpenClawConfig["plugins"]>): OpenClawConfig {
  return { channels: { "demo-channel": { token: "configured" } }, plugins };
}

function demoProviderConfig(entry: { enabled: boolean }): OpenClawConfig {
  return {
    models: {
      providers: {
        "demo-provider": {
          baseUrl: "https://example.com",
          models: [],
          agentRuntime: { id: "demo-cli" },
        },
      },
    },
    plugins: { entries: { "demo-provider-plugin": entry } },
  };
}

function mockChannelPresence(source: "env" | "config", fallback: string[]) {
  listPotentialConfiguredChannelIds.mockReset().mockImplementation((config: OpenClawConfig) => {
    if (Object.hasOwn(config, "channels")) {
      return Object.keys(config.channels ?? {});
    }
    return [...fallback];
  });
  listPotentialConfiguredChannelPresenceSignals
    .mockReset()
    .mockImplementation((config: OpenClawConfig) =>
      listPotentialConfiguredChannelIds(config).map((channelId: string) => ({ channelId, source })),
    );
}

describe("resolveGatewayStartupPluginPlanFromRegistry", () => {
  beforeEach(() => {
    mockChannelPresence("env", ["demo-channel"]);
    useManifestRegistryFixture();
    loadPluginManifestRegistryForInstalledIndex
      .mockReset()
      .mockImplementation(filterManifestRegistryForInstalledIndex);
  });

  it.each([
    [
      "includes bundled model providers selected by agent defaults at startup",
      { agents: modelDefaults("amazon-bedrock/us.anthropic.claude-sonnet-4-5-20250929-v1:0") },
      ["demo-channel", "browser", "amazon-bedrock", "memory-core"],
    ],
    [
      "includes bundled model providers selected only as agent fallbacks at startup",
      {
        agents: {
          defaults: {
            model: { fallbacks: ["amazon-bedrock/us.anthropic.claude-sonnet-4-5-20250929-v1:0"] },
          },
        },
      } as OpenClawConfig,
      ["demo-channel", "browser", "amazon-bedrock", "memory-core"],
    ],
    [
      "honors explicit plugin disablement for selected model providers",
      {
        agents: {
          defaults: {
            model: { primary: "amazon-bedrock/us.anthropic.claude-sonnet-4-5-20250929-v1:0" },
          },
        },
        plugins: { entries: { "amazon-bedrock": { enabled: false } } },
      } as OpenClawConfig,
      ["demo-channel", "browser", "memory-core"],
    ],
    [
      "includes Codex when an OpenAI agent model uses the implicit runtime default",
      { agents: modelDefaults("openai/gpt-5.5") },
      ["demo-channel", "browser", "openai", "codex", "memory-core"],
    ],
    [
      "includes Codex when OpenAI is a selectable default agent model",
      {
        agents: {
          defaults: {
            model: { primary: "anthropic/claude-sonnet-4-6" },
            models: { "openai/gpt-5.5": {} },
          },
        },
      } as OpenClawConfig,
      ["demo-channel", "browser", "anthropic", "openai", "codex", "memory-core"],
    ],
    [
      "does not include Codex when an OpenAI model is manually pinned to OpenClaw",
      {
        agents: {
          defaults: {
            model: { primary: "openai/gpt-5.5" },
            models: { "openai/gpt-5.5": { agentRuntime: { id: "openclaw" } } },
          },
        },
      } as OpenClawConfig,
      ["demo-channel", "browser", "openai", "memory-core"],
    ],
    [
      "includes required CLI backend owner plugins for provider runtime policy",
      demoProviderConfig({ enabled: true }),
      ["demo-channel", "browser", "demo-provider-plugin", "memory-core"],
    ],
    [
      "includes required CLI backend owner plugins for model runtime policy",
      {
        agents: {
          defaults: {
            models: { "anthropic/claude-opus-4-6": { agentRuntime: { id: "claude-cli" } } },
          },
        },
      } as OpenClawConfig,
      ["demo-channel", "browser", "anthropic", "memory-core"],
    ],
    [
      "does not include required CLI backend owner plugins when they are explicitly disabled",
      demoProviderConfig({ enabled: false }),
      ["demo-channel", "browser", "memory-core"],
    ],
    [
      "ignores memory embedding fallbacks when primary provider is fts-only",
      {
        channels: {},
        memory: { search: { provider: "none", fallback: "openai" } },
        agents: { defaults: {} },
      } as OpenClawConfig,
      ["browser", "memory-core"],
    ],
    [
      "includes only configured channel plugins at idle startup",
      {
        plugins: { entries: { "voice-call": { enabled: true } } },
        agents: modelDefaults("demo-cli/demo-model"),
      },
      ["demo-channel", "browser", "voice-call", "memory-core"],
    ],
    [
      "activates the sole Talk speech provider from its capability alias",
      { channels: {}, talk: { providers: { edge: {} } } } as OpenClawConfig,
      ["browser", "microsoft", "memory-core"],
    ],
    [
      "activates the selected Talk realtime capability alias",
      { channels: {}, talk: { realtime: { provider: "grok-voice" } } } as OpenClawConfig,
      ["browser", "xai", "memory-core"],
    ],
    [
      "includes bundled speech providers configured by provider block",
      {
        channels: {},
        tts: { providers: { "tts-local-cli": { command: "say" } } },
      } as OpenClawConfig,
      ["browser", "tts-local-cli", "memory-core"],
    ],
    [
      "maps legacy edge TTS selection to the Microsoft speech plugin",
      {
        channels: {},
        tts: { provider: "edge" },
      } as OpenClawConfig,
      ["browser", "microsoft", "memory-core"],
    ],
    [
      "includes explicitly enabled external speech providers at startup",
      {
        channels: {},
        tts: { provider: "gradium" },
        plugins: { entries: { gradium: { enabled: true } } },
      } as OpenClawConfig,
      ["browser", "gradium", "memory-core"],
    ],
    [
      "includes account-inherited active persona speech providers at startup",
      {
        channels: { "demo-channel": { accounts: { primary: { tts: { persona: "narrator" } } } } },
        tts: {
          personas: {
            narrator: {
              label: "Narrator",
              provider: "microsoft",
            },
          },
        },
      } as OpenClawConfig,
      ["demo-channel", "browser", "microsoft", "memory-core"],
    ],
    [
      "honors disabled speech provider config blocks at startup",
      {
        channels: {},
        tts: {
          provider: "microsoft",
          providers: { microsoft: { enabled: false } },
        },
      } as OpenClawConfig,
      ["browser", "memory-core"],
    ],
    [
      "includes bundled generation providers configured by media defaults at startup",
      {
        channels: {},
        agents: {
          defaults: {
            mediaModels: {
              image: {
                primary: "openai/gpt-image-2",
                fallbacks: ["google/gemini-3-pro-image-preview"],
              },
              video: { primary: "google/veo-3.1-fast-generate-preview" },
              music: { primary: "google/lyria-3-clip-preview" },
            },
          },
        },
      } as OpenClawConfig,
      ["browser", "openai", "google", "memory-core"],
    ],
    [
      "includes bundled voice providers configured by voice defaults at startup",
      {
        channels: {},
        agents: {
          defaults: {
            voiceModel: {
              primary: "openai/gpt-4o-mini-tts",
              fallbacks: ["google/gemini-live-2.5-flash-preview"],
            },
          },
        },
      } as OpenClawConfig,
      ["browser", "openai", "google", "memory-core"],
    ],
    [
      "includes the api-owner plugin for a custom models.providers memory embedding fallback at startup",
      {
        channels: {},
        memory: { search: { provider: "openai", fallback: "ollama-5080" } },

        models: {
          providers: {
            "ollama-5080": {
              api: "ollama",
              baseUrl: "http://gpu-box.local:11435",
              models: [],
            },
          },
        },
      } as OpenClawConfig,
      ["browser", "openai", "ollama", "memory-core"],
    ],
    [
      "does not load plugin owners for custom providers backed by core generic embeddings",
      {
        channels: {},
        memory: { search: { provider: "tenant-embeddings" } },

        models: {
          providers: {
            "tenant-embeddings": {
              api: "openai-responses",
              baseUrl: "http://127.0.0.1:11434/v1",
              models: [],
            },
          },
        },
      } as OpenClawConfig,
      ["browser", "memory-core"],
    ],
    [
      "includes the llama.cpp provider for configured local memory embeddings",
      {
        channels: {},
        memory: { search: { provider: "local", fallback: "auto" } },
      } as OpenClawConfig,
      ["browser", "llama-cpp", "memory-core"],
    ],
    [
      "includes the inherited default provider when a per-agent override re-enables memory search",
      {
        channels: {},
        memory: { search: { enabled: false, provider: "openai", fallback: "ollama" } },

        agents: {
          defaults: {},
          entries: { researcher: { memory: { search: { enabled: true } } } },
        },
      } as OpenClawConfig,
      ["browser", "openai", "ollama", "memory-core"],
    ],
    [
      "includes default memory embedding providers for unlisted agents even when listed agents override memory search",
      {
        channels: {},
        memory: { search: { provider: "openai" } },

        agents: {
          defaults: {},
          entries: {
            muted: { memory: { search: { enabled: false } } },
            researcher: { memory: { search: { provider: "ollama" } } },
          },
        },
      } as OpenClawConfig,
      ["browser", "openai", "ollama", "memory-core"],
    ],
    [
      "honors disabled web search when selecting startup providers",
      {
        channels: {},
        tools: { web: { search: { enabled: false, provider: "brave" } } },
        plugins: { allow: ["brave"], entries: { brave: { enabled: true } } },
      },
      [],
    ],
    [
      "includes explicitly enabled external channel plugins without channel config",
      pluginsWithoutChannels({ entries: { "external-env-channel-plugin": { enabled: true } } }),
      ["browser", "external-env-channel-plugin", "memory-core"],
    ],
    [
      "starts source-discovered external plugins selected through the allowlist",
      pluginsWithoutChannels({ allow: ["source-external-startup"] }),
      ["source-external-startup"],
    ],
    [
      "loads explicit hook-capability plugins at startup",
      pluginsWithoutChannels({
        allow: ["external-hook-capability"],
        slots: { memory: "none" },
        entries: { "external-hook-capability": { enabled: true } },
      }),
      ["external-hook-capability"],
    ],
    [
      "keeps hook-policy plugins behind restrictive allowlists",
      {
        channels: {},
        plugins: {
          allow: ["browser"],
          slots: { memory: "none" },
          entries: {
            browser: { enabled: false },
            "external-hook-policy": { hooks: { allowPromptModification: true } },
          },
        },
      },
      [],
    ],
    [
      "lets bundled root config activation paths bypass restrictive allowlists",
      {
        browser: { enabled: true },
        channels: {},
        plugins: { allow: ["telegram"] },
      },
      ["browser"],
    ],
    [
      "does not bypass restrictive allowlists for disabled root config activation paths",
      {
        browser: { enabled: false },
        channels: {},
        plugins: { allow: ["telegram"] },
      },
      [],
    ],
    [
      "only loads the selected engine under a restrictive memory allowlist",
      pluginsWithoutChannels({
        allow: ["browser", "memory-lancedb"],
        slots: { memory: "memory-lancedb" },
        entries: {
          "memory-lancedb": { enabled: true },
        },
      }),
      ["browser", "memory-lancedb"],
    ],
    [
      "keeps a denied non-selected memory engine out of startup",
      pluginsWithoutChannels({
        allow: ["browser", "memory-lancedb"],
        deny: ["memory-core"],
        slots: { memory: "memory-lancedb" },
        entries: {
          "memory-lancedb": { enabled: true },
        },
      }),
      ["browser", "memory-lancedb"],
    ],
    [
      "includes the selected context-engine slot plugin in startup scope even without activation.onStartup (#76576)",
      {
        plugins: {
          slots: { contextEngine: "lossless-claw" },
          entries: { "lossless-claw": { enabled: true } },
        },
      },
      ["demo-channel", "browser", "memory-core", "lossless-claw"],
    ],
    [
      "does not include required agent harness owner plugins when they are explicitly disabled",
      {
        agents: { defaults: { models: { "openai/gpt-5.5": { agentRuntime: { id: "codex" } } } } },
        plugins: { entries: { codex: { enabled: false } } },
      } as OpenClawConfig,
      ["demo-channel", "browser", "openai", "memory-core"],
    ],
  ] satisfies Array<[string, OpenClawConfig, string[]]>)("%s", (_name, config, expected) => {
    expectStartupPluginIds({ config, expected });
  });

  it("matches explicitly disabled channel ids case-insensitively", () => {
    const registry = createManifestRegistryFixture();
    useManifestRegistryFixture({
      ...registry,
      plugins: registry.plugins.map((plugin) =>
        plugin.id === "external-env-channel-plugin"
          ? Object.assign({}, plugin, { channels: ["External-Env-Channel"] })
          : plugin,
      ),
    });

    expectStartupPluginIds({
      config: {
        channels: { "external-env-channel": { enabled: false } },
        plugins: { entries: { "external-env-channel-plugin": { enabled: true } } },
      } as OpenClawConfig,
      expected: ["browser", "memory-core"],
    });
  });

  it("starts a renamed external channel after its bundled owner is removed", () => {
    const registry = createManifestRegistryFixture();
    registry.plugins.push(
      withManifestLoadPaths({
        id: "openclaw-qqbot",
        channels: ["qqbot"],
        channelConfigs: {
          qqbot: {
            schema: { type: "object" },
            preferOver: ["qqbot"],
          },
        },
        origin: "global",
        enabledByDefault: undefined,
      }),
    );
    const index = createInstalledPluginIndexFixture(registry);
    const sourceConfig = {
      channels: { qqbot: { appId: "app", clientSecret: "secret" } },
      plugins: { entries: { "openclaw-qqbot": { enabled: true } } },
    } as OpenClawConfig;
    const runtimeConfig = applyPluginAutoEnable({
      config: sourceConfig,
      env: {},
      manifestRegistry: registry,
    }).config;

    expect(runtimeConfig.plugins?.entries?.qqbot).toBeUndefined();
    expect(
      resolveGatewayStartupPluginPlanFromRegistry({
        config: runtimeConfig,
        activationSourceConfig: sourceConfig,
        env: {},
        index,
        manifestRegistry: registry,
      }).pluginIds,
    ).toContain("openclaw-qqbot");
  });

  it("keeps an auto-enabled worker provider in a restrictive reload plan", () => {
    const authoredConfig = {
      channels: {},
      cloudWorkers: { profiles: { development: { provider: "static-ssh" } } },
      plugins: { allow: ["browser"] },
    } as OpenClawConfig;
    const effectiveConfig = applyPluginAutoEnable({
      config: authoredConfig,
      env: {},
      manifestRegistry: createManifestRegistryFixture(),
    }).config;

    expectStartupPluginIds({
      config: effectiveConfig,
      activationSourceConfig: authoredConfig,
      expected: ["browser", "qa-lab"],
    });
  });

  it("keeps a configured storage provider in restrictive startup and metadata plans", () => {
    const authoredConfig: OpenClawConfig = {
      channels: {},
      storage: {
        locations: { archive: { provider: "archive-objects", settings: {}, encryption: "none" } },
      },
      plugins: { allow: ["browser"], slots: { memory: "none" } },
    };
    const registry = createManifestRegistryFixture();
    const effectiveConfig = applyPluginAutoEnable({
      config: authoredConfig,
      env: {},
      manifestRegistry: registry,
    }).config;
    expectStartupPluginIds({
      config: effectiveConfig,
      activationSourceConfig: authoredConfig,
      expected: ["browser", "storage-fixture"],
    });
    expect(
      resolveGatewayStartupMetadataPluginIds({
        config: effectiveConfig,
        activationSourceConfig: authoredConfig,
        env: {},
        index: createInstalledPluginIndexFixture(registry),
      }),
    ).toEqual(["browser", "storage-fixture"]);
  });

  it("keeps durable external worker-provider owners behind explicit enablement", () => {
    expectStartupPluginIds({
      config: { channels: {} } as OpenClawConfig,
      workerProviderIds: ["external-ssh"],
      expected: ["browser", "memory-core"],
    });
    expectStartupPluginIds({
      config: pluginsWithoutChannels({
        entries: { "external-worker-provider": { enabled: true } },
      }),
      workerProviderIds: ["external-ssh"],
      expected: ["browser", "memory-core", "external-worker-provider"],
    });
  });

  it("keeps durable worker-provider owners behind disable and allowlist gates", () => {
    expectStartupPluginIds({
      config: pluginsWithoutChannels({ enabled: false }),
      workerProviderIds: ["static-ssh"],
      expected: [],
    });
    expectStartupPluginIds({
      config: pluginsWithoutChannels({ entries: { "qa-lab": { enabled: false } } }),
      workerProviderIds: ["static-ssh"],
      expected: ["browser", "memory-core"],
    });
    expectStartupPluginIds({
      config: pluginsWithoutChannels({ deny: ["qa-lab"] }),
      workerProviderIds: ["static-ssh"],
      expected: ["browser", "memory-core"],
    });
    expectStartupPluginIds({
      config: pluginsWithoutChannels({ allow: ["browser"] }),
      workerProviderIds: ["static-ssh"],
      expected: ["browser"],
    });
  });

  it("keeps effective-only bundled sidecars behind restrictive allowlists", () => {
    const rawConfig = { plugins: { allow: ["browser"] } };
    const effectiveConfig = {
      ...rawConfig,
      plugins: {
        allow: ["browser"],
        entries: {
          "voice-call": { enabled: true },
          "memory-core": { enabled: true },
        },
      },
    } as OpenClawConfig;

    expectStartupPluginIds({
      config: effectiveConfig,
      activationSourceConfig: rawConfig,
      expected: ["browser"],
    });
  });

  it("includes auto-enabled external web search providers at startup", () => {
    const rawConfig = {
      channels: {},
      tools: {
        web: {
          search: {
            enabled: true,
            provider: "brave",
          },
        },
      },
      plugins: { allow: ["browser"] },
    } as OpenClawConfig;
    const effectiveConfig = {
      ...rawConfig,
      plugins: {
        allow: ["browser", "brave"],
        entries: { brave: { enabled: true } },
      },
    } as OpenClawConfig;

    expectStartupPluginIds({
      config: effectiveConfig,
      activationSourceConfig: rawConfig,
      expected: ["browser", "brave"],
    });
  });

  it.each([
    [
      "starts explicitly enabled search owners for auto-detection",
      undefined,
      ["browser", "brave", "memory-core"],
    ],
    ["keeps search owners lazy behind a pinned provider", "tavily", ["browser", "memory-core"]],
    ["keeps search owners lazy while web search is disabled", false, ["browser", "memory-core"]],
  ] as const)("%s", (_name, search, expected) => {
    expectStartupPluginIds({
      config: {
        channels: {},
        ...(search === undefined
          ? {}
          : {
              tools: {
                web: { search: search === false ? { enabled: false } : { provider: search } },
              },
            }),
        plugins: { entries: { brave: { enabled: true } } },
      } as OpenClawConfig,
      expected,
    });
  });

  it("keeps default-enabled search owners lazy for auto-detection", () => {
    expectStartupPluginIds({
      config: { channels: {} } as OpenClawConfig,
      expected: ["browser", "memory-core"],
    });
  });

  it("does not let runtime-default plugin entries bypass the authored startup allowlist", () => {
    const activationSourceConfig = {
      channels: {},
      plugins: {
        allow: ["bench-plugin"],
        entries: { browser: { enabled: false } },
      },
    } as OpenClawConfig;
    const runtimeConfig = {
      ...activationSourceConfig,
      plugins: {
        ...activationSourceConfig.plugins,
        entries: {
          ...activationSourceConfig.plugins?.entries,
        },
      },
    } as OpenClawConfig;

    expectStartupPluginIds({
      config: runtimeConfig,
      activationSourceConfig,
      expected: [],
    });
  });

  it("loads available tool owners at Gateway startup and skips unavailable manifest-gated tool owners", () => {
    useManifestRegistryFixture({
      diagnostics: [],
      plugins: [
        withManifestLoadPaths({
          id: "bundled-tool-owner",
          enabledByDefault: true,
          contracts: { tools: ["bundled_tool"] },
        }),
        withManifestLoadPaths({
          id: "external-tool-owner",
          origin: "global",
          contracts: { tools: ["external_tool"] },
        }),
        withManifestLoadPaths({
          id: "gated-tool-owner",
          enabledByDefault: true,
          contracts: { tools: ["gated_tool"] },
          toolMetadata: {
            gated_tool: {
              configSignals: [
                {
                  rootPath: "models.providers.gated",
                  required: ["baseUrl"],
                },
              ],
            },
          },
        }),
        withManifestLoadPaths({
          id: "auth-tool-owner",
          enabledByDefault: true,
          contracts: { tools: ["auth_tool"] },
          toolMetadata: {
            auth_tool: {
              authSignals: [{ provider: "auth-provider" }],
            },
          },
        }),
        withManifestLoadPaths({
          id: "auth-provider-plugin",
          enabledByDefault: true,
          setup: {
            providers: [{ id: "auth-provider", envVars: ["AUTH_PROVIDER_API_KEY"] }],
          },
        }),
        withManifestLoadPaths({
          id: "middleware-owner",
          enabledByDefault: true,
          contracts: { agentToolResultMiddleware: ["openclaw"] },
        }),
      ],
    });

    expectStartupPluginIds({
      config: pluginsWithoutChannels({ slots: { memory: "none" } }),
      preparedAuthProviderIds: new Set(),
      expected: ["bundled-tool-owner", "middleware-owner"],
    });
    expectStartupPluginIds({
      config: pluginsWithoutChannels({ slots: { memory: "none" } }),
      preparedAuthProviderIds: new Set(["auth-provider"]),
      expected: ["bundled-tool-owner", "auth-tool-owner", "middleware-owner"],
    });
    expectStartupPluginIds({
      config: pluginsWithoutChannels({ slots: { memory: "none" } }),
      env: { AUTH_PROVIDER_API_KEY: "synthetic-env-key" },
      preparedAuthProviderIds: new Set(),
      expected: ["bundled-tool-owner", "auth-tool-owner", "middleware-owner"],
    });
    expectStartupPluginIds({
      config: {
        ...pluginsWithoutChannels({ slots: { memory: "none" } }),
        models: {
          providers: {
            "auth-provider": {
              baseUrl: "http://localhost:8080/openai/v1",
              api: "openai-completions",
              auth: "none",
              models: [],
            },
          },
        },
      },
      preparedAuthProviderIds: new Set(),
      expected: ["bundled-tool-owner", "auth-tool-owner", "middleware-owner"],
    });
    expectStartupPluginIds({
      config: pluginsWithoutChannels({ slots: { memory: "none" } }),
      expected: ["bundled-tool-owner", "auth-tool-owner", "middleware-owner"],
    });
    expectStartupPluginIds({
      config: {
        ...pluginsWithoutChannels({ slots: { memory: "none" } }),
        auth: {
          profiles: {
            "auth-provider:default": { provider: "auth-provider", mode: "oauth" },
          },
        },
        models: {
          providers: {
            gated: { baseUrl: "http://127.0.0.1:8080/v1", models: [] },
          },
        },
      },
      preparedAuthProviderIds: new Set(),
      expected: ["bundled-tool-owner", "gated-tool-owner", "auth-tool-owner", "middleware-owner"],
    });
    expectStartupPluginIds({
      config: pluginsWithoutChannels({
        allow: ["external-tool-owner"],
        slots: { memory: "none" },
        entries: { "external-tool-owner": { enabled: true } },
      }),
      expected: ["external-tool-owner"],
    });
  });

  it("loads startup-lazy external plugins from config only when explicitly enabled", () => {
    expectStartupPluginIds({
      config: pluginsWithoutChannels({
        slots: { memory: "none" },
        entries: {
          "external-config-startup": {
            enabled: true,
            config: { autoStart: { enabled: true } },
          },
        },
      }),
      expected: ["browser", "external-config-startup"],
    });

    expectStartupPluginIds({
      config: pluginsWithoutChannels({
        slots: { memory: "none" },
        entries: { "external-config-startup": { config: { autoStart: { enabled: true } } } },
      }),
      expected: ["browser"],
    });
  });

  it("does not let effective config broaden authored external config-path activation", () => {
    const activationSourceConfig = pluginsWithoutChannels({
      allow: ["browser"],
      slots: { memory: "none" },
      entries: {
        "external-config-startup": {
          enabled: true,
          config: { autoStart: { enabled: true } },
        },
      },
    });
    const runtimeConfig = {
      ...activationSourceConfig,
      plugins: {
        ...activationSourceConfig.plugins,
        allow: ["browser", "external-config-startup"],
      },
    } as OpenClawConfig;

    expectStartupPluginIds({
      config: runtimeConfig,
      activationSourceConfig,
      expected: ["browser"],
    });
  });

  it.each([
    ["conversation access", { allowConversationAccess: true }],
    ["prompt injection", { allowPromptModification: true }],
  ] as const)("loads hook-policy plugins with only %s enabled", (_name, hooks) => {
    expectStartupPluginIds({
      config: pluginsWithoutChannels({
        slots: { memory: "none" },
        entries: {
          browser: { enabled: false },
          "external-hook-policy": {
            hooks,
          },
        },
      }),
      expected: ["external-hook-policy"],
    });
  });

  it("does not let effective-only hook policy bypass the authored startup allowlist", () => {
    const activationSourceConfig = pluginsWithoutChannels({
      allow: ["browser"],
      slots: { memory: "none" },
      entries: { browser: { enabled: false } },
    });
    const runtimeConfig = pluginsWithoutChannels({
      allow: ["browser", "external-hook-policy"],
      slots: { memory: "none" },
      entries: {
        browser: { enabled: false },
        "external-hook-policy": { hooks: { allowPromptModification: true } },
      },
    });

    expectStartupPluginIds({
      config: runtimeConfig,
      activationSourceConfig,
      expected: [],
    });
  });

  it("does not let weak channel presence start untrusted workspace channel owners", () => {
    useManifestRegistryFixture(createManifestRegistryFixtureWithWorkspaceDemoChannel());
    listPotentialConfiguredChannelIds.mockReturnValue(["demo-channel"]);
    listPotentialConfiguredChannelPresenceSignals.mockReturnValue([
      { channelId: "demo-channel", source: "env" },
    ]);

    const config = {} as OpenClawConfig;

    expectStartupPluginIds({
      config,
      env: { DEMO_CHANNEL_ANYTHING: "1" },
      expected: ["demo-channel", "browser", "memory-core"],
    });
  });

  it("recomputes shared config facts when a metadata scope resolves again", () => {
    const config: OpenClawConfig = {
      agents: { defaults: { model: "gpt-5.4@work" } },
      channels: {},
      plugins: { allow: ["browser"], slots: { memory: "none" } },
    };
    const index = createInstalledPluginIndexFixture(createManifestRegistryFixture());
    const scope = createGatewayStartupMetadataPluginIdScope({
      config,
      activationSourceConfig: config,
      env: {},
    });

    expect(scope.resolve({ index })).toEqual(["browser", "openai"]);
    config.agents = { defaults: { model: "anthropic/claude-test" } };
    expect(scope.resolve({ index })).toEqual(["anthropic", "browser"]);
    config.plugins = { ...config.plugins, deny: ["anthropic"] };
    expect(scope.resolve({ index })).toEqual(["browser"]);
  });

  it("preserves both config roles and their exclusions in metadata scopes", () => {
    const config: OpenClawConfig = {
      agents: { defaults: { model: "openai/gpt-test" } },
      channels: { "demo-other-channel": { token: "configured" } },
      plugins: { allow: ["browser"], deny: ["qa-lab"], slots: { memory: "none" } },
    };
    const activationSourceConfig: OpenClawConfig = {
      channels: { "demo-channel": { token: "configured" } },
      cloudWorkers: { profiles: { development: { provider: "static-ssh" } } },
      plugins: {
        allow: ["demo-channel"],
        entries: { openai: { enabled: false } },
        slots: { memory: "none" },
      },
    };

    expect(
      resolveGatewayStartupMetadataPluginIds({
        config,
        activationSourceConfig,
        env: {},
        index: createInstalledPluginIndexFixture(createManifestRegistryFixture()),
      }),
    ).toEqual(["browser", "demo-channel", "demo-other-channel"]);
  });

  it.each([
    {
      name: "keeps config-path activation owners in restrictive startup metadata scopes",
      config: {
        browser: { enabled: true },
        channels: {},
        plugins: {
          allow: ["openai"],
          slots: { memory: "none" },
        },
      } as OpenClawConfig,
      expected: ["browser", "openai"],
    },
    {
      name: "keeps configured memory embedding providers in restrictive startup metadata scopes",
      config: {
        memory: { search: { provider: "openai", fallback: "ollama" } },

        channels: {},
        plugins: {
          allow: ["browser", "memory-core"],
          slots: { memory: "memory-core" },
        },
      } as OpenClawConfig,
      expected: ["browser", "memory-core", "ollama", "openai"],
    },
    {
      name: "does not scope metadata manifests when bundled discovery compat can widen allowlists",
      config: {
        plugins: {
          allow: ["browser"],
          bundledDiscovery: "compat",
        },
      } as OpenClawConfig,
      expected: undefined,
    },
    {
      name: "falls back to unscoped metadata when a configured provider cannot be mapped before manifests",
      config: {
        agents: { defaults: { mediaModels: { image: { primary: "unknown-provider/model" } } } },
        plugins: { allow: ["browser"] },
      } as OpenClawConfig,
      expected: undefined,
    },
    {
      name: "limits startup metadata to the selected memory engine",
      config: {
        channels: {},
        plugins: {
          allow: ["browser", "memory-lancedb"],
          slots: { memory: "memory-lancedb" },
          entries: {
            "memory-lancedb": { enabled: true },
          },
        },
      } as OpenClawConfig,
      expected: ["browser", "memory-lancedb"],
    },
  ] satisfies Array<{ name: string; config: OpenClawConfig; expected: string[] | undefined }>)(
    "$name",
    ({ config, expected }) => {
      expect(resolveStartupMetadataScope(config)).toEqual(expected);
    },
  );

  it("does not use unsafe installed-index model support patterns for startup scopes", () => {
    const registry = {
      plugins: [
        ...createManifestRegistryFixture().plugins,
        withManifestLoadPaths({
          id: "unsafe-model-support",
          enabledByDefault: true,
          modelSupport: { modelPatterns: ["^(a+)+$"] },
        }),
      ],
      diagnostics: [],
    };
    const index = createInstalledPluginIndexFixture(registry);

    expect(
      resolveStartupMetadataScope(
        {
          agents: { defaults: { model: "aaaaaaaaaaaaaaaaaaaaaaaa!" } },
          channels: {},
          plugins: {
            allow: ["browser"],
            slots: { memory: "none" },
          },
        } as OpenClawConfig,
        index,
      ),
    ).toBeUndefined();
  });

  it("falls back to unscoped metadata for legacy indexes without config-path activation metadata", () => {
    const index = createInstalledPluginIndexFixture(loadPluginManifestRegistryCore());
    const browser = index.plugins.find((plugin) => plugin.pluginId === "browser");
    if (!browser) {
      throw new Error("Expected browser plugin fixture");
    }
    delete browser.startup.configPaths;
    browser.compat = ["activation-config-path-hint"];

    expect(
      resolveStartupMetadataScope(
        {
          browser: { enabled: true },
          channels: {},
          plugins: { allow: ["openai"] },
        } as OpenClawConfig,
        index,
      ),
    ).toBeUndefined();
  });

  it("does not treat persisted auth alone as gateway startup intent", () => {
    listPotentialConfiguredChannelIds.mockImplementation(
      (
        configForTest: OpenClawConfig,
        _env: NodeJS.ProcessEnv,
        options?: { includePersistedAuthState?: boolean },
      ) => (options?.includePersistedAuthState === false ? [] : ["demo-channel"]),
    );
    listPotentialConfiguredChannelPresenceSignals.mockImplementation(
      (
        _configForTest: OpenClawConfig,
        _env: NodeJS.ProcessEnv,
        options?: { includePersistedAuthState?: boolean },
      ) =>
        options?.includePersistedAuthState === false
          ? []
          : [{ channelId: "demo-channel", source: "persisted-auth" }],
    );

    expectStartupPluginIds({
      config: {} as OpenClawConfig,
      env: { OPENCLAW_STATE_DIR: "/tmp/openclaw-with-persisted-demo-channel" },
      expected: ["browser", "memory-core"],
    });
  });

  it("replans activation from the supplied inventory", () => {
    const { index } = useManifestRegistryFixture({
      plugins: [
        withManifestLoadPaths({
          id: "startup-owner",
          enabledByDefault: true,
          activation: { onStartup: true },
        }),
      ],
      diagnostics: [],
    });
    const startupConfig: OpenClawConfig = {
      channels: {},
      plugins: { enabled: false, slots: { memory: "none" } },
    };
    const metadataSnapshot = loadPluginMetadataSnapshot({
      config: startupConfig,
      env: {},
      workspaceDir: "/workspace/startup",
      index,
    });
    loadPluginManifestRegistryForInstalledIndex.mockClear();
    loadPluginRegistrySnapshot.mockClear();

    for (const [config, expected] of [
      [startupConfig, []],
      [{ channels: {}, plugins: { slots: { memory: "none" } } }, ["startup-owner"]],
      [{ channels: {}, plugins: { deny: ["startup-owner"] } }, []],
    ] satisfies Array<[OpenClawConfig, string[]]>) {
      const result = loadGatewayStartupPluginPlanWithMetadata({
        config,
        env: {},
        workspaceDir: "/workspace/current-run",
        metadataSnapshot,
      });
      expect(result.metadataSnapshot).toBe(metadataSnapshot);
      expect(result.plan.pluginIds).toEqual(expected);
    }
  });

  it("keeps explicitly trusted channel owners eligible in the startup plan", () => {
    const registry = createManifestRegistryFixtureWithWorkspaceDemoChannel();
    const index = createInstalledPluginIndexFixture(registry);

    const plan = resolveGatewayStartupPluginPlanFromRegistry({
      config: {
        channels: { "demo-channel": { token: "configured" } },
        plugins: { allow: ["workspace-demo-channel-plugin"] },
      } as OpenClawConfig,
      env: {},
      index,
      manifestRegistry: registry,
    });

    expect(plan.pluginIds).toContain("workspace-demo-channel-plugin");
  });
});

describe("resolveConfiguredChannelPluginIds", () => {
  beforeEach(() => {
    mockChannelPresence("config", []);
    useManifestRegistryFixture();
  });

  it.each([
    {
      name: "uses manifest activation channel ownership before falling back to direct channel lists",
      config: enabledChannel("activation-only-channel"),
      expected: ["activation-only-channel-plugin"],
    },
    {
      name: "keeps bundled activation owners behind restrictive allowlists",
      config: enabledChannel("activation-only-channel", { allow: ["browser"] }),
      expected: [],
    },
    {
      name: "keeps explicitly configured bundled channel owners under restrictive allowlists",
      config: demoChannel({ allow: ["browser"] }),
      env: {},
      expected: ["demo-channel"],
    },
    {
      name: "blocks bundled activation owners when plugins are globally disabled",
      config: enabledChannel("activation-only-channel", { enabled: false }),
      env: {},
      expected: [],
      skipDiscovery: true,
    },
    {
      name: "avoids discovery when the activation source disables plugins",
      config: demoChannel({ enabled: true }),
      activationSourceConfig: demoChannel({ enabled: false }),
      env: {},
      expected: [],
      skipDiscovery: true,
    },
    {
      name: "keeps effective disablement with an enabled activation source",
      config: demoChannel({ enabled: false }),
      activationSourceConfig: demoChannel({ enabled: true }),
      expected: [],
    },
    {
      name: "filters untrusted workspace activation owners from configured-channel runtime planning",
      config: enabledChannel("workspace-activation-channel"),
      expected: [],
    },
    {
      name: "keeps explicitly enabled global activation owners eligible for configured-channel runtime planning",
      config: enabledChannel("global-activation-channel", {
        entries: { "global-activation-channel-plugin": { enabled: true } },
      }),
      expected: ["global-activation-channel-plugin"],
    },
    {
      name: "does not treat auto-enabled non-bundled channel owners as explicitly trusted",
      config: enabledChannel("global-activation-channel", {
        entries: { "global-activation-channel-plugin": { enabled: true } },
      }),
      activationSourceConfig: enabledChannel("global-activation-channel"),
      expected: [],
    },
  ] satisfies Array<{
    name: string;
    config: OpenClawConfig;
    activationSourceConfig?: OpenClawConfig;
    env?: NodeJS.ProcessEnv;
    expected: string[];
    skipDiscovery?: boolean;
  }>)("$name", ({ config, activationSourceConfig, env, expected, skipDiscovery }) => {
    expect(
      resolveConfiguredChannelPluginIds({
        config,
        ...(activationSourceConfig ? { activationSourceConfig } : {}),
        workspaceDir: "/tmp",
        env: env ?? process.env,
      }),
    ).toStrictEqual(expected);
    if (skipDiscovery) {
      expect(listPotentialConfiguredChannelPresenceSignals).not.toHaveBeenCalled();
      expect(loadPluginManifestRegistryForPluginRegistry).not.toHaveBeenCalled();
    }
  });
});

describe("listConfiguredChannelIdsForReadOnlyScope", () => {
  beforeEach(() => {
    listPotentialConfiguredChannelIds.mockReset().mockReturnValue([]);
    listPotentialConfiguredChannelPresenceSignals.mockReset().mockReturnValue([]);
    hasMeaningfulChannelConfig.mockClear();
    useManifestRegistryFixture();
  });

  it.each<{
    name: string;
    channelId: string;
    config: OpenClawConfig;
    env: NodeJS.ProcessEnv;
    ambientEnvTriggers?: "suppress";
    expected: ReturnType<typeof resolveConfiguredChannelPresencePolicy>;
    matcher: "toEqual" | "toStrictEqual";
  }>([
    {
      name: "suppresses env-only presence when ambient triggers are disabled",
      channelId: "demo-channel",
      config: {},
      env: { DEMO_FAKE_TEST_TRIGGER: "present" },
      ambientEnvTriggers: "suppress",
      expected: [],
      matcher: "toStrictEqual",
    },
    {
      name: "retains mixed explicit-config and env presence under suppression",
      channelId: "demo-channel",
      config: { channels: { "demo-channel": { enabled: true } } } as OpenClawConfig,
      env: { DEMO_FAKE_TEST_TRIGGER: "present" },
      ambientEnvTriggers: "suppress",
      expected: [
        {
          channelId: "demo-channel",
          sources: ["env", "explicit-config"],
          effective: true,
          pluginIds: ["demo-channel"],
          blockedReasons: [],
        },
      ],
      matcher: "toEqual",
    },
    {
      name: "does not let namespace discovery bypass an incomplete trusted channel contract",
      channelId: "external-env-channel",
      config: { plugins: { allow: ["external-env-channel-plugin"] } },
      env: { EXTERNAL_ENV_CHANNEL_HOST: "irc.example.com" },
      expected: [],
      matcher: "toStrictEqual",
    },
    {
      name: "preserves explicit channel intent when ambient credentials are incomplete",
      channelId: "external-env-channel",
      config: {
        channels: { "external-env-channel": { token: "configured" } },
        plugins: { allow: ["external-env-channel-plugin"] },
      } as OpenClawConfig,
      env: { EXTERNAL_ENV_CHANNEL_HOST: "irc.example.com" },
      expected: [
        {
          channelId: "external-env-channel",
          sources: ["explicit-config"],
          effective: true,
          pluginIds: ["external-env-channel-plugin"],
          blockedReasons: [],
        },
      ],
      matcher: "toStrictEqual",
    },
  ])("$name", ({ channelId, config, env, ambientEnvTriggers, expected, matcher }) => {
    listPotentialConfiguredChannelPresenceSignals.mockReturnValue([{ channelId, source: "env" }]);
    expect(
      resolveConfiguredChannelPresencePolicy({
        config,
        env,
        ambientEnvTriggers,
        workspaceDir: "/tmp",
        includePersistedAuthState: false,
      }),
    )[matcher](expected);
  });

  it("keeps explicitly enabled bundled ambient channel triggers", () => {
    listPotentialConfiguredChannelPresenceSignals.mockReturnValue([
      { channelId: "demo-channel", source: "env" },
    ]);

    expect(
      listConfiguredChannelIdsForReadOnlyScope({
        config: { plugins: { entries: { "demo-channel": { enabled: true } } } } as OpenClawConfig,
        workspaceDir: "/tmp",
        env: { DEMO_FAKE_TEST_TRIGGER: "present" } as NodeJS.ProcessEnv,
        includePersistedAuthState: false,
      }),
    ).toEqual(["demo-channel"]);
  });

  it("requires every package manifest allOf env variable", () => {
    const config = { plugins: { allow: ["external-env-channel-plugin"] } } as OpenClawConfig;

    expect(
      listConfiguredChannelIdsForReadOnlyScope({
        config,
        workspaceDir: "/tmp",
        env: { EXTERNAL_ENV_CHANNEL_HOST: "irc.example.com" } as NodeJS.ProcessEnv,
        includePersistedAuthState: false,
      }),
    ).toStrictEqual([]);
    expect(
      listConfiguredChannelIdsForReadOnlyScope({
        config,
        workspaceDir: "/tmp",
        env: {
          EXTERNAL_ENV_CHANNEL_HOST: "irc.example.com",
          EXTERNAL_ENV_CHANNEL_NICK: "openclaw",
        } as NodeJS.ProcessEnv,
        includePersistedAuthState: false,
      }),
    ).toContain("external-env-channel");
  });

  it("evaluates the trusted installed Slack owner's credential contract", () => {
    listPotentialConfiguredChannelPresenceSignals.mockReturnValue([
      { channelId: "slack", source: "env" },
    ]);
    const slackRoot = fileURLToPath(new URL("../../extensions/slack/", import.meta.url));
    const record = {
      ...withManifestLoadPaths({
        id: "slack",
        origin: "global",
        channels: ["slack"],
        packageChannel: {
          id: "slack",
          configuredState: {
            env: { anyOf: ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"] },
            specifier: "./configured-state",
            exportName: "hasConfiguredSlackChannelState",
          },
        },
      }),
      rootDir: slackRoot,
    } satisfies PluginManifestRecord;
    const config = { plugins: { allow: ["slack"] } } as OpenClawConfig;

    expect(
      resolveConfiguredChannelPresencePolicy({
        config,
        env: { SLACK_BOT_TOKEN: "xoxb-test" },
        manifestRecords: [record],
        includePersistedAuthState: false,
      }),
    ).toStrictEqual([]);
    expect(
      resolveConfiguredChannelPresencePolicy({
        config,
        env: { SLACK_BOT_TOKEN: "xoxb-test", SLACK_APP_TOKEN: "xapp-test" },
        manifestRecords: [record],
        includePersistedAuthState: false,
      }),
    ).toStrictEqual([
      {
        channelId: "slack",
        sources: ["env", "manifest-env"],
        effective: true,
        pluginIds: ["slack"],
        blockedReasons: [],
      },
    ]);
  });

  it("lists explicit configured channels without ambient env triggers", () => {
    expect(
      listExplicitConfiguredChannelIdsForConfig({
        channels: {
          defaults: { model: "sonnet-4.6" },
          modelByChannel: { "demo-channel": { default: "openai/gpt-5.6-luna" } },
          " ": { token: "dummy" },
          "demo-channel": { token: "test-token" },
          " trimmed-channel ": { token: "test-token" },
          "demo-other-channel": { enabled: false },
        },
      } as OpenClawConfig),
    ).toEqual(["demo-channel", "trimmed-channel"]);
  });

  it("does not let disabled mixed-case channel config announce ambient matches", () => {
    listPotentialConfiguredChannelPresenceSignals.mockReturnValue([
      { channelId: "demo-channel", source: "env" },
    ]);

    expect(
      listConfiguredAnnounceChannelIdsForConfig({
        config: {
          channels: {
            "Demo-Channel": {
              enabled: false,
              token: "stale-token",
            },
          },
          plugins: { entries: { "demo-channel": { enabled: true } } },
        } as OpenClawConfig,
        env: { DEMO_FAKE_TEST_TRIGGER: "ambient" } as NodeJS.ProcessEnv,
      }),
    ).toStrictEqual([]);
  });

  it("uses effective read-only channel policy for announce channels", () => {
    listPotentialConfiguredChannelPresenceSignals.mockReturnValue([
      { channelId: "demo-channel", source: "env" },
      { channelId: "demo-other-channel", source: "config" },
    ]);

    expect(
      listConfiguredAnnounceChannelIdsForConfig({
        config: {
          channels: { "demo-other-channel": { token: "configured" } },
          plugins: { allow: ["demo-other-channel"] },
        } as OpenClawConfig,
        env: { DEMO_FAKE_TEST_TRIGGER: "ambient" } as NodeJS.ProcessEnv,
      }),
    ).toEqual(["demo-other-channel"]);
  });

  it("announces explicit configured channels without installed owners", () => {
    expect(
      listConfiguredAnnounceChannelIdsForConfig({
        config: { channels: { clickclack: { token: "configured" } } } as OpenClawConfig,
        env: {},
      }),
    ).toStrictEqual(["clickclack"]);
  });

  it.each(["clickclack", "demo-channel"])(
    "does not announce %s when suppressed by plugin policy",
    (channelId) => {
      const policies: NonNullable<OpenClawConfig["plugins"]>[] = [
        { enabled: false },
        { deny: [channelId] },
        { entries: { [channelId]: { enabled: false } } },
      ];
      if (channelId === "clickclack") {
        policies.push({ allow: ["slack"] });
      }
      for (const plugins of policies) {
        expect(
          listConfiguredAnnounceChannelIdsForConfig({
            config: { channels: { [channelId]: { token: "configured" } }, plugins },
            env: {},
          }),
        ).toStrictEqual([]);
      }
    },
  );

  it("keeps announce channels with another effective owner", () => {
    useManifestRegistryFixture({
      plugins: ["shared-good", "shared-disabled"].map((id) =>
        withManifestLoadPaths({ id, channels: ["shared"], origin: "config" }),
      ),
      diagnostics: [],
    });
    expect(
      listConfiguredAnnounceChannelIdsForConfig({
        config: {
          channels: { shared: { token: "configured" } },
          plugins: {
            entries: {
              "shared-good": { enabled: true },
              "shared-disabled": { enabled: false },
            },
          },
        } as OpenClawConfig,
        env: {},
      }),
    ).toStrictEqual(["shared"]);
  });
});
