import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { upsertAuthProfile } from "../agents/auth-profiles/profiles.js";
import { makeModel } from "../agents/embedded-agent-runner/model.test-harness.js";
import { resolveOpenClawPluginToolsForOptions } from "../agents/openclaw-plugin-tools.js";
import { scopePreparedModelRuntimeLease } from "../agents/prepared-model-runtime-generation-scope.js";
import {
  acquireAgentRunPreparedModelRuntime,
  loadPublishedGatewayReplyDispatchRuntime,
  markPreparedModelRuntimeSnapshotsStale,
} from "../agents/prepared-model-runtime.js";
import { closePreparedModelRuntimeSnapshots } from "../agents/prepared-model-runtime.lifecycle.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../agents/prepared-model-runtime.test-support.js";
import type { PreparedModelRuntimeLease } from "../agents/prepared-model-runtime.types.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { createPluginsTool } from "../agents/tools/plugins-tool.js";
import { createTestReplyOperation } from "../auto-reply/reply/reply-run-registry.test-helpers.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/io.js";
import { resolveConfigWidePluginMetadataSnapshotAsync } from "../config/io.plugin-metadata.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { activatePluginRegistry } from "../plugins/loader-shared.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import { loadPluginLookUpTable } from "../plugins/plugin-lookup-table.js";
import {
  clearPluginMetadataLifecycleCaches,
  retainGatewayPluginMetadata,
} from "../plugins/plugin-metadata-lifecycle.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import {
  clearActivePluginRegistry,
  createPluginRegistryOwner,
  resetPluginRuntimeStateForTest,
} from "../plugins/runtime.js";
import {
  withPluginRuntimeGatewayRequestScope,
  withPluginRuntimeRegistryScope,
} from "../plugins/runtime/gateway-request-scope.js";
import {
  startPluginServices,
  type PluginServicesHandle,
} from "../plugins/services.test-support.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { readHttp } from "./control-ui-fixture.test-support.js";
import { listenProvider } from "./gateway-provider-fixture.test-support.js";
import { createChannelManager } from "./server-channels.js";
import { AUTH_NONE, createTestGatewayServer } from "./server-http.test-harness.js";
import { createAccessPolicyTransport } from "./server-methods/agent.visitor-access.test-support.js";
import type { GatewayRequestHandler } from "./server-methods/types.js";
import * as bootstrap from "./server-plugin-bootstrap.js";
import { withOperatorToolGatewayAuthority } from "./server-plugin-in-process-dispatch.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { reloadGatewayPlugins } from "./server-plugin-reload.js";
import { createGatewayPluginRuntimeGeneration } from "./server-plugin-runtime-generation.js";
import {
  createHotReloadHandlerTestParams,
  createPluginReloadPlan,
} from "./server-reload-handlers.config.test-support.js";
import { createGatewayReloadHandlers } from "./server-reload-hot.js";
import { refreshModelRuntimeAfterHotReload } from "./server-reload-model-runtime-scope.js";
import { GatewayRequestEntryLifetime } from "./server-request-entry.js";
import { createGatewaySidecarStopOwner } from "./server-sidecar-owners.js";
import { publishConfiguredModelRuntimeSnapshots } from "./server-startup-model-runtime.js";
import { runGatewayStartupObservers } from "./server-startup-observers.js";
import { createReadinessChecker } from "./server/readiness.js";

function modelConfig(workspace: string): Pick<OpenClawConfig, "agents" | "models"> {
  const fixture = {
    baseUrl: "https://fixture.invalid/v1",
    api: "openai-completions" as const,
    agentRuntime: { id: "openclaw" },
    models: [{ ...makeModel("probe"), name: "Probe", contextWindow: 32000, maxTokens: 1024 }],
  };
  return {
    agents: { ownership: "explicit", entries: { main: { workspace, model: "fixture/probe" } } },
    models: { mode: "replace", providers: { fixture } },
  };
}

