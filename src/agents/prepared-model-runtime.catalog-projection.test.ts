// oxfmt-ignore
import { usePreparedModelRuntimeHarness } from "./prepared-model-runtime.test-harness.js";

import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createDirectChatContext } from "../gateway/server-chat.agent-events.test-helpers.js";
import * as modelsListSession from "../gateway/server-methods/models-list-session.js";
import { modelsHandlers } from "../gateway/server-methods/models.js";
import { sessionCreateHandlers } from "../gateway/server-methods/sessions-create.js";
import type { GatewayClient, RespondFn } from "../gateway/server-methods/types.js";
import { registerGatewayModelCatalogPrivateAccess } from "../gateway/server-model-catalog-auth.js";
import {
  loadPreparedGatewayModelCatalogSnapshot,
  readPreparedGatewayModelCatalog,
  readPreparedGatewayModelCatalogOwnerSnapshot,
} from "../gateway/server-model-catalog.js";
import { gatewayConnect } from "../gateway/server/client-fixtures.test-support.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import * as providerPolicy from "../plugins/provider-policy-surface.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { getPluginRuntimeGenerationRegistry } from "../plugins/runtime/generation-state.js";
import {
  harnessRegistry,
  model as configuredModel,
  providerConfig as configuredProvider,
} from "./model-catalog-fixtures.test-support.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { PreparedModelRuntimePublicationSupersededError } from "./prepared-model-runtime.errors.js";
import {
  getPreparedModelRuntimeSnapshot,
  markPreparedModelRuntimeSnapshotsStale,
  prepareModelRuntimeSnapshot,
  refreshPreparedModelRuntimeSnapshots,
} from "./prepared-model-runtime.js";

const fixture = usePreparedModelRuntimeHarness({ label: "catalog-projection-generation" });
const { mocks } = fixture;

it.each(["merge", "replace"] as const)(
  "uses the captured registry once during static startup in %s mode",
  async (mode) => {
    const config = configuredProvider("custom", {
      api: "openai-completions",
      baseUrl: "https://fixture.invalid/v1",
      models: [configuredModel("legacy", "Configured")],
    });
    config.models!.mode = mode;
    mocks.configuredAgentIds = ["default"];
    const ambient = createEmptyPluginRegistry();
    const readers: unknown[] = [];
    mocks.modelRegistry.getAll.mockImplementation(() => {
      readers.push(getPluginRuntimeGenerationRegistry());
      return ["canonical", "captured"].map((id) => ({ id, name: id, provider: "custom" }));
    });
    let initialReadCount: number | undefined;
    mocks.runPreparedModelCatalogWorker.mockImplementationOnce(async () => {
      // The default Gateway starts provider discovery immediately after static publication.
      initialReadCount = readers.length;
      return { entries: [], routeVariants: [] };
    });
    const policy = vi
      .spyOn(providerPolicy, "resolveDirectBundledProviderPolicySurface")
      .mockImplementation((provider) =>
        provider === "custom" && getPluginRuntimeGenerationRegistry() !== ambient
          ? {
              normalizeModelCatalogId: ({ modelId }) =>
                modelId === "legacy" ? "canonical" : modelId,
            }
          : null,
      );
    try {
      await withPluginRuntimeGenerationScope(
        { metadataSnapshot: createPluginMetadataSnapshotFixture(), pluginRegistry: ambient },
        () =>
          refreshPreparedModelRuntimeSnapshots(config, {
            gatewayLifecycle: true,
            catalogMode: "static",
          }),
      );
      const owner = getPreparedModelRuntimeSnapshot(fixture.agentInput("default", config))!;
      await owner.loadFullModelCatalog!({ changedOnly: true });
      expect(mocks.runPreparedModelCatalogWorker).toHaveBeenCalledOnce();
      expect(initialReadCount).toBe(mode === "merge" ? 1 : 0);
      expect(readers).toHaveLength(mode === "merge" ? 2 : 0);
      expect(owner.pluginRegistry).not.toBe(ambient);
      expect(readers.every((registry) => registry === owner.pluginRegistry)).toBe(true);
      for (const rows of [owner.modelCatalog.entries, owner.modelCatalog.routeVariants]) {
        expect(rows.filter(({ id }) => id === "legacy" || id === "canonical")).toHaveLength(1);
        expect(rows.some(({ name }) => name === "Configured")).toBe(true);
        expect(rows.some(({ id }) => id === "captured")).toBe(mode === "merge");
      }
    } finally {
      policy.mockRestore();
    }
  },
);

async function publishDeferredCatalog() {
  const config = configuredProvider("custom", {
    api: "openai-completions",
    baseUrl: "https://fixture.invalid/v1",
    models: [configuredModel("listed")],
  });
  config.gateway = { controlUi: { enabled: false } };
  mocks.configuredAgentIds = ["default"];
  await refreshPreparedModelRuntimeSnapshots(config, {
    gatewayLifecycle: true,
    catalogMode: "static",
  });
  const owner = getPreparedModelRuntimeSnapshot(fixture.agentInput("default", config))!;
  return { config, owner };
}

