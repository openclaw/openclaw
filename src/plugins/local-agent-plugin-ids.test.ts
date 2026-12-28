import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginManifestRecord } from "./manifest-registry.types.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";
import { createPluginMetadataSnapshotFixture } from "./plugin-metadata.test-support.js";

const mocks = vi.hoisted(() => ({
  resolveConfiguredChannelPluginIdsAsync:
    vi.fn<typeof import("./channel-plugin-ids.js").resolveConfiguredChannelPluginIdsAsync>(),
  resolveDiscoverableScopedChannelPluginIds:
    vi.fn<typeof import("./channel-plugin-ids.js").resolveDiscoverableScopedChannelPluginIds>(),
}));

// mock-isolation: fixture channel ids avoid persisted channel discovery.
vi.mock("./channel-plugin-ids.js", () => ({
  resolveConfiguredChannelPluginIdsAsync: (
    ...args: Parameters<typeof mocks.resolveConfiguredChannelPluginIdsAsync>
  ) => mocks.resolveConfiguredChannelPluginIdsAsync(...args),
  resolveDiscoverableScopedChannelPluginIds: (
    ...args: Parameters<typeof mocks.resolveDiscoverableScopedChannelPluginIds>
  ) => mocks.resolveDiscoverableScopedChannelPluginIds(...args),
}));

import { resolveLocalAgentPluginIdsAsync } from "./local-agent-plugin-ids.js";

function createLocalAgentSnapshot(): PluginMetadataSnapshot {
  const plugins: Array<Partial<PluginManifestRecord> & Pick<PluginManifestRecord, "id">> = [
    { id: "bonjour", enabledByDefault: true, activation: { onStartup: true } },
    { id: "device-pair", enabledByDefault: true, activation: { onStartup: true } },
    { id: "workboard", enabledByDefault: true, activation: { onStartup: true } },
    { id: "visitor-access", enabledByDefault: true, activation: { onStartup: true } },
    { id: "slack-huddles", enabledByDefault: true, activation: { onStartup: true } },
    { id: "teams-meetings", enabledByDefault: true, activation: { onStartup: true } },
    { id: "zoom-meetings", enabledByDefault: true, activation: { onStartup: true } },
    {
      id: "talk-voice",
      enabledByDefault: true,
      activation: { onStartup: true },
      contracts: { tools: ["talk_voice"] },
    },
    {
      id: "voice-call",
      enabledByDefault: true,
      activation: { onStartup: true },
      contracts: { tools: ["voice_call"] },
    },
    { id: "telegram", enabledByDefault: true, channels: ["telegram"] },
    { id: "discord", enabledByDefault: true, channels: ["discord"] },
    { id: "slack", enabledByDefault: true, channels: ["slack"] },
    {
      id: "openai",
      enabledByDefault: true,
      activation: { onStartup: true },
      providers: ["openai"],
      contracts: { embeddingProviders: ["openai"] },
    },
    {
      id: "anthropic",
      enabledByDefault: true,
      activation: { onStartup: true },
      providers: ["anthropic"],
    },
    {
      id: "google",
      enabledByDefault: true,
      providers: ["google", "google-vertex"],
      contracts: { embeddingProviders: ["gemini"] },
    },
    {
      id: "codex",
      enabledByDefault: true,
      activation: { onAgentHarnesses: ["codex"] },
      providers: ["codex"],
    },
    {
      id: "claude-cli",
      enabledByDefault: true,
      cliBackends: ["claude-cli"],
    },
    { id: "memory-core", kind: "memory", enabledByDefault: true },
    { id: "memory-lancedb", kind: "memory", enabledByDefault: false },
    {
      id: "custom-context",
      kind: "context-engine",
      contextEngineIds: ["custom-context"],
      enabledByDefault: false,
    },
    {
      id: "github",
      enabledByDefault: true,
      activation: { onStartup: true },
      contracts: { tools: ["github_read", "github_search"] },
    },
    {
      id: "browser",
      enabledByDefault: true,
      activation: { onStartup: true },
      contracts: { tools: ["browser"] },
    },
    {
      id: "skill-workshop",
      enabledByDefault: true,
      activation: { onStartup: true, onCapabilities: ["hook"] },
      contracts: { tools: ["skill_workshop"] },
    },
    { id: "my-custom-plugin", origin: "workspace", enabledByDefault: false },
  ];
  const snapshot = createPluginMetadataSnapshotFixture({ plugins });
  for (const record of snapshot.index.plugins) {
    const manifest = snapshot.manifestRegistry.plugins.find(
      (entry) => entry.id === record.pluginId,
    );
    if (!manifest) {
      continue;
    }
    record.startup = {
      sidecar: false,
      memory: manifest.kind === "memory",
      agentHarnesses: manifest.activation?.onAgentHarnesses ?? [],
    };
    const contracts: Record<string, readonly string[]> = {};
    if (manifest.contracts?.embeddingProviders) {
      contracts.embeddingProviders = manifest.contracts.embeddingProviders;
    }
    record.contributions = {
      channels: manifest.channels,
      channelConfigs: [],
      providers: manifest.providers,
      modelCatalogProviders: [],
      modelSupportPrefixes: [],
      modelSupportPatterns: [],
      autoEnableProviderIds: [],
      commandAliases: [],
      contracts,
    };
  }
  return snapshot;
}