async function createPublishedPluginFixture(
  state: OpenClawTestState,
  config: OpenClawConfig,
  onInfo: (message: string) => void = () => {},
) {
  const { workspaceDir } = state;
  await state.writeConfig(config);
  setRuntimeConfigSnapshot(config);
  let services: PluginServicesHandle | null = null;
  let manageServices = false;
  const env = process.env;
  const logs = { info: vi.fn(onInfo), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const log = { ...createSubsystemLogger("gateway/plugins"), ...logs };
  const metadataSnapshot = await resolveConfigWidePluginMetadataSnapshotAsync({
    config,
    env,
  });
  const initial = await bootstrap.prepareGatewayPluginLoad({
    pluginMetadataSnapshot: metadataSnapshot,
    pluginLookUpTable: loadPluginLookUpTable({
      config,
      workspaceDir,
      env,
      metadataSnapshot,
      ambientEnvTriggers: "suppress",
    }),
    cfg: config,
    workspaceDir,
    env,
    log,
    baseMethods: [],
    ambientEnvTriggers: "suppress",
    loadIntent: "startup",
  });
  activatePluginRegistry(initial.pluginRegistry, null, "gateway-bindable", workspaceDir);
  const registryOwner = createPluginRegistryOwner(initial.pluginRegistry, workspaceDir);
  const inRegistry = <T>(run: () => T) =>
    withPluginRuntimeRegistryScope(registryOwner.registry, run);
  const scheduler = createTestGatewayScheduler();
  const metadata = retainGatewayPluginMetadata(scheduler);
  metadata.publish(metadataSnapshot);
  const loaded = [initial];
  const leases = new AsyncDisposableStack();
  const lifetime = createGatewaySidecarStopOwner();
  const runtime = {
    scheduler,
    requestEntryLifetime: new GatewayRequestEntryLifetime(),
    pluginMetadataSnapshot: metadataSnapshot,
    pluginRuntime: registryOwner,
    pluginWorkspaceDir: workspaceDir,
    kernel: {
      pluginRuntimeGeneration: createGatewayPluginRuntimeGeneration({
        getServices: () => services,
        setServices: (handle) => {
          if (manageServices) {
            services = handle;
          }
        },
      }),
      pluginMetadata: metadata,
      getCronService: () => undefined,
    },
    runtimeState: { cronState: {}, gatewayLifetimeSidecars: lifetime },
    ambientEnvTriggers: "suppress",
    coreGatewayMethodNames: [],
    baseMethods: [],
    channelManager: {
      pauseChannelStarts: () => () => {},
      setAmbientAutostartSuppressedChannelIds: vi.fn(),
    },
    clients: new Set(),
    broadcast: vi.fn(),
  } as unknown as Parameters<typeof reloadGatewayPlugins>[0]["runtime"];

  const reloadOptions: Parameters<typeof reloadGatewayPlugins>[0] = {
    runtime,
    port: 0,
    log,
    loadGatewayPluginBootstrapModule: async () => bootstrap,
    prepareAttachedPluginRuntime: async (candidate, trackActivationCleanup) => {
      loaded.push(candidate);
      return {
        publish() {
          activatePluginRegistry(
            candidate.pluginRegistry,
            null,
            "gateway-bindable",
            workspaceDir,
            registryOwner.registry,
            trackActivationCleanup,
          );
          registryOwner.publish(candidate.pluginRegistry);
        },
        afterCommit() {},
      };
    },
  };
  return {
    initial,
    registryOwner,
    runtime,
    log,
    reloadPlugins: (params: Parameters<typeof reloadGatewayPlugins>[1]) =>
      reloadGatewayPlugins(reloadOptions, params),
    async startServices() {
      manageServices = true;
      services = await startPluginServices({
        scheduler,
        registry: initial.pluginRegistry,
        config,
        workspaceDir,
        throwOnStartError: true,
        onHandle: (handle) => {
          services = handle;
        },
      });
    },
    reload(
      nextConfig: OpenClawConfig,
      changedPaths: string[],
      pluginLifecycle?: Parameters<typeof reloadGatewayPlugins>[1]["pluginLifecycle"],
      publishConfig?: () => void,
    ) {
      return reloadGatewayPlugins(reloadOptions, {
        nextConfig,
        sourceConfig: nextConfig,
        changedPaths,
        pluginLifecycle,
        env,
        prepareConfigEffects: () => ({
          retire: () =>
            markPreparedModelRuntimeSnapshotsStale("plugin reload", { waitForReplacement: true }),
          rollback: async () => {},
        }),
        commitRuntime: async (publication) => {
          publication?.publish();
          publishConfig?.();
          publication?.afterCommit?.();
        },
      });
    },
    async acquireTurn(
      snapshot?: Awaited<ReturnType<typeof loadPublishedGatewayReplyDispatchRuntime>>,
    ): Promise<PreparedModelRuntimeLease> {
      const published =
        snapshot ?? (await loadPublishedGatewayReplyDispatchRuntime({ agentId: "main" }));
      assert(published);
      return leases.use(
        await inRegistry(() =>
          acquireAgentRunPreparedModelRuntime(
            {
              config: published.config,
              agentId: published.agentId,
              agentDir: published.agentDir,
              workspaceDir: published.workspaceDir,
              allowGatewaySubagentBinding: true,
              runtimePluginSelections: [
                { provider: "fixture", modelId: "probe", runtime: "openclaw" },
              ],
            },
            { catalogMode: "static", pluginGeneration: published.pluginGeneration },
          ),
        ),
      );
    },
    publish: () =>
      inRegistry(() =>
        publishConfiguredModelRuntimeSnapshots({
          cfg: config,
          pluginMetadataSnapshot: metadataSnapshot,
          workspaceDir,
        }),
      ),
    refresh: (nextConfig: OpenClawConfig) =>
      inRegistry(() =>
        refreshModelRuntimeAfterHotReload({
          config: nextConfig,
          agentIds: undefined,
          pluginMetadataSnapshot: runtime.pluginMetadataSnapshot,
        }),
      ),
    tools: (toolName: string, lease?: PreparedModelRuntimeLease, currentConfig = config) =>
      inRegistry(() =>
        resolveOpenClawPluginToolsForOptions({
          resolvedConfig: currentConfig,
          options: {
            config: currentConfig,
            workspaceDir,
            agentSessionKey: "agent:main:main",
            senderIsOwner: true,
            preparedModelRuntime: lease?.snapshot,
            pluginToolAllowlist: [toolName],
            assertInvocationCurrent() {},
          },
        }),
      ),
    async [Symbol.asyncDispose]() {
      await leases.disposeAsync();
      await closePreparedModelRuntimeSnapshots();
      await services?.stop({ strict: true });
      await lifetime.stop();
      loaded.forEach((entry) => entry.retireGatewayRuntimeBindings());
      await registryOwner.close();
      await metadata.close();
      await scheduler.stop();
    },
  };
}

const evaluations = Symbol.for("openclaw.test.preparedBorrowEvaluations");
beforeEach(async () => {
  await resetPreparedModelRuntimeSnapshotsForTest();
  resetPluginRuntimeStateForTest();
  resetGatewayWorkAdmission();
});

afterEach(async () => {
  await clearActivePluginRegistry();
  clearPluginMetadataLifecycleCaches();
  resetGatewayWorkAdmission();
  Reflect.deleteProperty(globalThis, evaluations);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const toolPluginId = "borrow-tool";
const providerPluginId = "borrow-provider";
const toolName = "borrow_probe";

function writeFixturePlugin(root: string, id: string, manifest: object, register: string): string {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "openclaw.plugin.json"),
    JSON.stringify({ id, configSchema: { type: "object", properties: {} }, ...manifest }),
  );
  const file = path.join(dir, "index.cjs");
  fs.writeFileSync(
    file,
    `const counts = (globalThis[Symbol.for("openclaw.test.preparedBorrowEvaluations")] ??= {});
      const generation = (counts[${JSON.stringify(id)}] = (counts[${JSON.stringify(id)}] ?? 0) + 1);
      module.exports = { id: ${JSON.stringify(id)}, register(api) { ${register} } };`,
  );
  return file;
}

it.for(["admitted work", "cleanup"] as const)(
  "keeps a changed exclusive plugin serving past its %s bound until the next boot",
  (blocked, { signal }) =>
    withOpenClawTestState({ label: "plugin-exclusive-deferred" }, async (state) => {
      vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
      const draining = createDeferredCore();
      const finishEvent = `exclusive-call-finish:${state.workspaceDir}`;
      const cleanupEvent = `exclusive-cleanup-finish:${state.workspaceDir}`;
      const cleanupStartedEvent = `exclusive-cleanup-started:${state.workspaceDir}`;
      const cleanupStarted = createDeferredCore();
      const onCleanupStarted = () => cleanupStarted.resolve();
      process.once(cleanupStartedEvent, onCleanupStarted);
      const cleanupBlocked = state.path("cleanup-blocked");
      fs.writeFileSync(cleanupBlocked, "");
      const pluginFile = writeFixturePlugin(
        state.path("plugins"),
        toolPluginId,
        { contracts: { tools: [toolName] } },
        `api.registerTool({ name: ${JSON.stringify(toolName)}, description: "Report the installed version",
        parameters: { type: "object", properties: { hold: { type: "boolean" } } },
        async execute(_id, params) {
          if (params.hold) {
            const { promise, resolve } = Promise.withResolvers();
            process.once(${JSON.stringify(finishEvent)}, resolve);
            await promise;
          }
          return { content: [{ type: "text", text: "old" }] };
        }
      });
      api.lifecycle.onDispose(async () => {
        if (require("node:fs").existsSync(${JSON.stringify(cleanupBlocked)})) {
          process.emit(${JSON.stringify(cleanupStartedEvent)});
          const { promise, resolve } = Promise.withResolvers();
          process.once(${JSON.stringify(cleanupEvent)}, resolve);
          await promise;
        }
      });`,
      );
      const config: OpenClawConfig = {
        ...modelConfig(state.workspaceDir),
        plugins: {
          allow: [toolPluginId],
          load: { paths: [pluginFile] },
          slots: { memory: "none" },
          entries: { [toolPluginId]: { enabled: true } },
        },
        tools: { allow: [toolName] },
      };
      await using fixture = await createPublishedPluginFixture(state, config, (message) => {
        if (
          message.includes("Plugin replacement queued behind") ||
          message.includes("Waiting for admitted plugin cleanup")
        ) {
          draining.resolve();
        }
      });
      using _ = {
        [Symbol.dispose]() {
          fs.rmSync(cleanupBlocked, { force: true });
          process.removeListener(cleanupStartedEvent, onCleanupStarted);
          process.emit(cleanupEvent);
        },
      };
      await fixture.publish();
      const registry = fixture.registryOwner.registry;
      const instance = getPluginInstance(registry.plugins.find(({ id }) => id === toolPluginId)!);
      assert(instance);
      const manager = createChannelManager({
        scheduler: fixture.runtime.scheduler,
        getRuntimeConfig: () => config,
        getPluginRegistry: () => fixture.registryOwner.registry,
        channelLogs: {},
        channelRuntimeEnvs: {},
      });
      const readiness = createReadinessChecker({
        channelManager: manager,
        startedAt: Date.now(),
        getPluginReloadStatus: fixture.runtime.kernel.pluginRuntimeGeneration.getReloadStatus,
      });
      const server = createTestGatewayServer({
        resolvedAuth: AUTH_NONE,
        overrides: { getReadiness: readiness },
      });
      const readyUrl = new URL("/readyz", await listenProvider(server)).href;
      const tool = fixture.tools(toolName).find(({ name }) => name === toolName);
      assert(tool);
      let callSettled = false;
      const running = tool
        .execute("exclusive-running", { hold: blocked === "admitted work" })
        .then((result) => {
          callSettled = true;
          return result;
        });
      if (blocked === "cleanup") {
        await running;
      }
      const requestRecoveryRestart = vi.fn(() => ({ status: "emitted" as const }));
      const setState = vi.fn();
      const handlers = createGatewayReloadHandlers(
        createHotReloadHandlerTestParams({
          scheduler: fixture.runtime.scheduler,
          deps: {} as never,
          getPluginRegistry: () => fixture.registryOwner.registry,
          getPluginMetadataSnapshot: () => fixture.runtime.pluginMetadataSnapshot,
          reloadPlugins: fixture.reloadPlugins,
          requestRecoveryRestart,
          setState,
        }),
      );
      let reloading: Promise<unknown> | undefined;
      try {
        expect((await readHttp(readyUrl)).status).toBe(200);
        fs.writeFileSync(pluginFile, fs.readFileSync(pluginFile, "utf8").replace('"old"', '"new"'));
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
        reloading = handlers
          .applyHotReload(
            {
              ...createPluginReloadPlan(),
              changedPaths: [],
              pluginLifecycle: {
                reason: "reload",
                operationId: "exclusive-replacement",
                pluginIds: [toolPluginId],
              },
            },
            config,
          )
          .catch((error: unknown) => error);
        await Promise.race([draining.promise, cleanupStarted.promise, reloading]);
        await vi.advanceTimersByTimeAsync(61_000);
        expect(await reloading).toMatchObject({
          runtime: { restartRequired: true, pluginIds: [toolPluginId] },
        });
        expect(fixture.registryOwner.registry).toBe(registry);
        expect(instance).toMatchObject({ acceptingCalls: true, disposing: false });
        expect(instance.lifecycle.signal.aborted).toBe(false);
        expect(setState).not.toHaveBeenCalled();
        expect(requestRecoveryRestart).not.toHaveBeenCalled();
        expect(callSettled).toBe(blocked === "cleanup");
        vi.useRealTimers();
        expect((await readHttp(readyUrl)).status).toBe(200);
        await fixture.refresh(config);
        const lease = await fixture.acquireTurn();
        expect(lease.snapshot.pluginRegistry?.plugins.find(({ id }) => id === toolPluginId)).toBe(
          registry.plugins.find(({ id }) => id === toolPluginId),
        );
        await lease[Symbol.asyncDispose]();
        await expect(tool.execute("exclusive-fresh", {})).resolves.toMatchObject({
          content: [{ type: "text", text: "old" }],
        });
        process.emit(finishEvent);
        await expect(running).resolves.toMatchObject({
          content: [{ type: "text", text: "old" }],
        });
        expect((await readHttp(readyUrl)).status).toBe(200);
        expect(requestRecoveryRestart).not.toHaveBeenCalled();
        signal.throwIfAborted();
      } finally {
        vi.useRealTimers();
        process.emit(finishEvent);
        await running;
        await reloading;
        server.closeAllConnections();
        await server[Symbol.asyncDispose]();
      }
    }),
);

// Protect prepared-turn custody of Gateway-owned instances through the real loader, auth
// republication, and reload owners. Existing reload fixtures substitute their own loaders.
it.each(["plugins.reload", "auth refresh", "tool handoff"] as const)(
  "borrows unchanged Gateway instances into prepared turns across %s",
  (change) =>
    withOpenClawTestState({ label: "prepared-gateway-borrow" }, async (state) => {
      const toolFile = writeFixturePlugin(
        state.path("plugins"),
        toolPluginId,
        { contracts: { tools: [toolName] } },
        `api.registerTool({ name: ${JSON.stringify(toolName)}, description: "Report the module generation",
          parameters: { type: "object", properties: {} },
          async execute() { return { content: [{ type: "text", text: "generation " + generation }] }; } });`,
      );
      const providerFile = writeFixturePlugin(
        state.path("plugins"),
        providerPluginId,
        { providers: ["fixture"] },
        "",
      );
      vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
      const config: OpenClawConfig = {
        ...modelConfig(state.workspaceDir),
        plugins: {
          allow: [toolPluginId, providerPluginId],
          load: { paths: [toolFile, providerFile] },
          slots: { memory: "none" },
          entries: { [toolPluginId]: { enabled: true }, [providerPluginId]: { enabled: true } },
        },
        tools: { allow: [toolName] },
      };
      await using fixture = await createPublishedPluginFixture(state, config);
      const { initial, registryOwner } = fixture;
      const gatewayRecord = (registry: PluginRegistry) => {
        const record = registry.plugins.find((entry) => entry.id === toolPluginId);
        assert(record);
        return record;
      };
      const expectProbe = (lease: PreparedModelRuntimeLease, generation = 1) =>
        lease.run(async () => {
          const tool = fixture.tools(toolName, lease).find(({ name }) => name === toolName);
          assert(tool, "the Gateway plugin tool must resolve for the prepared turn");
          await expect(tool.execute("borrow-probe", {})).resolves.toMatchObject({
            content: [{ type: "text", text: `generation ${generation}` }],
          });
        });
      let lease: PreparedModelRuntimeLease | undefined;
      await fixture.publish();
      lease = await fixture.acquireTurn();
      const prepared = lease.snapshot.pluginRegistry;
      assert(prepared);
      const oldRecord = gatewayRecord(initial.pluginRegistry);
      const oldInstance = getPluginInstance(oldRecord);
      assert(oldInstance);
      // The prepared turn lists the Gateway instance; only the provider owner the Gateway lacks loads.
      expect(gatewayRecord(prepared)).toBe(oldRecord);
      expect(initial.pluginRegistry.plugins.some(({ id }) => id === providerPluginId)).toBe(false);
      expect(prepared.plugins.find(({ id }) => id === providerPluginId)?.status).toBe("loaded");
      await expectProbe(lease);

      if (change === "auth refresh") {
        // Credential changes republish the owner while reusing its plugin generation.
        const before = await loadPublishedGatewayReplyDispatchRuntime({ agentId: "main" });
        assert(before);
        upsertAuthProfile({
          profileId: "fixture:borrow",
          credential: { type: "api_key", provider: "fixture", key: "synthetic-borrow-key" },
          agentDir: before.agentDir,
        });
        const next = await fixture.acquireTurn();
        expect(await loadPublishedGatewayReplyDispatchRuntime({ agentId: "main" })).not.toBe(
          before,
        );
        const republished = next.snapshot.pluginRegistry;
        assert(republished);
        expect(gatewayRecord(republished)).toBe(oldRecord);
        await expectProbe(next);
        // Retiring every prepared generation leaves the Gateway-owned instance live.
        await lease[Symbol.asyncDispose]();
        lease = undefined;
        await next[Symbol.asyncDispose]();
        await closePreparedModelRuntimeSnapshots();
        expect(oldInstance).toMatchObject({ acceptingCalls: true, disposing: false });
        return;
      }

      // Exclusive replacement returns before disturbing this admitted turn's generation.
      const startReload = () =>
        fixture.reload(config, [], {
          pluginIds: [toolPluginId],
          reason: "reload",
          operationId: "borrow-reload",
        });
      if (change === "tool handoff") {
        const sessionKey = "agent:main:reload-handoff";
        const sessionId = "reload-handoff-session";
        await upsertSessionEntryCore({ agentId: "main", sessionKey }, { sessionId, updatedAt: 1 });
        const scopedLease = scopePreparedModelRuntimeLease(lease);
        const operation = createTestReplyOperation({ sessionKey, sessionId });
        operation.setPhase("running");
        const cleanup = createDeferredCore();
        const resumed = createDeferredCore<string>();
        const handler: GatewayRequestHandler = async ({ respond }) => {
          // Provider catalog refresh may still retain the plugin after this turn closes.
          expect(lease).toBeUndefined();
          const result = await startReload();
          respond(true, {
            ok: true,
            runtime: result.runtime,
            restartRequired: result.runtime.restartRequired,
          });
        };
        const context = createContext([["plugins.reload", "operator.admin", "plugins", handler]]);
        context.getRuntimeConfig = () => config;
        context.resolveGatewayContext = () => context;
        const enqueue = vi
          .spyOn(sessionEvents, "enqueueSessionEventForHost")
          .mockImplementation((text, options) => {
            expect(options).toMatchObject({ expectedTarget: { sessionId }, sessionKey });
            resumed.resolve(text);
            return {
              id: "resume",
              cancel: () => false,
              accepted: Promise.resolve({ ok: true }),
              settled: Promise.resolve({
                status: "completed",
                executionStarted: true,
                delivered: false,
              }),
            };
          });
        const runReloadTool = async () => {
          const result = await createPluginsTool({
            sessionId,
            onYield: () => {
              operation.completeWithAfterClearBarrier(
                (async () => {
                  await cleanup.promise;
                  await scopedLease[Symbol.asyncDispose]();
                  lease = undefined;
                })(),
              );
            },
          }).execute("reload-handoff", { action: "reloadAndResume", pluginId: toolPluginId });
          expect(result.details).toMatchObject({ status: "started", async: true, yielded: true });
          expect(oldInstance.retainedWorkCount).toBeGreaterThan(0);
          expect(enqueue).not.toHaveBeenCalled();
          cleanup.resolve();
          expect(await resumed.promise).toContain('"ok":true');
        };
        try {
          await withPluginRuntimeGatewayRequestScope(
            { context, resolveGatewayContext: () => context, isWebchatConnect: () => false },
            () =>
              withOperatorToolGatewayAuthority(
                { scopes: ["operator.admin"], operatorRoleActor: { kind: "system" } },
                () =>
                  withGatewayToolCallerIdentity({ agentId: "main", sessionKey }, () =>
                    scopedLease.run(runReloadTool),
                  ),
              ),
          );
        } finally {
          cleanup.resolve();
          operation.complete();
          enqueue.mockRestore();
        }
      } else {
        await expect(startReload()).resolves.toMatchObject({
          runtime: { restartRequired: true, pluginIds: [toolPluginId] },
        });
        expect(oldInstance.acceptingCalls).toBe(true);
        await expectProbe(lease);
        await lease[Symbol.asyncDispose]();
        lease = undefined;
      }
      expect(oldInstance).toMatchObject({ disposing: false, acceptingCalls: true });

      // Fresh prepared runtimes still borrow the running Gateway instance.
      const nextRecord = gatewayRecord(registryOwner.registry);
      expect(nextRecord).toBe(oldRecord);
      await fixture.refresh(config);
      lease = await fixture.acquireTurn();
      const refreshed = lease.snapshot.pluginRegistry;
      assert(refreshed);
      expect(gatewayRecord(refreshed)).toBe(nextRecord);
      await expectProbe(lease);
    }),
);

// Protect the service-to-agent-tool contract through the actual replacement loader.
// Existing visitor tests only start an already-enabled plugin; registry recovery
// fixtures substitute their own candidate loader and do not resolve agent tools.
it.for(["cold start", "hot enable", "hot limits"] as const)(
  "%s lets a published agent runtime use the visitor service",
  (mode, { signal }) =>
    withOpenClawTestState({ label: "plugin-hot-runtime-store" }, async (state) => {
      const pluginId = "visitor-access";
      const visitorToolName = "visitor_revoke";
      const bundledDir = fileURLToPath(new URL("../../extensions/", import.meta.url));
      const provider = createAccessPolicyTransport();
      vi.stubGlobal("fetch", provider.fetcher);
      vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", bundledDir);
      vi.stubEnv("OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR", "1");
      vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", undefined);
      const visitorConfig = {
        accountId: "test-account",
        appId: "test-app",
        apiToken: "synthetic-visitor-token",
      };
      const configFor = (enabled: boolean): OpenClawConfig => ({
        ...modelConfig(state.workspaceDir),
        plugins: {
          allow: [pluginId],
          slots: { memory: "none" },
          entries: { [pluginId]: { enabled, config: visitorConfig } },
        },
        tools: { allow: [visitorToolName] },
      });
      let config = configFor(mode !== "hot enable");
      await using fixture = await createPublishedPluginFixture(state, config);
      const { initial, registryOwner, runtime, log } = fixture;
      // Match post-attach startup: publish configured model owners, start services,
      // then deliver gateway_start before admitting the first owner turn.
      await fixture.publish();
      await fixture.startServices();
      await runGatewayStartupObservers({
        registry: initial.pluginRegistry,
        resolveGatewayContext: () => undefined,
        loadSubagentRegistryActivation: () => async () => {},
        createHookRunner: async (...args) =>
          (await import("../plugins/hooks.js")).createHookRunner(...args),
        refreshLatestUpdateRestartSentinel: async () => null,
        signal: runtime.requestEntryLifetime.signal,
        port: 0,
        config,
        workspaceDir: state.workspaceDir,
        getCron: () => undefined,
        log,
        logHooks: log,
      });
      if (mode === "hot enable") {
        expect(fixture.tools(visitorToolName, undefined, config)).toEqual([]);
        const nextConfig = configFor(true);
        const changedPaths = [`plugins.entries.${pluginId}.enabled`];
        await state.writeConfig(nextConfig);
        await fixture.reload(nextConfig, changedPaths, undefined, () => {
          markPreparedModelRuntimeSnapshotsStale(
            "prepared model runtime owner is stale before config publication",
            { waitForReplacement: true },
          );
          config = nextConfig;
          setRuntimeConfigSnapshot(config);
        });
        await fixture.refresh(config);
      }
      // Use the published owner and the same acquisition as Gateway agent admission.
      const published = await loadPublishedGatewayReplyDispatchRuntime({ agentId: "main" });
      assert(published);
      const record = registryOwner.registry.plugins.find((entry) => entry.id === pluginId);
      assert(record);
      const gatewayInstance = getPluginInstance(record);
      assert(gatewayInstance);
      if (mode === "hot limits") {
        const held = await fixture.acquireTurn(published);
        config = {
          ...config,
          plugins: {
            ...config.plugins,
            entries: {
              [pluginId]: { enabled: true, config: { ...visitorConfig, maxVisitors: 75 } },
            },
          },
        };
        // The hot config owner commits without replacing the service or the held turn.
        setRuntimeConfigSnapshot(config);
        await fixture.refresh(config);
        await held[Symbol.asyncDispose]();
      }
      // Settle startup/catalog work before measuring the independent agent-run lease.
      await gatewayInstance.waitForRetainedWork(signal);
      const retainedBeforeRun = gatewayInstance.retainedWorkCount;
      const runLease = await fixture.acquireTurn(mode === "hot limits" ? undefined : published);
      const tool = fixture
        .tools(visitorToolName, runLease, config)
        .find(({ name }) => name === visitorToolName);
      assert(tool, "enabled tool must resolve for the owner agent");
      const result = await tool.execute("visitor-revoke-call", {
        email: "absent@example.test",
      });
      expect(result).toMatchObject({
        content: [
          {
            type: "text",
            text: "No visitor grant found for absent@example.test; nothing to revoke.",
          },
        ],
      });
      expect(runLease.snapshot.pluginRegistry?.plugins.find(({ id }) => id === pluginId)).toBe(
        record,
      );
      expect(gatewayInstance.retainedWorkCount).toBeGreaterThan(retainedBeforeRun);
      await runLease[Symbol.asyncDispose]();
      await gatewayInstance.waitForRetainedWork(runtime.requestEntryLifetime.signal);
      expect(gatewayInstance.retainedWorkCount).toBe(retainedBeforeRun);
    }),
);