it("starts the renewal of a hung list after one second, so waiting refreshes finish", async () => {
  const { config, owner } = await publishDeferredCatalog();
  const getConfig = () => config;
  const context = createDirectChatContext({ getRuntimeConfig: getConfig });
  registerGatewayModelCatalogPrivateAccess(context.loadGatewayModelCatalogSnapshot, {
    loadDeferred: (params) => loadPreparedGatewayModelCatalogSnapshot({ ...params, getConfig }),
    readPrepared: (params) =>
      readPreparedGatewayModelCatalogOwnerSnapshot({ ...params, getConfig }),
  });
  const entered = createDeferred();
  const hung = createDeferred<never>();
  using prepareList = vi
    .spyOn(modelsListSession, "prepareSessionModelsList")
    .mockImplementationOnce(() => {
      entered.resolve();
      return hung.promise;
    });
  const list = (params: Record<string, unknown>, caps: string[] = []) => {
    const respond = vi.fn<RespondFn>();
    const done = modelsHandlers["models.list"]!({
      req: { type: "req", id: "list", method: "models.list" },
      params: { agentId: "default", ...params },
      client: { connect: { ...gatewayConnect(["operator.read"]), caps } },
      context,
      respond,
      isWebchatConnect: () => false,
    });
    return { respond, done };
  };
  const settle = async () => {
    for (let turn = 0; turn < 20; turn++) {
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    }
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const first = list({});
  try {
    await entered.promise;
    const refresh = list({ refresh: true }, ["model-catalog-refresh-wait"]);
    const agentRun = owner.loadFullModelCatalog!({
      providerIds: ["custom"],
      includeNative: false,
      refresh: true,
      wait: true,
    });
    await vi.advanceTimersByTimeAsync(999);
    await settle();
    expect(mocks.runPreparedModelCatalogWorker).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(mocks.runPreparedModelCatalogWorker).toHaveBeenCalled();
    await Promise.all([refresh.done, agentRun]);
    expect(refresh.respond.mock.calls[0]?.[0]).toBe(true);
    expect(first.respond).not.toHaveBeenCalled();
    expect(prepareList).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
    hung.reject(new Error("list closed"));
    await expect(first.done).rejects.toThrow("list closed");
  }
});

it("reports providers as pending while a renewal waits to start", async () => {
  const { owner } = await publishDeferredCatalog();
  const replied = createDeferred();
  const renewal = owner.loadFullModelCatalog!({ changedOnly: true, startAfter: replied.promise });
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  expect(owner.modelCatalog.pendingProviders).toContain("custom");
  expect(mocks.runPreparedModelCatalogWorker).not.toHaveBeenCalled();
  replied.resolve();
  await renewal;
  expect(mocks.runPreparedModelCatalogWorker).toHaveBeenCalledOnce();
});

it("retains the prepared plugin generation during deferred catalog normalization", async () => {
  const config = {};
  mocks.configuredAgentIds = ["default"];
  await refreshPreparedModelRuntimeSnapshots(config, {
    gatewayLifecycle: true,
    catalogMode: "static",
  });
  const owner = await prepareModelRuntimeSnapshot(fixture.agentInput("default", config));
  await owner.loadFullModelCatalog!({ refresh: true, wait: true });
  expect(owner.pluginRegistry).toBeDefined();
  const registries: unknown[] = [];
  mocks.modelRegistry.getAll.mockImplementation(() => {
    registries.push(getPluginRuntimeGenerationRegistry());
    return [];
  });
  const ambientRegistry = createEmptyPluginRegistry();
  const policy = vi
    .spyOn(providerPolicy, "resolveDirectBundledProviderPolicySurface")
    .mockImplementation((provider) =>
      provider === "fixture"
        ? {
            normalizeModelCatalogId:
              getPluginRuntimeGenerationRegistry() === owner.pluginRegistry
                ? ({ modelId }) => (modelId === "legacy" ? "canonical" : modelId)
                : ({ modelId }) => modelId,
          }
        : null,
    );
  const entries = ["legacy", "canonical"].map((id) => ({
    id,
    name: id,
    provider: "fixture",
  }));
  mocks.runPreparedModelCatalogWorker.mockResolvedValue({ entries, routeVariants: entries });
  try {
    const catalog = await withPluginRuntimeGenerationScope(
      { metadataSnapshot: owner.metadataSnapshot, pluginRegistry: ambientRegistry },
      async () => {
        const result = await owner.loadFullModelCatalog!({ refresh: true, wait: true });
        expect(getPluginRuntimeGenerationRegistry()).toBe(ambientRegistry);
        return result;
      },
    );
    expect(
      catalog.entries.filter(({ provider }) => provider === "fixture").map(({ id }) => id),
    ).toEqual(["legacy"]);
    expect(
      catalog.routeVariants.filter(({ provider }) => provider === "fixture").map(({ id }) => id),
    ).toEqual(["legacy"]);
  } finally {
    policy.mockRestore();
  }
  expect(registries.length).toBeGreaterThan(0);
  expect(registries.every((registry) => registry === owner.pluginRegistry)).toBe(true);
  expect(getPluginRuntimeGenerationRegistry()).toBeUndefined();
});

describe("native session creation authority", () => {
  const model: ModelCatalogEntry = {
    provider: "custom",
    id: "synthetic-model",
    name: "Synthetic model",
    contextWindow: 32_000,
    reasoning: false,
    input: ["text"],
  };
  function baseConfig(): OpenClawConfig {
    return { agents: { entries: { default: {} }, defaults: { model: "custom/synthetic-model" } } };
  }

  function providerConfig(maxTokens: number, api?: "openai-completions") {
    return configuredProvider("custom", {
      ...(api ? { api } : {}),
      baseUrl: "https://synthetic.example.test/v1",
      models: [configuredModel(model.id, model.name, { contextWindow: 32_000, maxTokens })],
    });
  }

  function publish(config: OpenClawConfig) {
    return refreshPreparedModelRuntimeSnapshots(config, {
      gatewayLifecycle: true,
      catalogMode: "static",
    });
  }
  it.each([
    { selection: "explicit", superseded: true, stop: undefined },
    { selection: "explicit", superseded: false, stop: "connection" },
  ])(
    "creates only with current native activation ($selection, superseded=$superseded, stop=$stop)",
    async ({ selection, superseded, stop }) => {
      const initial = baseConfig();
      mocks.configuredAgentIds = ["default"];
      await publish(initial);
      const previous = getPreparedModelRuntimeSnapshot(fixture.agentInput("default", initial))!;
      const config: OpenClawConfig = {
        ...initial,
        plugins: { entries: { "synthetic-native": { enabled: true } } },
        ...providerConfig(4_096),
        agents: {
          ...initial.agents,
          defaults: {
            ...initial.agents?.defaults,
            models: { "custom/synthetic-model": { agentRuntime: { id: "synthetic-native" } } },
          },
        },
      };
      let ready = false;
      const nativeEntered = createDeferred();
      const nativeRelease = createDeferred();
      const loadNative = vi.fn(async () => {
        nativeEntered.resolve();
        if (stop) {
          await nativeRelease.promise;
        }
        ready = true;
        if (superseded) {
          markPreparedModelRuntimeSnapshotsStale();
        }
        return [{ ...model, nativeRuntime: "synthetic-native" }];
      });
      const registry = harnessRegistry("synthetic-native", {
        label: "Synthetic native runtime",
        authBootstrap: "harness",
        runAttempt: vi.fn(),
        loadModelCatalog: loadNative,
        readModelCatalogReadiness: () => (ready ? { accountType: "apiKey" } : undefined),
      });
      mocks.authStorage.getAll.mockReturnValue({});
      mocks.modelRegistry.fork.mockImplementation((authStorage) => ({
        ...mocks.modelRegistry,
        authStorage,
      }));
      mocks.loadAgentRuntimePluginRegistryHandle.mockReturnValue(registry);
      mocks.resolveNativeModelPrimary.mockReturnValue("custom/synthetic-model");
      await fixture.state.writeConfig(config);
      await publish(config);
      expect(previous.isCurrent()).toBe(false);
      expect(loadNative).not.toHaveBeenCalled();
      const context = createDirectChatContext({ getRuntimeConfig: () => config });
      context.readPreparedGatewayModelCatalog = () =>
        readPreparedGatewayModelCatalog({ agentId: "default", getConfig: () => config });
      const connection = new AbortController();
      const client: GatewayClient = {
        connectionSignal: connection.signal,
        connect: gatewayConnect(["operator.admin"]),
      };
      const metadataSnapshot = createPluginMetadataSnapshotFixture({
        plugins: [
          {
            id: "synthetic-native",
            activation: { onAgentHarnesses: ["synthetic-native"] },
          },
        ],
      });
      const create = sessionCreateHandlers["sessions.create"]!;
      const key =
        "agent:default:dashboard:native-activation-" + (superseded ? "superseded" : "connection");
      const respond = vi.fn<RespondFn>();
      if (stop) {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      }
      const creation = withPluginRuntimeGenerationScope(
        { pluginRegistry: registry, metadataSnapshot },
        () =>
          create({
            req: { type: "req", id: key, method: "sessions.create" },
            params: {
              key,
              agentId: "default",
              model: "custom/synthetic-model",
              ...(selection === "explicit" ? { agentRuntime: "synthetic-native" } : {}),
            },
            client,
            context,
            respond,
            isWebchatConnect: () => true,
          }),
      );
      if (stop) {
        try {
          await nativeEntered.promise;
          connection.abort();
          await creation;
          expect(respond).toHaveBeenCalledWith(
            false,
            undefined,
            expect.objectContaining({ code: "UNAVAILABLE", retryable: true }),
          );
        } finally {
          nativeRelease.resolve();
          vi.useRealTimers();
        }
        await loadNative.mock.results[0]?.value;
      } else {
        await expect(creation).rejects.toBeInstanceOf(
          PreparedModelRuntimePublicationSupersededError,
        );
      }
      const entry = loadSessionEntry({ agentId: "default", sessionKey: key });
      expect(entry).toBeUndefined();
      expect(loadNative).toHaveBeenCalledOnce();
    },
  );
});
