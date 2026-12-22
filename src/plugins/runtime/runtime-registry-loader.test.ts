import { beforeEach, describe, expect, it, vi } from "vitest";
import * as runtimeConfig from "../../config/io.runtime.js";
import { resolveActiveRuntimePluginBaseIds } from "../active-runtime-registry.js";
import { createEmptyPluginRegistry } from "../registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../runtime.js";

const mocks = vi.hoisted(() => ({
  loadAndActivateRootPluginRegistry:
    vi.fn<typeof import("../loader.js").loadAndActivateRootPluginRegistry>(),
  resolveConfiguredChannelPluginIds:
    vi.fn<typeof import("../channel-plugin-ids.js").resolveConfiguredChannelPluginIds>(),
  resolveChannelPluginIds:
    vi.fn<typeof import("../channel-plugin-ids.js").resolveChannelPluginIds>(),
  resolveEffectivePluginIds:
    vi.fn<typeof import("../effective-plugin-ids.js").resolveEffectivePluginIds>(),
  resolveLocalAgentPluginIdsAsync:
    vi.fn<typeof import("../local-agent-plugin-ids.js").resolveLocalAgentPluginIdsAsync>(),
  collectConfiguredMemoryEmbeddingProviderIds:
    vi.fn<
      typeof import("../gateway-startup-plugin-ids.js").collectConfiguredMemoryEmbeddingProviderIds
    >(),
  applyPluginAutoEnable:
    vi.fn<typeof import("../../config/plugin-auto-enable.js").applyPluginAutoEnable>(),
  resolvePluginMetadataSnapshot:
    vi.fn<typeof import("../plugin-metadata-snapshot.js").resolvePluginMetadataSnapshot>(),
  resolvePluginControlPlaneWorkspace: vi.fn<
    typeof import("../control-plane-workspace.js").resolvePluginControlPlaneWorkspace
  >((params) => ({
    workspaceDir: params.workspaceDir ?? "/resolved-workspace",
    workspaceScope: "selected",
  })),
}));

vi.mock("../loader.js", () => ({
  loadAndActivateRootPluginRegistry: (
    ...args: Parameters<typeof mocks.loadAndActivateRootPluginRegistry>
  ) => mocks.loadAndActivateRootPluginRegistry(...args),
}));

// mock-isolation: Loader scope uses fixture channel ids without persisted channel discovery.
vi.mock("../channel-plugin-ids.js", () => ({
  resolveConfiguredChannelPluginIdsAsync: async (
    ...args: Parameters<typeof mocks.resolveConfiguredChannelPluginIds>
  ) => mocks.resolveConfiguredChannelPluginIds(...args),
  resolveChannelPluginIds: (...args: Parameters<typeof mocks.resolveChannelPluginIds>) =>
    mocks.resolveChannelPluginIds(...args),
}));

// mock-isolation: Loader scope uses fixture plugin ids without installed-plugin discovery.
vi.mock("../effective-plugin-ids.js", () => ({
  resolveEffectivePluginIdsAsync: async (
    ...args: Parameters<typeof mocks.resolveEffectivePluginIds>
  ) => mocks.resolveEffectivePluginIds(...args),
}));

vi.mock("../local-agent-plugin-ids.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../local-agent-plugin-ids.js")>()),
  resolveLocalAgentPluginIdsAsync: (
    ...args: Parameters<typeof mocks.resolveLocalAgentPluginIdsAsync>
  ) => mocks.resolveLocalAgentPluginIdsAsync(...args),
}));

vi.mock("../gateway-startup-plugin-ids.js", () => ({
  collectConfiguredMemoryEmbeddingProviderIds: (
    ...args: Parameters<typeof mocks.collectConfiguredMemoryEmbeddingProviderIds>
  ) => mocks.collectConfiguredMemoryEmbeddingProviderIds(...args),
}));

vi.mock("../../config/plugin-auto-enable.js", () => ({
  applyPluginAutoEnable: (...args: Parameters<typeof mocks.applyPluginAutoEnable>) =>
    mocks.applyPluginAutoEnable(...args),
}));