describe("resolveLocalAgentPluginIdsAsync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveConfiguredChannelPluginIdsAsync.mockResolvedValue([]);
    mocks.resolveDiscoverableScopedChannelPluginIds.mockReturnValue([]);
  });

  it("excludes Gateway-only onStartup services, unconfigured channels, and unconfigured providers by default", async () => {
    const metadataSnapshot = createLocalAgentSnapshot();
    const pluginIds = await resolveLocalAgentPluginIdsAsync({
      config: {},
      env: {},
      metadataSnapshot,
    });

    expect(pluginIds).toEqual(["memory-core", "skill-workshop"]);
    for (const excluded of [
      "bonjour",
      "device-pair",
      "workboard",
      "visitor-access",
      "slack-huddles",
      "teams-meetings",
      "zoom-meetings",
      "talk-voice",
      "voice-call",
      "telegram",
      "discord",
      "slack",
      "openai",
      "anthropic",
      "google",
      "github",
      "browser",
    ]) {
      expect(pluginIds).not.toContain(excluded);
    }
  });

  it("returns empty when plugins are disabled or memory slot is none with empty config", async () => {
    const metadataSnapshot = createLocalAgentSnapshot();

    expect(
      await resolveLocalAgentPluginIdsAsync({
        config: { plugins: { enabled: false } },
        env: {},
        metadataSnapshot,
      }),
    ).toEqual([]);

    expect(
      await resolveLocalAgentPluginIdsAsync({
        config: {
          plugins: {
            slots: { memory: "none" },
            entries: { "skill-workshop": { enabled: false } },
          },
        },
        env: {},
        metadataSnapshot,
      }),
    ).toEqual([]);
  });

  it("retains skill-workshop by default and omits it when explicitly disabled", async () => {
    const metadataSnapshot = createLocalAgentSnapshot();

    expect(
      await resolveLocalAgentPluginIdsAsync({
        config: { plugins: { slots: { memory: "none" } } },
        env: {},
        metadataSnapshot,
      }),
    ).toEqual(["skill-workshop"]);

    expect(
      await resolveLocalAgentPluginIdsAsync({
        config: {
          plugins: {
            slots: { memory: "none" },
            entries: { "skill-workshop": { enabled: false } },
          },
        },
        env: {},
        metadataSnapshot,
      }),
    ).toEqual([]);
  });

  it("preserves configured model providers, CLI --model provider, CLI backends, and harness runtimes", async () => {
    const metadataSnapshot = createLocalAgentSnapshot();
    const config: OpenClawConfig = {
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-sonnet-4-6" },
          models: {
            "openai/gpt-5": { agentRuntime: { id: "codex" } },
          },
        },
        entries: {
          ops: { model: "claude-cli/sonnet" },
        },
      },
    };

    const pluginIds = await resolveLocalAgentPluginIdsAsync({
      config,
      env: {},
      metadataSnapshot,
      localAgent: { model: "google/gemini-2.5-pro" },
    });

    expect(pluginIds).toEqual([
      "anthropic",
      "claude-cli",
      "codex",
      "google",
      "memory-core",
      "openai",
      "skill-workshop",
    ]);
  });

  it("preserves active memory slot, memory embedding provider, and context-engine slot", async () => {
    const metadataSnapshot = createLocalAgentSnapshot();
    const config: OpenClawConfig = {
      memory: { search: { provider: "gemini" } },
      plugins: {
        slots: {
          memory: "memory-lancedb",
          contextEngine: "custom-context",
        },
      },
    };

    const pluginIds = await resolveLocalAgentPluginIdsAsync({
      config,
      env: {},
      metadataSnapshot,
    });

    expect(pluginIds).toEqual([
      "custom-context",
      "google",
      "memory-core",
      "memory-lancedb",
      "skill-workshop",
    ]);
  });

  it("preserves explicit memory and context-engine slots outside an unrelated allowlist", async () => {
    const metadataSnapshot = createLocalAgentSnapshot();
    const config: OpenClawConfig = {
      plugins: {
        allow: ["openai"],
        slots: {
          memory: "memory-core",
          contextEngine: "custom-context",
        },
      },
    };

    const pluginIds = await resolveLocalAgentPluginIdsAsync({
      config,
      env: {},
      metadataSnapshot,
    });

    expect(pluginIds).toEqual(["custom-context", "memory-core", "openai"]);
  });

  it("preserves explicitly enabled plugins while respecting deny and enabled=false", async () => {
    const metadataSnapshot = createLocalAgentSnapshot();
    const config: OpenClawConfig = {
      agents: { defaults: { model: "openai/gpt-5" } },
      plugins: {
        entries: {
          "my-custom-plugin": { enabled: true },
          anthropic: { enabled: false },
        },
        deny: ["openai"],
      },
    };

    const pluginIds = await resolveLocalAgentPluginIdsAsync({
      config,
      env: {},
      metadataSnapshot,
    });

    expect(pluginIds).toEqual(["memory-core", "my-custom-plugin", "skill-workshop"]);
  });

  it("preserves plugins repaired into the effective allowlist across distinct source and effective configs", async () => {
    const metadataSnapshot = createLocalAgentSnapshot();
    const activationSourceConfig: OpenClawConfig = {
      plugins: {
        allow: ["openai"],
        entries: {
          "my-custom-plugin": { enabled: true },
        },
      },
    };
    const effectiveConfig: OpenClawConfig = {
      plugins: {
        allow: ["openai", "my-custom-plugin"],
        entries: {
          "my-custom-plugin": { enabled: true },
        },
      },
    };

    const pluginIds = await resolveLocalAgentPluginIdsAsync({
      config: effectiveConfig,
      activationSourceConfig,
      env: {},
      metadataSnapshot,
    });

    expect(pluginIds).toEqual(["my-custom-plugin", "openai"]);
  });

  it("preserves auto-enabled effective entries when the source config omits enabled=true", async () => {
    const metadataSnapshot = createLocalAgentSnapshot();
    const activationSourceConfig: OpenClawConfig = {
      plugins: {
        entries: {
          "my-custom-plugin": { config: { sandbox: { provider: "daytona" } } },
        },
      },
    };
    const effectiveConfig: OpenClawConfig = {
      plugins: {
        entries: {
          "my-custom-plugin": {
            enabled: true,
            config: { sandbox: { provider: "daytona" } },
          },
        },
      },
    };

    const pluginIds = await resolveLocalAgentPluginIdsAsync({
      config: effectiveConfig,
      activationSourceConfig,
      env: {},
      metadataSnapshot,
    });

    expect(pluginIds).toEqual(["memory-core", "my-custom-plugin", "skill-workshop"]);
  });

  it("preserves configured channels without --deliver and adds explicitly requested channel owners", async () => {
    const metadataSnapshot = createLocalAgentSnapshot();
    const config: OpenClawConfig = {
      channels: {
        discord: { enabled: true },
      },
      plugins: {
        allow: ["browser"],
      },
    };
    mocks.resolveConfiguredChannelPluginIdsAsync.mockResolvedValue(["discord"]);
    mocks.resolveDiscoverableScopedChannelPluginIds.mockReturnValue(["telegram"]);

    expect(
      await resolveLocalAgentPluginIdsAsync({
        config,
        env: {},
        metadataSnapshot,
      }),
    ).toEqual(["browser", "discord"]);
    expect(mocks.resolveConfiguredChannelPluginIdsAsync).toHaveBeenCalledTimes(1);
    expect(mocks.resolveDiscoverableScopedChannelPluginIds).not.toHaveBeenCalled();

    expect(
      await resolveLocalAgentPluginIdsAsync({
        config,
        env: {},
        metadataSnapshot,
        localAgent: { channelIds: ["telegram"] },
      }),
    ).toEqual(["browser", "discord", "telegram"]);
    expect(mocks.resolveDiscoverableScopedChannelPluginIds).toHaveBeenCalledWith(
      expect.objectContaining({
        config,
        channelIds: ["telegram"],
      }),
    );
  });
});
