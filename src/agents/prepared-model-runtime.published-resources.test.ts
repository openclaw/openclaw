import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadAndActivateRootPluginRegistry } from "../plugins/loader.js";
import {
  writePlugin,
  cleanupPluginLoaderFixturesForTest,
  resetPluginLoaderTestStateForTest,
} from "../plugins/loader.test-fixtures.js";
import { cleanupNativeFixture } from "../plugins/native-resource.test-support.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { getPluginInstance, type PluginInstanceHandle } from "../plugins/plugin-instance-scope.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { loadPluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { createPluginRegistryOwner, clearActivePluginRegistry } from "../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { getPluginRuntimeGenerationRegistry } from "../plugins/runtime/generation-state.js";
import { getPluginRuntimeLoadContext } from "../plugins/runtime/load-context.js";
import { createColdPluginFixture } from "../plugins/test-helpers/cold-plugin-fixtures.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { getSessionMcpRequestSignal } from "./agent-bundle-mcp-request-context.js";
import { makeModel } from "./embedded-agent-runner/model.test-harness.js";
import { createContextEngineLogicalTurnLease } from "./harness/context-engine-logical-turn.js";
import {
  createPreparedInboundRegistryLoader,
  prepareWorkspacePluginRegistries,
} from "./prepared-model-runtime.inbound-registry.js";
import {
  acquireReadOnlyPreparedModelRuntime,
  acquireAgentRunPreparedModelRuntime,
  markPreparedModelRuntimeSnapshotsStale,
  refreshPreparedModelRuntimeSnapshots,
  type PreparedModelRuntimeLease,
} from "./prepared-model-runtime.js";
import { prepareOwnedPluginLoadContext } from "./prepared-model-runtime.plugin-context.js";
import { retainPreparedPluginRegistry } from "./prepared-model-runtime.plugin-lifetime.js";
import { PreparedModelRuntimeBuildResources } from "./prepared-model-runtime.resources.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "./prepared-model-runtime.test-support.js";
import type { PreparedModelRuntimeInput } from "./prepared-model-runtime.types.js";
import { observeSettlement } from "./promise-settlement.test-support.js";
import { runSessionSideFork } from "./session-side-fork.js";

function fixtureProvider(name = "model", apiKey = "synthetic-test-key") {
  return {
    api: "openai-completions" as const,
    apiKey,
    baseUrl: "https://fixture.invalid/v1",
    models: [{ ...makeModel("model"), name, contextWindow: 8192, maxTokens: 1024 }],
  };
}

function runtimeFixture(
  rootDir: string,
  pluginId: string,
  manifest: Record<string, unknown>,
  providerId?: string,
) {
  fs.mkdirSync(rootDir);
  return createColdPluginFixture({
    rootDir,
    pluginId,
    providerId,
    manifest: { channels: [], channelConfigs: {}, providerAuthChoices: [], ...manifest },
  });
}

const selectedSource = vi.hoisted<{
  input?: PreparedModelRuntimeInput;
  acquisition?: { entered: () => void; completion: Promise<void> };
}>(() => ({}));

vi.mock("./prepared-model-runtime.js", async (importOriginal) => {
  const runtime = await importOriginal<typeof import("./prepared-model-runtime.js")>();
  return {
    ...runtime,
    loadPreparedModelRuntimeSnapshot: (
      input: Parameters<typeof runtime.loadPreparedModelRuntimeSnapshot>[0],
    ) => runtime.loadPreparedModelRuntimeSnapshot(selectedSource.input ?? input),
    acquirePublishedPreparedModelRuntime: async (
      input: Parameters<typeof runtime.acquirePublishedPreparedModelRuntime>[0],
    ) => {
      const lease = await runtime.acquirePublishedPreparedModelRuntime(
        selectedSource.input ?? input,
      );
      selectedSource.acquisition?.entered();
      await selectedSource.acquisition?.completion;
      return lease;
    },
  };
});

it.each([
  { mode: "BTW parent close", limit: "read-only", toolCalls: "deny" },
  { mode: "BTW parent close during acquisition", limit: "coding profile", toolCalls: "deny" },
  { mode: "BTW parent close", limit: "none", toolCalls: undefined },
])(
  "retains an acquired SQLite source through $mode and replacement with tool limit $limit",
  async ({ mode, limit, toolCalls }) => {
    await withOpenClawTestState(
      { label: "published-runtime-resources", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        const pluginId = "published-runtime-provider";
        const pluginRoot = state.path("plugin");
        const fixture = runtimeFixture(
          pluginRoot,
          pluginId,
          {
            startup: { agentHarnesses: [pluginId] },
            modelCatalog: {
              providers: {
                [pluginId]: {
                  discovery: "static",
                  api: "openai-completions",
                  baseUrl: "https://fixture.invalid/v1",
                  models: [{ id: "model", name: "Fixture model", input: ["text"] }],
                },
              },
            },
          },
          pluginId,
        );
        const key = `__published_runtime_resources_${path.basename(state.root)}`;
        const connections: Array<{ database: DatabaseSync; disposals: number }> = [];
        const requestSignal: { current?: AbortSignal } = {};
        const abortRegistry: { current?: ReturnType<typeof getPluginRuntimeGenerationRegistry> } =
          {};
        const bridge = {
          connections,
          getRequestSignal: getSessionMcpRequestSignal,
          getRegistry: getPluginRuntimeGenerationRegistry,
          requestSignal,
          abortRegistry,
          toolCalls: [] as unknown[],
          abortObserved: createDeferredCore(),
          entered: createDeferredCore(),
          finish: createDeferredCore(),
          cleanupEntered: createDeferredCore(),
          cleanupFinish: createDeferredCore(),
        };
        Object.defineProperty(globalThis, key, { configurable: true, value: bridge });
        fs.writeFileSync(
          fixture.runtimeSource,
          `
const { DatabaseSync } = require("node:sqlite");
module.exports = {
  id: ${JSON.stringify(pluginId)},
  register(api) {
    const bridge = globalThis[${JSON.stringify(key)}];
    const connections = bridge.connections;
    const file = ${JSON.stringify(state.root)} + "/registration-" + connections.length + ".sqlite";
    const database = new DatabaseSync(file);
    database.exec("CREATE TABLE answer(value INTEGER); INSERT INTO answer VALUES (42)");
    const connection = { database, disposals: 0 };
    connections.push(connection);
    api.lifecycle.registerRuntimeLifecycle({ id: "database", dispose() {
      connection.disposals++;
      database.close();
    } });
    api.registerProvider({ id: ${JSON.stringify(pluginId)}, label: "Fixture provider", auth: [] });
    api.registerAgentHarness({
      id: ${JSON.stringify(pluginId)}, label: "Fixture harness", authBootstrap: "harness",
      supports: () => ({ supported: true, priority: 100 }),
      runAttempt: async () => { throw new Error("Only side questions may run"); },
      async runSideQuestion(params) {
        bridge.toolCalls.push(params.toolCalls);
        try {
          bridge.requestSignal.current = bridge.getRequestSignal();
          const observeAbort = () => {
            bridge.abortRegistry.current = bridge.getRegistry();
            bridge.abortObserved.resolve();
          };
          bridge.requestSignal.current?.addEventListener("abort", observeAbort, { once: true });
          if (bridge.requestSignal.current?.aborted) observeAbort();
          bridge.entered.resolve();
          await bridge.finish.promise;
          return { text: String(database.prepare("SELECT value FROM answer").get().value) };
        } finally {
          bridge.cleanupEntered.resolve();
          await bridge.cleanupFinish.promise;
          database.prepare("SELECT value FROM answer").get();
        }
      },
    });
  },
};
`,
        );
        const config: OpenClawConfig = {
          ...(limit === "coding profile" ? { tools: { profile: "coding" as const } } : {}),
          agents: {
            entries: { main: {} },
            defaults: {
              model: { primary: `${pluginId}/model` },
              workspace: state.workspaceDir,
              models: { [`${pluginId}/model`]: { agentRuntime: { id: pluginId } } },
            },
          },
          models: {
            providers: {
              [pluginId]: fixtureProvider("Fixture model", "synthetic-btw-fixture"),
            },
          },
          plugins: {
            load: { paths: [pluginRoot] },
            slots: { memory: "none" },
            entries: { [pluginId]: { enabled: true } },
          },
        };
        const input = {
          config,
          agentId: "main",
          agentDir: state.agentDir("main"),
          workspaceDir: state.workspaceDir,
          readOnly: true,
          loadRuntimePlugins: true,
          skipCredentials: true,
          runtimePluginSelections: [{ provider: pluginId, modelId: "model", agentId: "main" }],
        };
        await resetPreparedModelRuntimeSnapshotsForTest();
        clearPluginMetadataLifecycleCaches();
        let first: PreparedModelRuntimeLease | undefined;
        let replacement: PreparedModelRuntimeLease | undefined;
        const owner = new AsyncWorkScope();
        const acquisitionEntered = createDeferredCore();
        const acquisitionFinish = createDeferredCore();
        const cancellationReason = new Error("BTW parent closed");
        let sideQuestion: ReturnType<typeof runSessionSideFork> | undefined;
        try {
          first = await acquireReadOnlyPreparedModelRuntime(input, { catalogMode: "static" });
          const original = expectDefined(connections[0], "original provider registration");
          selectedSource.input = input;
          if (mode === "BTW parent close during acquisition") {
            selectedSource.acquisition = {
              entered: acquisitionEntered.resolve,
              completion: acquisitionFinish.promise,
            };
          }
          sideQuestion = owner.track(() =>
            runSessionSideFork({
              owner: "btw",
              prompt: "What is the answer?",
              tools: [],
              // Native tools cannot be narrowed to a list, so limited forks deny tool calls.
              optionalTools: ["read"],
              ...(limit === "read-only" ? { readOnly: true as const } : {}),
              cfg: config,
              agentId: "main",
              agentDir: input.agentDir,
              provider: pluginId,
              model: "model",
              question: "What is the answer?",
              sessionEntry: {
                sessionId: "btw-native-fixture",
                updatedAt: 1,
                agentHarnessId: pluginId,
              },
              sessionKey: "agent:main:btw-native-fixture",
              isNewSession: false,
              resolvedThinkLevel: "off",
              resolvedReasoningLevel: "off",
            }),
          );
          if (mode === "BTW parent close during acquisition") {
            await Promise.race([
              acquisitionEntered.promise,
              sideQuestion.then(() => {
                throw new Error("BTW did not enter acquisition");
              }),
            ]);
            owner.beginClose(cancellationReason);
            expect(original.disposals).toBe(0);
            acquisitionFinish.resolve();
          }
          await Promise.race([
            bridge.entered.promise,
            sideQuestion.then(() => {
              throw new Error("BTW did not enter the acquired harness");
            }),
          ]);
          if (mode === "BTW parent close") {
            owner.beginClose(cancellationReason);
          }
          expect(bridge.requestSignal.current?.aborted).toBe(true);
          expect(bridge.requestSignal.current?.reason).toBe(cancellationReason);
          await first[Symbol.asyncDispose]();
          expect(original.database.isOpen).toBe(true);
          replacement = await acquireReadOnlyPreparedModelRuntime(input, {
            catalogMode: "static",
          });
          const successor = expectDefined(connections[1], "replacement provider registration");
          bridge.finish.resolve();
          await bridge.cleanupEntered.promise;
          expect(original.database.isOpen).toBe(true);
          bridge.cleanupFinish.resolve();
          expect(await sideQuestion).toEqual({ text: "42" });
          expect(bridge.toolCalls).toEqual([toolCalls]);
          await bridge.abortObserved.promise;
          expect(bridge.abortRegistry.current === first.snapshot.pluginRegistry).toBe(true);
          await owner.drain();
          await expect.poll(() => original.disposals).toBe(1);
          expect(original.database.isOpen).toBe(false);
          expect(successor.database.isOpen).toBe(true);
          await replacement[Symbol.asyncDispose]();
          await expect.poll(() => successor.disposals).toBe(1);
        } finally {
          acquisitionFinish.resolve();
          bridge.finish.resolve();
          bridge.cleanupFinish.resolve();
          await Promise.allSettled([sideQuestion, owner.drain()]);
          selectedSource.input = undefined;
          selectedSource.acquisition = undefined;
          await Promise.allSettled([
            first?.[Symbol.asyncDispose](),
            replacement?.[Symbol.asyncDispose](),
          ]);
          await resetPreparedModelRuntimeSnapshotsForTest();
          clearPluginMetadataLifecycleCaches();
          resetPluginLoaderTestStateForTest();
          cleanupPluginLoaderFixturesForTest();
          cleanupNativeFixture(key, connections);
        }
      },
    );
  },
);

const engineId = "stale-owner-engine";
const providerId = "stale-owner-provider";
type Retention = "gateway" | "direct";

async function withStaleResourceFixture(
  retention: Retention,
  run: (fixture: {
    donor: PluginInstanceHandle;
    acquire: (agentId?: string) => Promise<PreparedModelRuntimeLease>;
    useEngine: (lease: PreparedModelRuntimeLease) => Promise<void>;
  }) => Promise<void>,
) {
  await withOpenClawTestState(
    {
      label: "stale-runtime-resources",
      env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
    },
    async (state) => {
      const pluginPaths = [engineId, providerId].map((id) => {
        const rootDir = state.path(id);
        const fixture = runtimeFixture(rootDir, id, {
          providers: id === providerId ? [providerId] : [],
        });
        fs.writeFileSync(
          fixture.runtimeSource,
          id === engineId
            ? `module.exports = { id: ${JSON.stringify(id)}, register(api) {
              if (api.registrationMode !== "full") return;
              api.registerContextEngine(${JSON.stringify(id)}, () => ({
                info: { id: ${JSON.stringify(id)}, name: "Retained donor" },
                ingest: async () => ({ ingested: false }),
                assemble: async ({ messages }) => ({ messages, estimatedTokens: 0,
                  systemPromptAddition: "live donor" }),
                compact: async () => ({ ok: true, compacted: false }),
                dispose: async () => {},
              }));
            } };`
            : `module.exports = { id: ${JSON.stringify(id)}, register(api) {
              api.registerProvider({ id: ${JSON.stringify(id)}, label: "Selected provider", auth: [] });
            } };`,
        );
        return rootDir;
      });
      const config: OpenClawConfig = {
        agents: {
          entries: { main: {}, sibling: {} },
          defaults: {
            workspace: state.workspaceDir,
            model: { primary: "base/model" },
            models: { "base/model": {}, [`${providerId}/model`]: {} },
          },
        },
        models: {
          mode: "replace",
          providers: { base: fixtureProvider(), [providerId]: fixtureProvider() },
        },
        plugins: {
          allow: [engineId, providerId],
          load: { paths: pluginPaths },
          entries: { [engineId]: { enabled: true }, [providerId]: { enabled: true } },
          slots: { memory: "none", contextEngine: engineId },
        },
      };
      await resetPreparedModelRuntimeSnapshotsForTest();
      clearPluginMetadataLifecycleCaches();
      try {
        await using leases = new AsyncDisposableStack();
        const root = await loadAndActivateRootPluginRegistry({
          config,
          cache: false,
          onlyPluginIds: [engineId],
          workspaceDir: state.workspaceDir,
        });
        const record = expectDefined(
          root.plugins.find((plugin) => plugin.id === engineId),
          "Gateway context engine record",
        );
        const donor = expectDefined(getPluginInstance(record), "Gateway context engine instance");
        if (retention === "gateway") {
          await refreshPreparedModelRuntimeSnapshots(config, {
            gatewayLifecycle: true,
            catalogMode: "static",
          });
        }
        await run({
          donor,
          acquire: async (agentId = "main") => {
            return leases.use(
              await acquireAgentRunPreparedModelRuntime(
                {
                  config,
                  agentId,
                  agentDir: state.agentDir(agentId),
                  workspaceDir: state.workspaceDir,
                  runtimePluginSelections: [{ provider: providerId, modelId: "model", agentId }],
                },
                { retainIdleRunOwner: retention === "direct" },
              ),
            );
          },
          useEngine: async (lease) => {
            const sessionId = "stale-resources-session";
            const engine = await withPluginRuntimeRegistryScope(
              expectDefined(lease.snapshot.pluginRegistry, "selected run registry"),
              () =>
                createContextEngineLogicalTurnLease({
                  identity: {
                    runId: "stale-resources-turn",
                    sessionId,
                  },
                  config,
                  workspaceDir: state.workspaceDir,
                }),
            );
            await using _ = { [Symbol.asyncDispose]: () => engine.dispose() };
            expect(engine.degraded).toBe(false);
            await expect(
              engine.begin().engine.assemble({ sessionId, messages: [] }),
            ).resolves.toMatchObject({
              systemPromptAddition: "live donor",
            });
          },
        });
      } finally {
        await resetPreparedModelRuntimeSnapshotsForTest();
        await clearActivePluginRegistry();
        resetPluginLoaderTestStateForTest();
        cleanupPluginLoaderFixturesForTest();
        clearPluginMetadataLifecycleCaches();
      }
    },
  );
}

it.each(["direct", "gateway"] as const)(
  "releases stale %s publication consumers after the last active lease",
  async (retention) => {
    await withStaleResourceFixture(retention, async ({ acquire, donor, useEngine }) => {
      const lease = await acquire();
      if (retention === "direct") {
        await useEngine(lease);
        await lease[Symbol.asyncDispose]();
        expect(donor.hasRetainedConsumers).toBe(true);
      }
      markPreparedModelRuntimeSnapshotsStale("plugin replacement", { waitForReplacement: true });
      let draining: ReturnType<typeof donor.drain> | undefined;
      if (retention === "gateway") {
        draining = donor.drain({ includeConsumers: true });
        const drained = observeSettlement(draining);
        await nextTurn();
        expect(drained()).toBe(false);
        expect(donor.hasRetainedConsumers).toBe(true);
        await useEngine(lease);
        await lease[Symbol.asyncDispose]();
      }
      await expect.poll(() => donor.hasRetainedConsumers).toBe(false);
      await expect(draining ?? donor.drain({ includeConsumers: true })).resolves.toMatchObject({
        errors: [],
      });
    });
  },
);

it("preserves an unaffected agent's retained resources until that scope becomes stale", async () => {
  await withStaleResourceFixture("gateway", async ({ acquire, donor, useEngine }) => {
    const main = await acquire();
    const sibling = await acquire("sibling");
    await main[Symbol.asyncDispose]();
    await sibling[Symbol.asyncDispose]();
    markPreparedModelRuntimeSnapshotsStale("main agent refresh", { agentIds: new Set(["main"]) });
    await nextTurn();

    expect(donor.hasRetainedConsumers).toBe(true);
    const retained = await acquire("sibling");
    expect(retained.snapshot).toBe(sibling.snapshot);
    await useEngine(retained);
    await retained[Symbol.asyncDispose]();
    markPreparedModelRuntimeSnapshotsStale("sibling agent refresh", {
      agentIds: new Set(["sibling"]),
    });

    await expect.poll(() => donor.hasRetainedConsumers).toBe(false);
    await expect(donor.drain({ includeConsumers: true })).resolves.toMatchObject({ errors: [] });
  });
});

it("borrows global startup instances across workspaces without borrowing shadowed sources", async () => {
  await withOpenClawTestState(
    { label: "prepared-startup-shadow", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      const id = "global-startup-provider";
      const plugin = writePlugin({
        id,
        dir: state.path("global-plugin"),
        registration: 'api.registerProvider({ id: "selected", label: "Selected", auth: [] });',
      });
      const config: OpenClawConfig = {
        agents: { defaults: { model: "selected/model" } },
        plugins: {
          allow: [id],
          load: { paths: [plugin.file] },
          slots: { memory: "none" },
          entries: { [id]: { enabled: true } },
        },
      };
      setRuntimeConfigSnapshot(config);
      await using cache = createPluginCache();
      try {
        await withPluginCache(cache, async () => {
          const rootMetadata = loadPluginMetadataSnapshot({
            config,
            workspaceDir: path.join(state.workspaceDir, "first"),
          });
          const root = await loadAndActivateRootPluginRegistry({
            config,
            metadataSnapshot: rootMetadata,
            onlyPluginIds: [id],
            runtimeOptions: { allowGatewaySubagentBinding: true },
            cache: false,
            throwOnLoadError: true,
          });
          const gateway = createPluginRegistryOwner(root),
            context = getPluginRuntimeLoadContext(root),
            loadInbound = createPreparedInboundRegistryLoader();
          try {
            expect(rootMetadata.workspaceDir).toBe(path.join(state.workspaceDir, "first"));
            expect(context?.workspaceDir).toBeUndefined();
            await using resources = new PreparedModelRuntimeBuildResources(
              retainPreparedPluginRegistry,
            );
            for (const agent of ["first", "second"]) {
              const workspaceDir = path.join(state.workspaceDir, agent),
                shadow = agent === "second";
              const shadowPlugin = shadow
                ? writePlugin({
                    id,
                    dir: path.join(workspaceDir, ".openclaw", "extensions", id),
                    filename: "index.cjs",
                    registration:
                      'api.registerProvider({ id: "selected", label: "Workspace", auth: [] });',
                  })
                : undefined;
              const selectedConfig = shadow
                ? { ...config, plugins: { ...config.plugins, load: { paths: [] } } }
                : config;
              const metadata = shadow
                ? loadPluginMetadataSnapshot({ config: selectedConfig, workspaceDir })
                : rootMetadata;
              const input = {
                config: selectedConfig,
                workspaceDir,
                agentDir: state.workspaceDir,
                allowGatewaySubagentBinding: true,
                runtimePluginSelections: [
                  { provider: "selected", modelId: "model", runtime: "openclaw" },
                ],
              };
              const prepared = await withPluginRuntimeRegistryScope(root, () =>
                prepareWorkspacePluginRegistries(
                  input,
                  metadata,
                  (registry) => resources.retainRegistry(registry),
                  loadInbound,
                  true,
                  undefined,
                  () => [],
                ),
              );
              prepareOwnedPluginLoadContext(
                input,
                process.env,
                prepared.runtimePluginRegistry,
                metadata,
                true,
                prepared.inboundPluginRegistry,
              );
              const record = prepared.runtimePluginRegistry?.plugins.find(
                (entry) => entry.id === id,
              );
              expect(record?.status).toBe("loaded");
              expect(record === root.plugins[0]).toBe(!shadow);
              expect(record?.source).toBe(shadowPlugin?.file ?? plugin.file);
              expect(prepared.runtimePluginRegistry?.providers[0]?.provider.label).toBe(
                shadow ? "Workspace" : "Selected",
              );
              expect(getPluginRuntimeLoadContext(root)).toBe(context);
              expect(getPluginRuntimeLoadContext(root)?.workspaceDir).toBeUndefined();
            }
          } finally {
            await gateway.close();
          }
        });
      } finally {
        clearRuntimeConfigSnapshot();
        await resetPreparedModelRuntimeSnapshotsForTest();
        await clearActivePluginRegistry();
        resetPluginLoaderTestStateForTest();
        cleanupPluginLoaderFixturesForTest();
        clearPluginMetadataLifecycleCaches();
      }
    },
  );
});
