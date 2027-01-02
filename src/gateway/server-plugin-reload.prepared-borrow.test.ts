import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { upsertAuthProfile } from "../agents/auth-profiles/profiles.js";
import { makeModel } from "../agents/embedded-agent-runner/model.test-harness.js";
import { createTestCheckpoint } from "../agents/entered-gate.test-support.js";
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
import { createReplyDispatcher } from "../auto-reply/reply/reply-dispatcher.js";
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
import { createAccessPolicyTransport } from "./server-methods/agent.visitor-access.test-support.js";
import type { GatewayRequestHandler } from "./server-methods/types.js";
import * as bootstrap from "./server-plugin-bootstrap.js";
import { withOperatorToolGatewayAuthority } from "./server-plugin-in-process-dispatch.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { reloadGatewayPlugins } from "./server-plugin-reload.js";
import { createGatewayPluginRuntimeGeneration } from "./server-plugin-runtime-generation.js";
import {
  createHotReloadHandlerTestParams,
  createHotTailPlan,
  enableChannelReloadsForTest,
  makePluginReloadResult,
} from "./server-reload-handlers.config.test-support.js";
import { createGatewayReloadHandlers } from "./server-reload-hot.js";
import { refreshModelRuntimeAfterHotReload } from "./server-reload-model-runtime-scope.js";
import { GatewayRequestEntryLifetime } from "./server-request-entry.js";
import { createGatewaySidecarStopOwner } from "./server-sidecar-owners.js";
import { publishConfiguredModelRuntimeSnapshots } from "./server-startup-model-runtime.js";
import { runGatewayStartupObservers } from "./server-startup-observers.js";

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
    pluginNotifications: { announceNotices: vi.fn() },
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
    reloadOptions,
    registryOwner,
    runtime,
    log,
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

it.each(["plugin", "gateway"])("publishes before draining replies (%s commit)", (owner) =>
  withOpenClawTestState({ label: "mixed-channel-reload" }, async (state) => {
    vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
    using _ = { [Symbol.dispose]: enableChannelReloadsForTest() };
    const file = writeFixturePlugin(state.path("plugins"), toolPluginId, {}, "");
    const config: OpenClawConfig = {
      ...modelConfig(state.workspaceDir),
      plugins: { allow: [toolPluginId], load: { paths: [file] }, slots: { memory: "none" } },
    };
    await using fixture = await createPublishedPluginFixture(state, config);
    await fixture.publish();
    const next = {
      ...config,
      plugins: { ...config.plugins, entries: { [toolPluginId]: { enabled: false } } },
      channels: { slack: { enabled: true } },
    };
    await state.writeConfig(next);
    const deferred = createDeferredCore();
    const pluginReady = createDeferredCore();
    const reply = pluginReady.promise.then(async () => {
      const dispatcher = createReplyDispatcher({ deliver: async () => {} });
      try {
        const runtime = await loadPublishedGatewayReplyDispatchRuntime({
          agentId: "main",
          demand: "interactive",
        });
        await deferred.promise;
        return runtime;
      } finally {
        dispatcher.markComplete();
      }
    });
    const warn = vi.fn((message: string) => {
      if (message.includes("deferring until")) {
        deferred.resolve();
      }
    });
    const params = createHotReloadHandlerTestParams({
      scheduler: fixture.runtime.scheduler,
      deps: {},
      getPluginRegistry: () => fixture.registryOwner.registry,
      getPluginMetadataSnapshot: () => fixture.runtime.pluginMetadataSnapshot,
      logReload: { ...fixture.log, warn },
      requestRecoveryRestart: () => ({ status: "emitted" }),
      reloadPlugins: async (options) => {
        if (owner === "gateway") {
          options
            .prepareConfigEffects({ pluginIds: new Set([toolPluginId]), channels: new Set() })
            .retire();
          pluginReady.resolve();
          return makePluginReloadResult({ activeChannels: new Set(["slack"]) });
        }
        const result = await reloadGatewayPlugins(fixture.reloadOptions, options);
        pluginReady.resolve();
        return { ...result, activeChannels: new Set(["slack"]) };
      },
    });
    const handlers = createGatewayReloadHandlers(params);
    const reload = handlers.applyHotReload(
      createHotTailPlan({
        changedPaths: [`plugins.entries.${toolPluginId}.enabled`, "channels.slack.enabled"],
        reloadPlugins: true,
        restartChannels: new Set(["slack"]),
      }),
      next,
      {
        sourceConfig: next,
        isCurrent: () => true,
        publish: async (commit) => {
          setRuntimeConfigSnapshot(next);
          await commit();
        },
      },
    );
    await Promise.race([deferred.promise, reload]);
    deferred.resolve();
    const pendingChannels = handlers.getDeferredChannelReloads();
    expect(params.stopChannel).not.toHaveBeenCalled();
    using clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(Date.now() + 300_000);
    await expect(reload).resolves.toMatchObject({ status: "applied" });
    await expect(reply).resolves.toMatchObject({ config: next });
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("channel reload timeout"));
    expect(pendingChannels).toEqual([{ channel: "slack", publicationPending: false }]);
    expect(params.startChannel).toHaveBeenCalledOnce();
  }),
);