vi.mock("../../config/io.plugin-metadata.js", () => ({
  resolveConfigWidePluginMetadataSnapshot: (
    ...args: Parameters<typeof mocks.resolvePluginMetadataSnapshot>
  ) => mocks.resolvePluginMetadataSnapshot(...args),
}));

vi.mock("../plugin-metadata-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugin-metadata-snapshot.js")>()),
  resolvePluginMetadataSnapshot: (
    ...args: Parameters<typeof mocks.resolvePluginMetadataSnapshot>
  ) => mocks.resolvePluginMetadataSnapshot(...args),
}));

vi.mock("../control-plane-workspace.js", () => ({
  resolvePluginControlPlaneWorkspace: (
    ...args: Parameters<typeof mocks.resolvePluginControlPlaneWorkspace>
  ) => mocks.resolvePluginControlPlaneWorkspace(...args),
}));

import { ensurePluginRegistryLoaded } from "./runtime-registry-loader.js";

function useMemoryProviderOwner(params: {
  adapterId: string;
  contract: "embeddingProviders";
  pluginId: string;
}): void {
  mocks.resolvePluginMetadataSnapshot.mockReturnValue({
    policyHash: "test",
    index: {
      installRecords: {},
      plugins: [
        {
          pluginId: params.pluginId,
          startup: { sidecar: false, memory: false, agentHarnesses: [] },
          contributions: {
            contracts: { [params.contract]: [params.adapterId] },
          },
        },
      ],
    },
    manifestRegistry: { plugins: [], diagnostics: [] },
  } as never);
}

function requireLoadOptions(): Record<string, unknown> {
  const options = mocks.loadAndActivateRootPluginRegistry.mock.calls[0]?.[0];
  if (!options) {
    throw new Error("expected plugin load options");
  }
  return options as Record<string, unknown>;
}

