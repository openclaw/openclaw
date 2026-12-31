// oxfmt-ignore
import { usePreparedModelRuntimeHarness } from "./prepared-model-runtime.test-harness.js";
import { describe, expect, it, vi } from "vitest";
import { applyAgentConfig } from "../commands/agents.config.js";
import type { OpenClawConfigWithLegacyRoster } from "../config/legacy.roster.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { Model } from "../llm/types.js";
import type { InstalledPluginIndexRecord } from "../plugins/installed-plugin-index-types.js";
import { createIndexFixture } from "../plugins/test-helpers/installed-plugin-index-fixture.js";
import { resolveSystemAgentConfiguredRouteFromConfig } from "../system-agent/inference-route.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { getPreparedModelRuntimeAuthStore } from "./prepared-model-runtime-auth.js";
import { readAdmittedPublishedModelCatalog } from "./prepared-model-runtime.capture.js";
import {
  acquireReadOnlyPreparedModelRuntime,
  prepareModelRuntimeSnapshot,
  refreshPreparedModelRuntimeSnapshots,
} from "./prepared-model-runtime.js";

const fixture = usePreparedModelRuntimeHarness();

function createExecutableModel(id: string): Model {
  return {
    id,
    name: id,
    provider: "openai",
    api: "openai-chatgpt-responses",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 16384,
  };
}

function createProviderPluginRecord(
  packageVersion: string,
  installRecordHash: string,
): InstalledPluginIndexRecord {
  return {
    pluginId: "openai-provider",
    packageVersion,
    installRecordHash,
    manifestPath: "/plugins/openai-provider/openclaw.plugin.json",
    manifestHash: `manifest-${packageVersion}`,
    rootDir: "/plugins/openai-provider",
    origin: "workspace",
    enabled: true,
    startup: { loadOnBoot: false },
    compat: [],
  };
}

