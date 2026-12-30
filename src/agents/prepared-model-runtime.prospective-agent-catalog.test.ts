// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { usePreparedModelRuntimeHarness } from "./prepared-model-runtime.test-harness.js";
import { describe, expect, it } from "vitest";
import { applyAgentConfig } from "../commands/agents.config.js";
import type { OpenClawConfigWithLegacyRoster } from "../config/legacy.roster.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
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

    // Simulate prospective agent having distinct local account credentials.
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
    "picks the usable subscription route over a partial publication regardless of agent ID order ($partialAgent partial, $usableAgent usable) while retaining candidate stores",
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

      // Retain the prospective candidate's own identity and stores.
      expect(readOnlyLease.snapshot.agentId).toBe("research");
      expect(readOnlyLease.snapshot.agentDir).toBe(researchInput.agentDir);
      expect(readOnlyLease.snapshot.agentDir).not.toBe(usablePublished.agentDir);
      expect(readOnlyLease.snapshot.agentDir).not.toBe(partialPublished.agentDir);
      const candidateAuthStore = getPreparedModelRuntimeAuthStore(readOnlyLease.snapshot);
      expect(candidateAuthStore).toEqual(getPreparedModelRuntimeAuthStore(usablePublished));
      expect(candidateAuthStore).not.toBe(getPreparedModelRuntimeAuthStore(usablePublished));
      expect(candidateAuthStore).not.toBe(getPreparedModelRuntimeAuthStore(partialPublished));

      const candidateStores = readOnlyLease.snapshot.createStores();
      candidateStores.authStorage.setRuntimeApiKey("openai", "candidate-only-runtime-key");
      expect(usablePublished.createStores().authStorage.getAll()).toEqual(sharedOAuth);
      expect(partialPublished.createStores().authStorage.getAll()).toEqual(sharedOAuth);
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