describe("ensurePluginRegistryLoaded", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolvePluginMetadataSnapshot.mockReset().mockReturnValue({
      index: {
        installRecords: {},
        plugins: [
          {
            pluginId: "openai",
            startup: { sidecar: false, memory: false, agentHarnesses: [] },
          },
        ],
      },
      manifestRegistry: { plugins: [], diagnostics: [] },
    } as never);
    mocks.applyPluginAutoEnable.mockImplementation((params) => ({
      config: params.config ?? {},
      changes: [],
      autoEnabledReasons: {},
    }));
  });

  it("prepares omitted config before loading configured channel owners", async () => {
    const config = { channels: { demo: { enabled: true } } };
    const reader = Object.assign(async () => config, { assertCurrent: () => {} });
    const capture = vi
      .spyOn(runtimeConfig, "captureRuntimeConfigAsyncReader")
      .mockReturnValue(reader);
    mocks.resolveConfiguredChannelPluginIds.mockReturnValue(["demo-channel"]);
    try {
      await ensurePluginRegistryLoaded({ scope: "configured-channels" });
      expect(mocks.resolveConfiguredChannelPluginIds).toHaveBeenCalledWith(
        expect.objectContaining({ config }),
      );
    } finally {
      capture.mockRestore();
    }
  });

  it("loads configured channel owners through the canonical root loader", async () => {
    const env = { HOME: "/tmp/openclaw-home" };
    const config = { channels: { demo: { enabled: true } } };
    mocks.resolveConfiguredChannelPluginIds.mockReturnValue(["demo-channel"]);

    await ensurePluginRegistryLoaded({
      scope: "configured-channels",
      config: config as never,
      env,
    });

    expect(mocks.resolveConfiguredChannelPluginIds).toHaveBeenCalledWith(
      expect.objectContaining({ config, workspaceDir: "/resolved-workspace" }),
    );
    expect(requireLoadOptions()).toEqual(
      expect.objectContaining({
        onlyPluginIds: ["demo-channel"],
        throwOnLoadError: true,
        workspaceDir: "/resolved-workspace",
      }),
    );
  });

  it("keeps an empty configured-channel scope empty", async () => {
    mocks.resolveConfiguredChannelPluginIds.mockReturnValue([]);

    await ensurePluginRegistryLoaded({ scope: "configured-channels", config: {} });

    expect(requireLoadOptions().onlyPluginIds).toEqual([]);
  });

  it("loads effective plugin ids for the all scope", async () => {
    const env = { HOME: "/tmp/openclaw-home" };
    const config = { plugins: { enabled: true } };
    mocks.resolveEffectivePluginIds.mockReturnValue(["demo", "memory-core"]);

    await ensurePluginRegistryLoaded({ scope: "all", config, env });

    expect(mocks.resolveEffectivePluginIds).toHaveBeenCalledWith({
      config,
      env,
      workspaceDir: "/resolved-workspace",
    });
    expect(requireLoadOptions()).toEqual(
      expect.objectContaining({
        onlyPluginIds: ["demo", "memory-core"],
        throwOnLoadError: true,
      }),
    );
  });

  it("loads only matching configured sandbox backend owners, never unrelated broken plugins", async () => {
    const config = {
      agents: {
        defaults: { sandbox: { backend: "sandbox-owner" } },
        entries: { research: { sandbox: { backend: "research-owner" } } },
      },
      plugins: {
        entries: {
          "sandbox-owner": { enabled: true },
          "research-owner": { enabled: true },
          "broken-plugin": { enabled: true },
        },
      },
    };
    mocks.resolvePluginMetadataSnapshot.mockReturnValue({
      index: {
        installRecords: {},
        plugins: ["sandbox-owner", "research-owner", "broken-plugin"].map((pluginId) => ({
          pluginId,
          startup: { sidecar: false, memory: false, agentHarnesses: [] },
        })),
      },
      manifestRegistry: { plugins: [], diagnostics: [] },
    } as never);
    mocks.loadAndActivateRootPluginRegistry.mockImplementationOnce(async (options) => {
      if (options?.onlyPluginIds?.includes("broken-plugin")) {
        throw new Error("unrelated plugin failed to initialize");
      }
      return undefined as never;
    });

    await ensurePluginRegistryLoaded({ scope: "sandbox-backends", config });
    expect(requireLoadOptions().onlyPluginIds).toEqual(["research-owner", "sandbox-owner"]);
    expect(mocks.resolveEffectivePluginIds).not.toHaveBeenCalled();
  });

  it("loads installed persisted sandbox owners after configuration switches to Docker", async () => {
    const config = {
      agents: { defaults: { sandbox: { backend: "docker" } } },
      plugins: {
        entries: {
          openshell: { enabled: true },
          "broken-plugin": { enabled: true },
        },
      },
    };
    mocks.resolvePluginMetadataSnapshot.mockReturnValue({
      index: {
        installRecords: {},
        plugins: ["openshell", "broken-plugin"].map((pluginId) => ({
          pluginId,
          startup: { sidecar: false, memory: false, agentHarnesses: [] },
        })),
      },
      manifestRegistry: { plugins: [], diagnostics: [] },
    } as never);

    await ensurePluginRegistryLoaded({
      scope: "sandbox-backends",
      config,
      persistedSandboxBackendIds: ["openshell", "docker", "missing-owner"],
    });

    expect(requireLoadOptions().onlyPluginIds).toEqual(["openshell"]);
  });

  it("loads only the selected memory backend and embedding provider owners", async () => {
    const env = { HOME: "/tmp/openclaw-home" };
    const config = {
      memory: { search: { provider: "openai" } },
      plugins: {
        allow: ["acpx", "memory-core"],
        slots: { memory: "memory-core" },
        entries: { unrelated: { enabled: true } },
      },
    };
    mocks.collectConfiguredMemoryEmbeddingProviderIds.mockReturnValue(new Set(["openai"]));

    await ensurePluginRegistryLoaded({ scope: "memory", config, env });

    expect(mocks.collectConfiguredMemoryEmbeddingProviderIds).toHaveBeenCalledWith(config);
    expect(requireLoadOptions()).toEqual(
      expect.objectContaining({
        config,
        activationSourceConfig: config,
        onlyPluginIds: ["memory-core", "openai"],
        throwOnLoadError: true,
      }),
    );
  });

  it("keeps a denied memory provider owner denied", async () => {
    const config = {
      memory: { search: { provider: "gemini" } },
      plugins: {
        allow: ["memory-core"],
        deny: ["google"],
        slots: { memory: "memory-core" },
      },
    };
    mocks.collectConfiguredMemoryEmbeddingProviderIds.mockReturnValue(new Set(["gemini"]));
    useMemoryProviderOwner({
      adapterId: "gemini",
      contract: "embeddingProviders",
      pluginId: "google",
    });

    await ensurePluginRegistryLoaded({ scope: "memory", config });

    const options = requireLoadOptions();
    expect(options.onlyPluginIds).toEqual(["google", "memory-core"]);
    expect(options.config).toEqual(config);
    expect(options.activationSourceConfig).toEqual(config);
  });

  it("keeps an empty memory scope empty when no backend is selected", async () => {
    mocks.collectConfiguredMemoryEmbeddingProviderIds.mockReturnValue(new Set());

    await ensurePluginRegistryLoaded({
      scope: "memory",
      config: { plugins: { slots: { memory: "none" } } },
    });

    expect(requireLoadOptions().onlyPluginIds).toEqual([]);
  });

  it("loads only local-agent scoped plugin ids without falling back to effective all scope", async () => {
    const env = { HOME: "/tmp/openclaw-home" };
    const config = { agents: { defaults: { model: "openai/gpt-5" } } };
    mocks.resolveLocalAgentPluginIdsAsync.mockResolvedValue(["memory-core", "openai"]);

    await ensurePluginRegistryLoaded({
      scope: "local-agent",
      config,
      env,
      localAgent: { model: "openai/gpt-5" },
    });

    expect(mocks.resolveEffectivePluginIds).not.toHaveBeenCalled();
    expect(mocks.resolveLocalAgentPluginIdsAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        config,
        activationSourceConfig: config,
        env,
        workspaceDir: "/resolved-workspace",
        localAgent: { model: "openai/gpt-5" },
      }),
    );
    expect(requireLoadOptions()).toEqual(
      expect.objectContaining({
        onlyPluginIds: ["memory-core", "openai"],
        throwOnLoadError: true,
      }),
    );
  });

  it("keeps an empty local-agent scope empty when no plugins are selected", async () => {
    mocks.resolveLocalAgentPluginIdsAsync.mockResolvedValue([]);
    const emptyRegistry = createEmptyPluginRegistry();
    mocks.loadAndActivateRootPluginRegistry.mockImplementationOnce(async () => {
      setActivePluginRegistry(emptyRegistry);
      return emptyRegistry;
    });

    try {
      await ensurePluginRegistryLoaded({
        scope: "local-agent",
        config: { plugins: { slots: { memory: "none" } } },
      });

      expect(requireLoadOptions().onlyPluginIds).toEqual([]);
      expect(resolveActiveRuntimePluginBaseIds()).toEqual([]);
    } finally {
      resetPluginRuntimeStateForTest();
    }
  });

  it("preserves an empty active base when scoped candidates activate zero plugins", async () => {
    mocks.resolveLocalAgentPluginIdsAsync.mockResolvedValue(["telegram"]);
    const unactivatedRegistry = createEmptyPluginRegistry();
    mocks.loadAndActivateRootPluginRegistry.mockImplementationOnce(async () => {
      setActivePluginRegistry(unactivatedRegistry);
      return unactivatedRegistry;
    });

    try {
      await ensurePluginRegistryLoaded({
        scope: "local-agent",
        config: { plugins: { slots: { memory: "none" } } },
        localAgent: { channelIds: ["telegram"] },
      });

      expect(requireLoadOptions().onlyPluginIds).toEqual(["telegram"]);
      expect(resolveActiveRuntimePluginBaseIds()).toEqual([]);
    } finally {
      resetPluginRuntimeStateForTest();
    }
  });
});