describe("prospective agent creation inherits published subscription catalog", () => {
  it("reuses the default agent's published subscription catalog when verifying a new agent candidate", async () => {
    const { mocks } = fixture;
    mocks.configuredAgentIds = ["main"];
    mocks.resolveNativeModelPrimary.mockReturnValue("openai/gpt-6.1-terra");
    const subscriptionEntry: ModelCatalogEntry = {
      provider: "openai",
      id: "gpt-6.1-terra",
      name: "GPT-6.1 Terra",
      api: "openai-chatgpt-responses",
      contextWindow: 128000,
      reasoning: true,
    };
    mocks.runPreparedModelCatalogWorker.mockResolvedValue({
      entries: [subscriptionEntry],
      routeVariants: [subscriptionEntry],
    });
    const config: OpenClawConfig = {
      agents: { defaults: { model: "openai/gpt-6.1-terra" }, entries: { main: {} } },
    };
    await refreshPreparedModelRuntimeSnapshots(config, {
      gatewayLifecycle: true,
      catalogMode: "static",
    });
    const mainPublished = await prepareModelRuntimeSnapshot(fixture.agentInput("main", config));
    await mainPublished.loadFullModelCatalog!({ refresh: true, wait: true });

    const candidate = applyAgentConfig(config, { agentId: "research" });
    const route = await resolveSystemAgentConfiguredRouteFromConfig(candidate, "research", {
      pluginMetadataPlugins: [],
    });
    expect(route).toMatchObject({
      agentId: "research",
      provider: "openai",
      model: "gpt-6.1-terra",
    });

    const mainDir = fixture.agentInput("main", config).agentDir;
    await using readOnlyLease = await acquireReadOnlyPreparedModelRuntime(
      {
        ...fixture.agentInput("research", candidate),
        inheritedAuthDir: mainDir,
      },
      { catalogMode: "static" },
    );
    const readOnlyCatalog = readAdmittedPublishedModelCatalog(readOnlyLease.snapshot);
    expect(readOnlyCatalog?.entries).toContainEqual(
      expect.objectContaining({
        provider: "openai",
        id: "gpt-6.1-terra",
        api: "openai-chatgpt-responses",
      }),
    );
  });

  it("does not inherit the default agent's catalog when candidate provider config diverges", async () => {
    const { mocks } = fixture;
    mocks.configuredAgentIds = ["main"];
    const subscriptionEntry: ModelCatalogEntry = {
      provider: "openai",
      id: "gpt-6.1-terra",
      name: "GPT-6.1 Terra",
      api: "openai-chatgpt-responses",
      contextWindow: 128000,
      reasoning: true,
    };
    mocks.runPreparedModelCatalogWorker.mockResolvedValue({
      entries: [subscriptionEntry],
      routeVariants: [subscriptionEntry],
    });
    const config: OpenClawConfig = {
      agents: { defaults: { model: "openai/gpt-6.1-terra" }, entries: { main: {} } },
    };
    await refreshPreparedModelRuntimeSnapshots(config, {
      gatewayLifecycle: true,
      catalogMode: "static",
    });
    const mainPublished = await prepareModelRuntimeSnapshot(fixture.agentInput("main", config));
    await mainPublished.loadFullModelCatalog!({ refresh: true, wait: true });

    const candidate: OpenClawConfig = {
      ...applyAgentConfig(config, { agentId: "research" }),
      models: {
        providers: {
          openai: {
            baseUrl: "https://custom.example.invalid/v1",
            models: [],
          },
        },
      },
    };
    const mainDir = fixture.agentInput("main", config).agentDir;
    await using readOnlyLease = await acquireReadOnlyPreparedModelRuntime(
      {
        ...fixture.agentInput("research", candidate),
        inheritedAuthDir: mainDir,
      },
      { catalogMode: "static" },
    );
    const readOnlyCatalog = readAdmittedPublishedModelCatalog(readOnlyLease.snapshot);
    expect(readOnlyCatalog?.entries ?? []).not.toContainEqual(
      expect.objectContaining({ api: "openai-chatgpt-responses" }),
    );
  });

  it("does not inherit the default agent's catalog when candidate workspace plugin artifacts diverge", async () => {
    const { mocks } = fixture;
    mocks.configuredAgentIds = ["main"];
    const originalIndex = mocks.pluginMetadataSnapshot.index;
    const originalProviders = new Map(mocks.pluginMetadataSnapshot.owners.providers);
    const subscriptionEntry: ModelCatalogEntry = {
      provider: "openai",
      id: "gpt-6.1-terra",
      name: "GPT-6.1 Terra",
      api: "openai-chatgpt-responses",
      contextWindow: 128000,
      reasoning: true,
    };
    mocks.runPreparedModelCatalogWorker.mockResolvedValue({
      entries: [subscriptionEntry],
      routeVariants: [subscriptionEntry],
    });
    const config: OpenClawConfig = {
      agents: { defaults: { model: "openai/gpt-6.1-terra" }, entries: { main: {} } },
    };
    try {
      mocks.pluginMetadataSnapshot.owners.providers.set("openai", ["openai-provider"]);
      mocks.pluginMetadataSnapshot.index = createIndexFixture({
        plugins: [createProviderPluginRecord("1.0.0", "hash-v1")],
      });
      await refreshPreparedModelRuntimeSnapshots(config, {
        gatewayLifecycle: true,
        catalogMode: "static",
      });
      const mainPublished = await prepareModelRuntimeSnapshot(fixture.agentInput("main", config));
      await mainPublished.loadFullModelCatalog!({ refresh: true, wait: true });

      const candidate = applyAgentConfig(config, { agentId: "research" });
      const candidateMetadata = {
        ...mocks.pluginMetadataSnapshot,
        index: createIndexFixture({
          plugins: [createProviderPluginRecord("2.0.0", "hash-v2")],
        }),
      };
      await using readOnlyLease = await acquireReadOnlyPreparedModelRuntime(
        {
          ...fixture.agentInput("research", candidate),
          inheritedAuthDir: "",
        },
        { catalogMode: "static", pluginMetadataSnapshot: candidateMetadata },
      );
      const readOnlyCatalog = readAdmittedPublishedModelCatalog(readOnlyLease.snapshot);
      expect(readOnlyCatalog?.entries ?? []).not.toContainEqual(
        expect.objectContaining({ api: "openai-chatgpt-responses" }),
      );
    } finally {
      mocks.pluginMetadataSnapshot.index = originalIndex;
      mocks.pluginMetadataSnapshot.owners.providers.clear();
      for (const [provider, owners] of originalProviders) {
        mocks.pluginMetadataSnapshot.owners.providers.set(provider, owners);
      }
    }
  });

  it("does not inherit the default agent's catalog when effective account credentials differ", async () => {
    const { mocks } = fixture;
    mocks.configuredAgentIds = ["main"];
    const subscriptionEntry: ModelCatalogEntry = {
      provider: "openai",
      id: "gpt-6.1-terra",
      name: "GPT-6.1 Terra",
      api: "openai-chatgpt-responses",
      contextWindow: 128000,
      reasoning: true,
    };
    mocks.runPreparedModelCatalogWorker.mockResolvedValue({
      entries: [subscriptionEntry],
      routeVariants: [subscriptionEntry],
    });
    const config: OpenClawConfig = {
      agents: { defaults: { model: "openai/gpt-6.1-terra" }, entries: { main: {} } },
    };
    await refreshPreparedModelRuntimeSnapshots(config, {
      gatewayLifecycle: true,
      catalogMode: "static",
    });
    const mainPublished = await prepareModelRuntimeSnapshot(fixture.agentInput("main", config));
    await mainPublished.loadFullModelCatalog!({ refresh: true, wait: true });

    mocks.authStorage.getAll.mockReturnValueOnce({
      openai: { type: "api_key", key: "account-b-key" },
    });
    const candidate = applyAgentConfig(config, { agentId: "research" });
    const mainDir = fixture.agentInput("main", config).agentDir;
    await using readOnlyLease = await acquireReadOnlyPreparedModelRuntime(
      {
        ...fixture.agentInput("research", candidate),
        inheritedAuthDir: mainDir,
      },
      { catalogMode: "static" },
    );
    const readOnlyCatalog = readAdmittedPublishedModelCatalog(readOnlyLease.snapshot);
    expect(readOnlyCatalog?.entries ?? []).not.toContainEqual(
      expect.objectContaining({ api: "openai-chatgpt-responses" }),
    );
  });

  it("deterministically inherits the default agent catalog when multiple shared-auth agents exist without inheritedAuthDir", async () => {
    const { mocks } = fixture;
    mocks.configuredAgentIds = ["main", "helper"];
    const subscriptionEntry: ModelCatalogEntry = {
      provider: "openai",
      id: "gpt-6.1-terra",
      name: "GPT-6.1 Terra",
      api: "openai-chatgpt-responses",
      contextWindow: 128000,
      reasoning: true,
    };
    mocks.runPreparedModelCatalogWorker.mockResolvedValue({
      entries: [subscriptionEntry],
      routeVariants: [subscriptionEntry],
    });
    const config: OpenClawConfigWithLegacyRoster = {
      agents: {
        defaults: { model: "openai/gpt-6.1-terra" },
        entries: { main: { default: true }, helper: {} },
      },
    };
    await refreshPreparedModelRuntimeSnapshots(config, {
      gatewayLifecycle: true,
      catalogMode: "static",
    });
    const mainPublished = await prepareModelRuntimeSnapshot(fixture.agentInput("main", config));
    await mainPublished.loadFullModelCatalog!({ refresh: true, wait: true });

    const candidate = applyAgentConfig(config, { agentId: "research" });
    await using readOnlyLease = await acquireReadOnlyPreparedModelRuntime(
      { ...fixture.agentInput("research", candidate), inheritedAuthDir: "" },
      { catalogMode: "static" },
    );
    const readOnlyCatalog = readAdmittedPublishedModelCatalog(readOnlyLease.snapshot);
    expect(readOnlyCatalog?.entries).toContainEqual(
      expect.objectContaining({
        provider: "openai",
        id: "gpt-6.1-terra",
        api: "openai-chatgpt-responses",
      }),
    );
  });

  it.each([
    { partialAgent: "helper", usableAgent: "main" },
    { partialAgent: "main", usableAgent: "helper" },
  ] as const)(
    "picks the usable subscription route over a partial publication regardless of agent ID order ($partialAgent partial, $usableAgent usable) while retaining isolated candidate stores and registry",
    async ({ partialAgent, usableAgent }) => {
      const { mocks } = fixture;
      mocks.configuredAgentIds = [partialAgent, usableAgent];
      const sharedOAuth = {
        openai: {
          type: "oauth" as const,
          access: "shared-oauth-access",
          refresh: "shared-oauth-refresh",
          expires: Date.now() + 3_600_000,
        },
      };
      mocks.authStorage.getAll.mockReturnValue(sharedOAuth);
      const donorFork = vi.fn((authStorage: unknown) => ({
        authStorage,
        find: () => null,
      }));
      mocks.modelRegistry.fork.mockImplementation(donorFork);
      const apiStarterEntry: ModelCatalogEntry = {
        provider: "openai",
        id: "gpt-6.1-terra",
        name: "GPT-6.1 Terra",
        api: "openai-responses",
        contextWindow: 128000,
        reasoning: true,
      };
      const subscriptionEntry: ModelCatalogEntry = {
        provider: "openai",
        id: "gpt-6.1-terra",
        name: "GPT-6.1 Terra",
        api: "openai-chatgpt-responses",
        contextWindow: 128000,
        reasoning: true,
      };
      const config: OpenClawConfigWithLegacyRoster = {
        agents: {
          defaults: { model: "openai/gpt-6.1-terra" },
          entries: { [usableAgent]: { default: true }, [partialAgent]: {} },
        },
      };
      await refreshPreparedModelRuntimeSnapshots(config, {
        gatewayLifecycle: true,
        catalogMode: "static",
      });

      const partialPublished = await prepareModelRuntimeSnapshot(
        fixture.agentInput(partialAgent, config),
      );
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [],
        routeVariants: [],
        staticEntries: [apiStarterEntry],
        providerOutcomes: [{ provider: "openai", status: "unavailable" }],
      });
      await partialPublished.loadFullModelCatalog!({ refresh: true, wait: true });
      const partialCatalog = partialPublished.readFullModelCatalog?.();
      expect(partialCatalog?.authoritative).toBe(false);
      expect(partialCatalog?.entries ?? []).not.toContainEqual(
        expect.objectContaining({ api: "openai-chatgpt-responses" }),
      );

      const usablePublished = await prepareModelRuntimeSnapshot(
        fixture.agentInput(usableAgent, config),
      );
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [subscriptionEntry],
        routeVariants: [subscriptionEntry],
        providerOutcomes: [{ provider: "openai", status: "ready" }],
      });
      await usablePublished.loadFullModelCatalog!({ refresh: true, wait: true });

      const candidate = applyAgentConfig(config, { agentId: "research" });
      const researchInput = fixture.agentInput("research", candidate);
      const candidateOnlyModel = {
        provider: "custom",
        id: "candidate-only-model",
        name: "Candidate Only Model",
      };
      const originalModelRegistry = mocks.modelRegistry;
      const candidateRegistryTemplate = {
        getProviderMetadataOwners: () => undefined,
        fork: vi.fn((authStorage: unknown) => ({
          authStorage,
          find: (provider: string, id: string) =>
            provider === "custom" && id === "candidate-only-model" ? candidateOnlyModel : null,
        })),
        getAll: vi.fn(() => []),
        find: vi.fn(() => null),
      };
      mocks.modelRegistry = candidateRegistryTemplate as typeof mocks.modelRegistry;
      try {
        await using readOnlyLease = await acquireReadOnlyPreparedModelRuntime(
          { ...researchInput, inheritedAuthDir: "" },
          { catalogMode: "static" },
        );
        const readOnlyCatalog = readAdmittedPublishedModelCatalog(readOnlyLease.snapshot);
        expect(readOnlyCatalog?.entries).toContainEqual(
          expect.objectContaining({
            provider: "openai",
            id: "gpt-6.1-terra",
            api: "openai-chatgpt-responses",
          }),
        );

        expect(readOnlyLease.snapshot.agentId).toBe("research");
        expect(readOnlyLease.snapshot.agentDir).toBe(researchInput.agentDir);
        expect(readOnlyLease.snapshot.agentDir).not.toBe(usablePublished.agentDir);
        expect(readOnlyLease.snapshot.agentDir).not.toBe(partialPublished.agentDir);
        const candidateAuthStore = getPreparedModelRuntimeAuthStore(readOnlyLease.snapshot);
        expect(candidateAuthStore).toEqual(getPreparedModelRuntimeAuthStore(usablePublished));
        expect(candidateAuthStore).not.toBe(getPreparedModelRuntimeAuthStore(usablePublished));
        expect(candidateAuthStore).not.toBe(getPreparedModelRuntimeAuthStore(partialPublished));

        const usableStoresBefore = usablePublished.createStores();
        const partialStoresBefore = partialPublished.createStores();
        const candidateStores = readOnlyLease.snapshot.createStores();
        expect(candidateStores.authStorage).not.toBe(usableStoresBefore.authStorage);
        expect(candidateStores.authStorage).not.toBe(partialStoresBefore.authStorage);
        expect(candidateStores.modelRegistry).not.toBe(usableStoresBefore.modelRegistry);
        expect(candidateStores.modelRegistry).not.toBe(partialStoresBefore.modelRegistry);
        expect(candidateStores.modelRegistry.find("custom", "candidate-only-model")).toEqual(
          candidateOnlyModel,
        );
        expect(usableStoresBefore.modelRegistry.find("custom", "candidate-only-model")).toBeNull();
        expect(partialStoresBefore.modelRegistry.find("custom", "candidate-only-model")).toBeNull();
        expect(
          usablePublished.createStores().modelRegistry.find("custom", "candidate-only-model"),
        ).toBeNull();
        expect(
          partialPublished.createStores().modelRegistry.find("custom", "candidate-only-model"),
        ).toBeNull();

        candidateStores.authStorage.setRuntimeApiKey("openai", "candidate-only-runtime-key");
        await expect(candidateStores.authStorage.getApiKey("openai")).resolves.toBe(
          "candidate-only-runtime-key",
        );
        await expect(usableStoresBefore.authStorage.getApiKey("openai")).resolves.not.toBe(
          "candidate-only-runtime-key",
        );
        await expect(partialStoresBefore.authStorage.getApiKey("openai")).resolves.not.toBe(
          "candidate-only-runtime-key",
        );
        await expect(
          usablePublished.createStores().authStorage.getApiKey("openai"),
        ).resolves.not.toBe("candidate-only-runtime-key");
        await expect(
          partialPublished.createStores().authStorage.getApiKey("openai"),
        ).resolves.not.toBe("candidate-only-runtime-key");
      } finally {
        mocks.modelRegistry = originalModelRegistry;
      }
    },
  );

  it.each([
    { readyAgent: "helper", retainedAgent: "main", readyMode: "different-model" },
    { readyAgent: "main", retainedAgent: "helper", readyMode: "different-model" },
    { readyAgent: "helper", retainedAgent: "main", readyMode: "incompatible-auth-route" },
    { readyAgent: "main", retainedAgent: "helper", readyMode: "incompatible-auth-route" },
  ] as const)(
    "prefers a retained subscription-compatible route for the requested model over a ready publication ($readyMode, $readyAgent ready, $retainedAgent retained)",
    async ({ readyAgent, retainedAgent, readyMode }) => {
      const { mocks } = fixture;
      mocks.configuredAgentIds = [readyAgent, retainedAgent];
      mocks.authStorage.getAll.mockReturnValue({
        openai: {
          type: "oauth" as const,
          access: "shared-oauth-access",
          refresh: "shared-oauth-refresh",
          expires: Date.now() + 3_600_000,
        },
      });
      const readyEntry: ModelCatalogEntry =
        readyMode === "different-model"
          ? {
              provider: "openai",
              id: "gpt-6.1-mini",
              name: "GPT-6.1 Mini",
              api: "openai-chatgpt-responses",
              contextWindow: 128000,
              reasoning: true,
            }
          : {
              provider: "openai",
              id: "gpt-6.1-terra",
              name: "GPT-6.1 Terra",
              api: "openai-responses",
              contextWindow: 128000,
              reasoning: true,
            };
      const retainedSubscriptionEntry: ModelCatalogEntry = {
        provider: "openai",
        id: "gpt-6.1-terra",
        name: "GPT-6.1 Terra",
        api: "openai-chatgpt-responses",
        contextWindow: 128000,
        reasoning: true,
      };
      const config: OpenClawConfigWithLegacyRoster = {
        agents: {
          defaults: { model: "openai/gpt-6.1-terra" },
          entries: { [readyAgent]: { default: true }, [retainedAgent]: {} },
        },
      };
      await refreshPreparedModelRuntimeSnapshots(config, {
        gatewayLifecycle: true,
        catalogMode: "static",
      });

      const readyPublished = await prepareModelRuntimeSnapshot(
        fixture.agentInput(readyAgent, config),
      );
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [readyEntry],
        routeVariants: [readyEntry],
        providerOutcomes: [{ provider: "openai", status: "ready" }],
      });
      await readyPublished.loadFullModelCatalog!({ refresh: true, wait: true });

      const retainedPublished = await prepareModelRuntimeSnapshot(
        fixture.agentInput(retainedAgent, config),
      );
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [retainedSubscriptionEntry],
        routeVariants: [retainedSubscriptionEntry],
        providerOutcomes: [{ provider: "openai", status: "ready" }],
      });
      await retainedPublished.loadFullModelCatalog!({ refresh: true, wait: true });
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [],
        routeVariants: [],
        providerOutcomes: [{ provider: "openai", status: "unavailable" }],
      });
      await retainedPublished.loadFullModelCatalog!({ refresh: true, wait: true });
      expect(retainedPublished.readFullModelCatalog?.()?.authoritative).toBe(false);

      const candidate = applyAgentConfig(config, { agentId: "research" });
      await using readOnlyLease = await acquireReadOnlyPreparedModelRuntime(
        { ...fixture.agentInput("research", candidate), inheritedAuthDir: "" },
        { catalogMode: "static" },
      );
      const readOnlyCatalog = readAdmittedPublishedModelCatalog(readOnlyLease.snapshot);
      expect(readOnlyCatalog?.entries).toContainEqual(
        expect.objectContaining({
          provider: "openai",
          id: "gpt-6.1-terra",
          api: "openai-chatgpt-responses",
        }),
      );
    },
  );

  it.each([
    { readyAgent: "helper", retainedAgent: "main" },
    { readyAgent: "main", retainedAgent: "helper" },
  ] as const)(
    "honors the candidate's pinned OAuth profile when shared auth also contains a Platform API key ($readyAgent platform-ready, $retainedAgent subscription-retained)",
    async ({ readyAgent, retainedAgent }) => {
      const { mocks } = fixture;
      mocks.configuredAgentIds = [readyAgent, retainedAgent];
      const expires = Date.now() + 3_600_000;
      mocks.preparedAuthStore = {
        version: 1,
        profiles: {
          "openai:api": {
            type: "api_key",
            provider: "openai",
            key: "sk-shared-platform-key",
          },
          "openai:oauth": {
            type: "oauth",
            provider: "openai",
            access: "shared-oauth-access",
            refresh: "shared-oauth-refresh",
            expires,
          },
        },
      };
      const platformEntry: ModelCatalogEntry = {
        provider: "openai",
        id: "gpt-6.1-terra",
        name: "GPT-6.1 Terra",
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        contextWindow: 128000,
        reasoning: true,
      };
      const subscriptionEntry: ModelCatalogEntry = {
        provider: "openai",
        id: "gpt-6.1-terra",
        name: "GPT-6.1 Terra",
        api: "openai-chatgpt-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        contextWindow: 128000,
        reasoning: true,
      };
      const config: OpenClawConfigWithLegacyRoster = {
        agents: {
          defaults: { model: "openai/gpt-6.1-terra@openai:oauth" },
          entries: { [readyAgent]: { default: true }, [retainedAgent]: {} },
        },
      };
      await refreshPreparedModelRuntimeSnapshots(config, {
        gatewayLifecycle: true,
        catalogMode: "static",
      });

      const readyPublished = await prepareModelRuntimeSnapshot(
        fixture.agentInput(readyAgent, config),
      );
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [platformEntry],
        routeVariants: [platformEntry],
        providerOutcomes: [
          {
            provider: "openai",
            profileId: "openai:api",
            status: "ready",
            modelIdCatalog: {
              baseUrl: "https://api.openai.com/v1",
              modelIds: ["gpt-6.1-terra"],
            },
          },
        ],
      });
      await readyPublished.loadFullModelCatalog!({ refresh: true, wait: true });

      const retainedPublished = await prepareModelRuntimeSnapshot(
        fixture.agentInput(retainedAgent, config),
      );
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [subscriptionEntry],
        routeVariants: [subscriptionEntry],
        providerOutcomes: [
          {
            provider: "openai",
            profileId: "openai:oauth",
            status: "ready",
            listedModelIds: ["gpt-6.1-terra"],
          },
        ],
      });
      await retainedPublished.loadFullModelCatalog!({ refresh: true, wait: true });
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [],
        routeVariants: [],
        providerOutcomes: [
          {
            provider: "openai",
            profileId: "openai:oauth",
            status: "unavailable",
          },
        ],
      });
      await retainedPublished.loadFullModelCatalog!({ refresh: true, wait: true });
      expect(retainedPublished.readFullModelCatalog?.()?.authoritative).toBe(false);

      const candidate = applyAgentConfig(config, { agentId: "research" });
      await using readOnlyLease = await acquireReadOnlyPreparedModelRuntime(
        { ...fixture.agentInput("research", candidate), inheritedAuthDir: "" },
        { catalogMode: "static" },
      );
      const readOnlyCatalog = readAdmittedPublishedModelCatalog(readOnlyLease.snapshot);
      expect(readOnlyCatalog?.entries).toContainEqual(
        expect.objectContaining({
          provider: "openai",
          id: "gpt-6.1-terra",
          api: "openai-chatgpt-responses",
        }),
      );
    },
  );

  it.each([
    { freshAgent: "helper", staleAgent: "main" },
    { freshAgent: "main", staleAgent: "helper" },
  ] as const)(
    "preserves confirmed model withdrawals from a complete listing instead of resurrecting stale rows from a failed sibling ($freshAgent fresh, $staleAgent stale)",
    async ({ freshAgent, staleAgent }) => {
      const { mocks } = fixture;
      mocks.configuredAgentIds = [freshAgent, staleAgent];
      mocks.preparedAuthStore = {
        version: 1,
        profiles: {
          "openai:oauth": {
            type: "oauth",
            provider: "openai",
            access: "shared-oauth-access",
            refresh: "shared-oauth-refresh",
            expires: Date.now() + 3_600_000,
          },
        },
      };
      const withdrawnEntry: ModelCatalogEntry = {
        provider: "openai",
        id: "gpt-6.1-terra",
        name: "GPT-6.1 Terra",
        api: "openai-chatgpt-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        contextWindow: 128000,
        reasoning: true,
      };
      const currentEntry: ModelCatalogEntry = {
        provider: "openai",
        id: "gpt-6.1-mini",
        name: "GPT-6.1 Mini",
        api: "openai-chatgpt-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        contextWindow: 128000,
        reasoning: true,
      };
      const config: OpenClawConfigWithLegacyRoster = {
        agents: {
          defaults: { model: "openai/gpt-6.1-terra" },
          entries: { [staleAgent]: { default: true }, [freshAgent]: {} },
        },
      };
      await refreshPreparedModelRuntimeSnapshots(config, {
        gatewayLifecycle: true,
        catalogMode: "static",
      });

      const stalePublished = await prepareModelRuntimeSnapshot(
        fixture.agentInput(staleAgent, config),
      );
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [withdrawnEntry, currentEntry],
        routeVariants: [withdrawnEntry, currentEntry],
        providerOutcomes: [
          {
            provider: "openai",
            profileId: "openai:oauth",
            status: "ready",
            listedModelIds: ["gpt-6.1-terra", "gpt-6.1-mini"],
          },
        ],
      });
      await stalePublished.loadFullModelCatalog!({ refresh: true, wait: true });
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [],
        routeVariants: [],
        providerOutcomes: [
          {
            provider: "openai",
            profileId: "openai:oauth",
            status: "unavailable",
          },
        ],
      });
      await stalePublished.loadFullModelCatalog!({ refresh: true, wait: true });
      expect(stalePublished.readFullModelCatalog?.()?.authoritative).toBe(false);

      const freshPublished = await prepareModelRuntimeSnapshot(
        fixture.agentInput(freshAgent, config),
      );
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [currentEntry],
        routeVariants: [currentEntry],
        providerOutcomes: [
          {
            provider: "openai",
            profileId: "openai:oauth",
            status: "ready",
            listedModelIds: ["gpt-6.1-mini"],
          },
        ],
      });
      await freshPublished.loadFullModelCatalog!({ refresh: true, wait: true });

      const candidate = applyAgentConfig(config, { agentId: "research" });
      await using readOnlyLease = await acquireReadOnlyPreparedModelRuntime(
        { ...fixture.agentInput("research", candidate), inheritedAuthDir: "" },
        { catalogMode: "static" },
      );
      const readOnlyCatalog = readAdmittedPublishedModelCatalog(readOnlyLease.snapshot);
      expect(readOnlyCatalog?.entries).toContainEqual(
        expect.objectContaining({
          provider: "openai",
          id: "gpt-6.1-mini",
          api: "openai-chatgpt-responses",
        }),
      );
      expect(readOnlyCatalog?.entries ?? []).not.toContainEqual(
        expect.objectContaining({ id: "gpt-6.1-terra" }),
      );
    },
  );

  it.each([
    { olderReadyAgent: "helper", newerRetainedAgent: "main" },
    { olderReadyAgent: "main", newerRetainedAgent: "helper" },
  ] as const)(
    "does not treat an older complete listing as a withdrawal of a newer model retained across a failed refresh ($olderReadyAgent older-ready, $newerRetainedAgent newer-retained)",
    async ({ olderReadyAgent, newerRetainedAgent }) => {
      const { mocks } = fixture;
      mocks.configuredAgentIds = [olderReadyAgent, newerRetainedAgent];
      mocks.preparedAuthStore = {
        version: 1,
        profiles: {
          "openai:oauth": {
            type: "oauth",
            provider: "openai",
            access: "shared-oauth-access",
            refresh: "shared-oauth-refresh",
            expires: Date.now() + 3_600_000,
          },
        },
      };
      mocks.modelRegistry.fork.mockImplementation(
        (authStorage: unknown, publishedModels?: ReadonlyMap<string, readonly Model[]>) => ({
          authStorage,
          find: (provider: string, id: string) =>
            publishedModels?.get(provider)?.find((model) => model.id === id) ?? null,
        }),
      );
      const miniEntry: ModelCatalogEntry = {
        provider: "openai",
        id: "gpt-6.1-mini",
        name: "GPT-6.1 Mini",
        api: "openai-chatgpt-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        contextWindow: 128000,
        reasoning: true,
      };
      const terraEntry: ModelCatalogEntry = {
        provider: "openai",
        id: "gpt-6.1-terra",
        name: "GPT-6.1 Terra",
        api: "openai-chatgpt-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        contextWindow: 128000,
        reasoning: true,
      };
      const miniModel = createExecutableModel("gpt-6.1-mini");
      const terraModel = createExecutableModel("gpt-6.1-terra");
      const config: OpenClawConfigWithLegacyRoster = {
        agents: {
          defaults: { model: "openai/gpt-6.1-terra" },
          entries: { [olderReadyAgent]: { default: true }, [newerRetainedAgent]: {} },
        },
      };
      await refreshPreparedModelRuntimeSnapshots(config, {
        gatewayLifecycle: true,
        catalogMode: "static",
      });

      const olderPublished = await prepareModelRuntimeSnapshot(
        fixture.agentInput(olderReadyAgent, config),
      );
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [miniEntry],
        routeVariants: [miniEntry],
        providerOutcomes: [
          {
            provider: "openai",
            profileId: "openai:oauth",
            status: "ready",
            listedModelIds: ["gpt-6.1-mini"],
          },
        ],
      });
      mocks.runPreparedModelCatalogWorkerRuntimeModels.mockReturnValueOnce(
        new Map([["openai", [miniModel]]]),
      );
      await olderPublished.loadFullModelCatalog!({ refresh: true, wait: true });

      const newerPublished = await prepareModelRuntimeSnapshot(
        fixture.agentInput(newerRetainedAgent, config),
      );
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [miniEntry, terraEntry],
        routeVariants: [miniEntry, terraEntry],
        providerOutcomes: [
          {
            provider: "openai",
            profileId: "openai:oauth",
            status: "ready",
            listedModelIds: ["gpt-6.1-mini", "gpt-6.1-terra"],
          },
        ],
      });
      mocks.runPreparedModelCatalogWorkerRuntimeModels.mockReturnValueOnce(
        new Map([["openai", [miniModel, terraModel]]]),
      );
      await newerPublished.loadFullModelCatalog!({ refresh: true, wait: true });
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [],
        routeVariants: [],
        providerOutcomes: [
          {
            provider: "openai",
            profileId: "openai:oauth",
            status: "unavailable",
          },
        ],
      });
      mocks.runPreparedModelCatalogWorkerRuntimeModels.mockReturnValueOnce(new Map());
      await newerPublished.loadFullModelCatalog!({ refresh: true, wait: true });
      expect(newerPublished.readFullModelCatalog?.()?.authoritative).toBe(false);

      const candidate = applyAgentConfig(config, { agentId: "research" });
      await using readOnlyLease = await acquireReadOnlyPreparedModelRuntime(
        { ...fixture.agentInput("research", candidate), inheritedAuthDir: "" },
        { catalogMode: "static" },
      );
      const readOnlyCatalog = readAdmittedPublishedModelCatalog(readOnlyLease.snapshot);
      expect(readOnlyCatalog?.entries).toContainEqual(
        expect.objectContaining({
          provider: "openai",
          id: "gpt-6.1-terra",
          api: "openai-chatgpt-responses",
        }),
      );
      expect(readOnlyLease.snapshot.readPublishedModels?.()?.get("openai")).toContainEqual(
        expect.objectContaining({ id: "gpt-6.1-terra", api: "openai-chatgpt-responses" }),
      );
      expect(
        readOnlyLease.snapshot.createStores().modelRegistry.find("openai", "gpt-6.1-terra"),
      ).toEqual(terraModel);
    },
  );

  it.each([
    { freshReadyAgent: "helper", retainedAgent: "main" },
    { freshReadyAgent: "main", retainedAgent: "helper" },
  ] as const)(
    "publishes the reconciled slice without withdrawn models when a retained donor wins on the requested route ($freshReadyAgent fresh-ready, $retainedAgent retained-winner)",
    async ({ freshReadyAgent, retainedAgent }) => {
      const { mocks } = fixture;
      mocks.configuredAgentIds = [freshReadyAgent, retainedAgent];
      mocks.preparedAuthStore = {
        version: 1,
        profiles: {
          "openai:oauth": {
            type: "oauth",
            provider: "openai",
            access: "shared-oauth-access",
            refresh: "shared-oauth-refresh",
            expires: Date.now() + 3_600_000,
          },
        },
      };
      mocks.modelRegistry.fork.mockImplementation(
        (authStorage: unknown, publishedModels?: ReadonlyMap<string, readonly Model[]>) => ({
          authStorage,
          find: (provider: string, id: string) =>
            publishedModels?.get(provider)?.find((model) => model.id === id) ?? null,
        }),
      );
      const terraEntry: ModelCatalogEntry = {
        provider: "openai",
        id: "gpt-6.1-terra",
        name: "GPT-6.1 Terra",
        api: "openai-chatgpt-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        contextWindow: 128000,
        reasoning: true,
      };
      const legacyEntry: ModelCatalogEntry = {
        provider: "openai",
        id: "gpt-6.1-legacy",
        name: "GPT-6.1 Legacy",
        api: "openai-chatgpt-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        contextWindow: 128000,
        reasoning: true,
      };
      const miniEntry: ModelCatalogEntry = {
        provider: "openai",
        id: "gpt-6.1-mini",
        name: "GPT-6.1 Mini",
        api: "openai-chatgpt-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        contextWindow: 128000,
        reasoning: true,
      };
      const terraModel = createExecutableModel("gpt-6.1-terra");
      const legacyModel = createExecutableModel("gpt-6.1-legacy");
      const miniModel = createExecutableModel("gpt-6.1-mini");
      const config: OpenClawConfigWithLegacyRoster = {
        agents: {
          defaults: { model: "openai/gpt-6.1-terra" },
          entries: { [retainedAgent]: { default: true }, [freshReadyAgent]: {} },
        },
      };
      await refreshPreparedModelRuntimeSnapshots(config, {
        gatewayLifecycle: true,
        catalogMode: "static",
      });

      const retainedPublished = await prepareModelRuntimeSnapshot(
        fixture.agentInput(retainedAgent, config),
      );
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [terraEntry, legacyEntry],
        routeVariants: [terraEntry, legacyEntry],
        providerOutcomes: [
          {
            provider: "openai",
            profileId: "openai:oauth",
            status: "ready",
            listedModelIds: ["gpt-6.1-terra", "gpt-6.1-legacy"],
            modelAudioInput: {
              api: "openai-chatgpt-responses",
              baseUrl: "https://chatgpt.com/backend-api/codex",
              byModel: {},
            },
          },
        ],
      });
      mocks.runPreparedModelCatalogWorkerRuntimeModels.mockReturnValueOnce(
        new Map([["openai", [terraModel, legacyModel]]]),
      );
      await retainedPublished.loadFullModelCatalog!({ refresh: true, wait: true });
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [],
        routeVariants: [],
        providerOutcomes: [
          {
            provider: "openai",
            profileId: "openai:oauth",
            status: "unavailable",
          },
        ],
      });
      mocks.runPreparedModelCatalogWorkerRuntimeModels.mockReturnValueOnce(new Map());
      await retainedPublished.loadFullModelCatalog!({ refresh: true, wait: true });
      expect(retainedPublished.readFullModelCatalog?.()?.authoritative).toBe(false);

      const freshPublished = await prepareModelRuntimeSnapshot(
        fixture.agentInput(freshReadyAgent, config),
      );
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [miniEntry],
        routeVariants: [miniEntry],
        providerOutcomes: [
          {
            provider: "openai",
            profileId: "openai:oauth",
            status: "ready",
            listedModelIds: ["gpt-6.1-terra", "gpt-6.1-mini"],
            modelAudioInput: {
              api: "openai-chatgpt-responses",
              baseUrl: "https://chatgpt.com/backend-api/codex",
              byModel: {},
            },
          },
        ],
      });
      mocks.runPreparedModelCatalogWorkerRuntimeModels.mockReturnValueOnce(
        new Map([["openai", [miniModel]]]),
      );
      await freshPublished.loadFullModelCatalog!({ refresh: true, wait: true });

      const candidate = applyAgentConfig(config, { agentId: "research" });
      await using readOnlyLease = await acquireReadOnlyPreparedModelRuntime(
        { ...fixture.agentInput("research", candidate), inheritedAuthDir: "" },
        { catalogMode: "static" },
      );
      const readOnlyCatalog = readAdmittedPublishedModelCatalog(readOnlyLease.snapshot);
      expect(readOnlyCatalog?.entries).toContainEqual(
        expect.objectContaining({
          provider: "openai",
          id: "gpt-6.1-terra",
          api: "openai-chatgpt-responses",
        }),
      );
      expect(readOnlyCatalog?.entries ?? []).not.toContainEqual(
        expect.objectContaining({ id: "gpt-6.1-legacy" }),
      );
      expect(readOnlyLease.snapshot.readPublishedModels?.()?.get("openai")).toContainEqual(
        expect.objectContaining({ id: "gpt-6.1-terra", api: "openai-chatgpt-responses" }),
      );
      expect(
        readOnlyLease.snapshot.readPublishedModels?.()?.get("openai") ?? [],
      ).not.toContainEqual(expect.objectContaining({ id: "gpt-6.1-legacy" }));
      const stores = readOnlyLease.snapshot.createStores();
      expect(stores.modelRegistry.find("openai", "gpt-6.1-terra")).toEqual(terraModel);
      expect(stores.modelRegistry.find("openai", "gpt-6.1-legacy")).toBeNull();
    },
  );

  it.each([
    { partialAgent: "helper", usableAgent: "main" },
    { partialAgent: "main", usableAgent: "helper" },
  ] as const)(
    "ties catalog selection to the requested provider's usable facts even when an unrelated provider failed ($partialAgent partial, $usableAgent usable)",
    async ({ partialAgent, usableAgent }) => {
      const { mocks } = fixture;
      mocks.configuredAgentIds = [partialAgent, usableAgent];
      const otherProviderEntry: ModelCatalogEntry = {
        provider: "anthropic",
        id: "claude-4-sonnet",
        name: "Claude 4 Sonnet",
        api: "anthropic-messages",
        contextWindow: 200000,
        reasoning: true,
      };
      const subscriptionEntry: ModelCatalogEntry = {
        provider: "openai",
        id: "gpt-6.1-terra",
        name: "GPT-6.1 Terra",
        api: "openai-chatgpt-responses",
        contextWindow: 128000,
        reasoning: true,
      };
      const config: OpenClawConfigWithLegacyRoster = {
        agents: {
          defaults: { model: "openai/gpt-6.1-terra" },
          entries: { [usableAgent]: { default: true }, [partialAgent]: {} },
        },
      };
      await refreshPreparedModelRuntimeSnapshots(config, {
        gatewayLifecycle: true,
        catalogMode: "static",
      });

      const partialPublished = await prepareModelRuntimeSnapshot(
        fixture.agentInput(partialAgent, config),
      );
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [otherProviderEntry],
        routeVariants: [otherProviderEntry],
        providerOutcomes: [
          { provider: "anthropic", status: "ready" },
          { provider: "openai", status: "unavailable" },
        ],
      });
      await partialPublished.loadFullModelCatalog!({ refresh: true, wait: true });

      const usablePublished = await prepareModelRuntimeSnapshot(
        fixture.agentInput(usableAgent, config),
      );
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [subscriptionEntry],
        routeVariants: [subscriptionEntry],
        providerOutcomes: [
          { provider: "openai", status: "ready" },
          { provider: "anthropic", status: "unavailable" },
        ],
      });
      await usablePublished.loadFullModelCatalog!({ refresh: true, wait: true });

      const candidate = applyAgentConfig(config, { agentId: "research" });
      await using readOnlyLease = await acquireReadOnlyPreparedModelRuntime(
        { ...fixture.agentInput("research", candidate), inheritedAuthDir: "" },
        { catalogMode: "static" },
      );
      const readOnlyCatalog = readAdmittedPublishedModelCatalog(readOnlyLease.snapshot);
      expect(readOnlyCatalog?.entries).toContainEqual(
        expect.objectContaining({
          provider: "openai",
          id: "gpt-6.1-terra",
          api: "openai-chatgpt-responses",
        }),
      );
    },
  );

  it("does not inherit a partial publication when all matching shared-auth owners failed discovery for the requested provider", async () => {
    const { mocks } = fixture;
    mocks.configuredAgentIds = ["helper", "main"];
    const apiStarterEntry: ModelCatalogEntry = {
      provider: "openai",
      id: "gpt-6.1-terra",
      name: "GPT-6.1 Terra",
      api: "openai-responses",
      contextWindow: 128000,
      reasoning: true,
    };
    const config: OpenClawConfigWithLegacyRoster = {
      agents: {
        defaults: { model: "openai/gpt-6.1-terra" },
        entries: { main: { default: true }, helper: {} },
      },
    };
    await refreshPreparedModelRuntimeSnapshots(config, {
      gatewayLifecycle: true,
      catalogMode: "static",
    });

    for (const agentId of ["helper", "main"] as const) {
      const published = await prepareModelRuntimeSnapshot(fixture.agentInput(agentId, config));
      mocks.runPreparedModelCatalogWorker.mockResolvedValueOnce({
        entries: [],
        routeVariants: [],
        staticEntries: [apiStarterEntry],
        providerOutcomes: [{ provider: "openai", status: "unavailable" }],
      });
      await published.loadFullModelCatalog!({ refresh: true, wait: true });
    }

    const candidate = applyAgentConfig(config, { agentId: "research" });
    await using readOnlyLease = await acquireReadOnlyPreparedModelRuntime(
      { ...fixture.agentInput("research", candidate), inheritedAuthDir: "" },
      { catalogMode: "static" },
    );
    const readOnlyCatalog = readAdmittedPublishedModelCatalog(readOnlyLease.snapshot);
    expect(readOnlyCatalog?.entries ?? []).not.toContainEqual(
      expect.objectContaining({ contextCapacitySource: "unaccepted-starter" }),
    );
  });
});