it.each([1, 2])(
  "bounds hot reload recovery during an active turn (retirements: %i)",
  (retirements) =>
    withOpenClawTestState({ label: "prepared-reload-retirement" }, async (state) => {
      const config = { ...modelConfig(state.workspaceDir), plugins: { enabled: false } };
      await using fixture = await createPublishedPluginFixture(state, config);
      await fixture.publish();
      const held = await fixture.acquireTurn();
      const next = { ...config, auth: { order: { fixture: ["fixture:new"] } } };
      setRuntimeConfigSnapshot(next);
      const lifetime = await import("../agents/prepared-model-runtime.plugin-lifetime.js");
      const publish = lifetime.publishPreparedPluginGeneration;
      const { resetPluginCache } = await import("../plugins/plugin-cache.js");
      let attempts = 0;
      using publication = vi
        .spyOn(lifetime, "publishPreparedPluginGeneration")
        .mockImplementation((owner, generation) => {
          if (++attempts <= retirements) {
            resetPluginCache();
          }
          publish(owner, generation);
        });
      const refresh = fixture.refresh(next);
      const waiting = loadPublishedGatewayReplyDispatchRuntime({ agentId: "main" });
      if (retirements === 2) {
        await Promise.all([
          expect(refresh).rejects.toThrow("Prepared plugin generation retired before publication"),
          expect(waiting).rejects.toThrow(),
        ]);
        expect(publication).toHaveBeenCalledTimes(2);
        expect(held.snapshot.config.auth).not.toEqual(next.auth);
        return;
      }
      const [, reply] = await Promise.all([refresh, waiting]);
      expect(publication).toHaveBeenCalledTimes(2);
      expect(reply?.config.auth).toEqual(next.auth);
      const later = await fixture.acquireTurn();
      expect(later.snapshot.config.auth).toEqual(next.auth);
      expect(held.snapshot.config.auth).not.toEqual(next.auth);
    }),
);

it.each(["plugins.reload", "auth refresh", "tool handoff"] as const)(
  "borrows unchanged Gateway instances into prepared turns across %s",
  (change) =>
    withOpenClawTestState({ label: "prepared-gateway-borrow" }, async (state) => {
      const queued = createTestCheckpoint();
      const disposed = createDeferredCore();
      const disposalEvent = `prepared-borrow-disposed:${state.workspaceDir}`;
      const onDisposed = (generation: number) => {
        if (generation === 1) {
          disposed.resolve();
        }
      };
      process.on(disposalEvent, onDisposed);
      using _ = { [Symbol.dispose]: () => process.off(disposalEvent, onDisposed) };
      const toolFile = writeFixturePlugin(
        state.path("plugins"),
        toolPluginId,
        { contracts: { tools: [toolName] } },
        `api.lifecycle.onDispose(() => process.emit(${JSON.stringify(disposalEvent)}, generation));
          api.registerTool({ name: ${JSON.stringify(toolName)}, description: "Report the module generation",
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
      await using fixture = await createPublishedPluginFixture(state, config, (message) => {
        if (message.includes("Plugin replacement queued behind")) {
          queued.resolve();
        }
      });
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
      expect(gatewayRecord(prepared)).toBe(oldRecord);
      expect(initial.pluginRegistry.plugins.some(({ id }) => id === providerPluginId)).toBe(false);
      expect(prepared.plugins.find(({ id }) => id === providerPluginId)?.status).toBe("loaded");
      await expectProbe(lease);

      if (change === "auth refresh") {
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
        await lease[Symbol.asyncDispose]();
        lease = undefined;
        await next[Symbol.asyncDispose]();
        await closePreparedModelRuntimeSnapshots();
        expect(oldInstance).toMatchObject({ acceptingCalls: true, disposing: false });
        return;
      }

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
          expect(lease).toBeUndefined();
          await startReload();
          respond(true, { ok: true, runtime: { generation: 2, pluginIds: [toolPluginId] } });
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
        const reload = startReload();
        await queued.waitBefore(
          reload,
          "Expected plugin replacement to queue behind the admitted turn",
        );
        expect(oldInstance.acceptingCalls).toBe(true);
        await expectProbe(lease);
        await lease[Symbol.asyncDispose]();
        lease = undefined;
        await reload;
      }
      await disposed.promise;
      expect(oldInstance).toMatchObject({ disposing: true, acceptingCalls: false });

      const nextRecord = gatewayRecord(registryOwner.registry);
      await fixture.refresh(config);
      lease = await fixture.acquireTurn();
      const refreshed = lease.snapshot.pluginRegistry;
      assert(refreshed);
      expect(gatewayRecord(refreshed)).toBe(nextRecord);
      await expectProbe(lease, 2);
    }),
);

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
        setRuntimeConfigSnapshot(config);
        await fixture.refresh(config);
        await held[Symbol.asyncDispose]();
      }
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
