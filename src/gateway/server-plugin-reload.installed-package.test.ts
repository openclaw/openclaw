import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAgentToolResultMiddlewareRunner } from "../agents/harness/tool-result-middleware.js";
import { retainRuntimePluginWork } from "../agents/runtime-plugin-work.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import { resolveConfigWidePluginMetadataSnapshotAsync } from "../config/io.plugin-metadata.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { validateConfigObjectWithPlugins } from "../config/validation.js";
import { NativeWorker } from "../infra/worker-native-handle.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { formatBundledPluginDevReloadWarning } from "../plugins/bundled-plugin-dev-reload.js";
import { writePersistedInstalledPluginIndex } from "../plugins/installed-plugin-index-store-write.js";
import { loadInstalledPluginIndex } from "../plugins/installed-plugin-index.js";
import type { PluginLifecycleReason } from "../plugins/lifecycle.js";
import { activatePluginRegistry } from "../plugins/loader-shared.js";
import { refreshManagedPlugins } from "../plugins/management-mutations.js";
import { listManagedPlugins } from "../plugins/management-service.js";
import { resolvePluginManifestInstallOwner } from "../plugins/manifest-install-owner.js";
import { resetPluginCache } from "../plugins/plugin-cache.js";
import { PluginInstanceDrainTimeoutError } from "../plugins/plugin-instance-error.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import { loadPluginLookUpTable } from "../plugins/plugin-lookup-table.js";
import {
  clearPluginMetadataLifecycleCaches,
  retainGatewayPluginMetadata,
} from "../plugins/plugin-metadata-lifecycle.js";
import {
  clearActivePluginRegistry,
  createPluginRegistryOwner,
  resetPluginRuntimeStateForTest,
} from "../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import {
  startPluginServices,
  type PluginServicesHandle,
} from "../plugins/services.test-support.js";
import { cleanupTrackedTempDirs, makeTrackedTempDir } from "../plugins/test-helpers/fs-fixtures.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
import { createInstalledReloadPackageWriter } from "./server-plugin-reload.installed-package.test-support.js";
import { reloadGatewayPlugins } from "./server-plugin-reload.js";
import { createGatewayPluginRuntimeGeneration } from "./server-plugin-runtime-generation.js";
import { GatewayRequestEntryLifetime } from "./server-request-entry.js";
import { createGatewaySidecarStopOwner } from "./server-sidecar-owners.js";

const cleanups: Array<() => Promise<void>> = [];
const tempDirs: string[] = [];
const logs = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

vi.mock("../plugins/host-hook-cleanup.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/host-hook-cleanup.js")>();
  return {
    ...actual,
    runPluginHostLifecycleCleanup: async (
      params: Parameters<typeof actual.runPluginHostLifecycleCleanup>[0],
    ) => {
      const record = params.registry.plugins.find((entry) => entry.id === params.pluginId);
      if (record?.id === "installed-probe") {
        observedSerialHandoffs.push({
          reason: params.reason,
          successorVersion: params.successorVersion,
          deferrable: Boolean(params.deferCleanup),
        });
      }
      return actual.runPluginHostLifecycleCleanup(params);
    },
  };
});

const observedSerialHandoffs: Array<{
  reason: string;
  successorVersion?: string;
  deferrable: boolean;
}> = [];

beforeEach(() => {
  vi.clearAllMocks();
  observedSerialHandoffs.length = 0;
  resetPluginRuntimeStateForTest();
  resetGatewayWorkAdmission();
});

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).toReversed()) {
      await cleanup();
    }
    await clearActivePluginRegistry();
  } finally {
    closeOpenClawStateDatabaseForTest();
    clearRuntimeConfigSnapshot();
    resetGatewayWorkAdmission();
    clearPluginMetadataLifecycleCaches();
    cleanupTrackedTempDirs(tempDirs);
  }
});

async function verifyInstalledPackageRetention(
  settings: "empty" | "defaulted",
  scenario?:
    | "gateway-stop"
    | "pending-disposal"
    | "candidate-disposal"
    | "recovery-disposal"
    | "mixed-recovery"
    | "active-call"
    | "worker-exit",
) {
  const cleanupRetry = scenario === "worker-exit" ? undefined : scenario;
  const bootstrap = await import("./server-plugin-bootstrap.js");
  const root = makeTrackedTempDir("openclaw-gateway-plugin-ledger-reload", tempDirs);
  const stateDir = path.join(root, "state");
  const workspaceDir = path.join(root, "workspace");
  const resourcePath = path.join(root, "exclusive-resource.lock");
  const stopFailurePath = path.join(root, "refuse-stop");
  const registrations: string[] = [];
  const poolStates: Array<{
    instance: string;
    ownVersion: string;
    poolAlive: boolean;
    deferredDisposals: number;
    disposeAttempts: number;
  }> = [];
  const observePool = (state: (typeof poolStates)[number]) => {
    poolStates.push(state);
  };
  process.on("installed-pool-register", observePool);
  cleanups.push(async () => {
    process.off("installed-pool-register", observePool);
  });
  const registrationEvent = `installed-retry-registration:${root}`;
  const capturedEntries = new Map<string, string>();
  const observeRegistration = (instance: string, filename: string) => {
    registrations.push(instance);
    capturedEntries.set(instance, filename);
  };
  if (cleanupRetry) {
    process.on(registrationEvent, observeRegistration);
    cleanups.push(async () => {
      process.off(registrationEvent, observeRegistration);
    });
  }
  const env = {
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(root, "bundled"),
  };
  fs.mkdirSync(env.OPENCLAW_BUNDLED_PLUGINS_DIR, { recursive: true });
  const usesMiddleware = settings === "empty" && !cleanupRetry;
  const writePackage = createInstalledReloadPackageWriter({
    stateDir,
    settings,
    usesMiddleware,
    cleanupFault: cleanupRetry ? { registrationEvent, resourcePath, stopFailurePath } : undefined,
  });
  await withEnvAsync(env, async () => {
    const siblingDir = writePackage("sibling");
    const writeSiblingControlUi = (build: string) => {
      const assetDir = `dist/control-ui/${build}`;
      fs.mkdirSync(path.join(siblingDir, assetDir), { recursive: true });
      fs.writeFileSync(path.join(siblingDir, assetDir, "index.js"), "export {};\n");
      fs.writeFileSync(path.join(siblingDir, assetDir, "index.css"), ":root { color: blue; }\n");
      const manifestPath = path.join(siblingDir, "openclaw.plugin.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          ...manifest,
          controlUi: { entry: `${assetDir}/index.js`, styles: [`${assetDir}/index.css`] },
        }),
      );
    };
    writeSiblingControlUi("build-a");
    const bundledDir =
      settings === "empty" && !cleanupRetry
        ? writePackage(
            "bundled-probe",
            path.join(env.OPENCLAW_BUNDLED_PLUGINS_DIR, "bundled-probe"),
          )
        : undefined;
    const healthyDir = cleanupRetry === "mixed-recovery" ? writePackage("healthy") : undefined;
    const secondaryWorkspace = path.join(root, "secondary-workspace");
    const hasWorkspacePlugin = settings === "defaulted";
    if (hasWorkspacePlugin) {
      writePackage(
        "workspace-probe",
        path.join(secondaryWorkspace, ".openclaw", "extensions", "workspace-probe"),
      );
    }
    const initialConfig: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        entries: {
          main: { workspace: workspaceDir },
          secondary: { workspace: secondaryWorkspace },
        },
      },
      plugins: {
        allow: [
          "sibling",
          ...(bundledDir ? ["bundled-probe"] : []),
          ...(healthyDir ? ["healthy"] : []),
          ...(hasWorkspacePlugin ? ["workspace-probe"] : []),
        ],
        entries: {
          sibling: { enabled: true },
          ...(bundledDir ? { "bundled-probe": { enabled: true } } : {}),
          ...(healthyDir ? { healthy: { enabled: true } } : {}),
          ...(hasWorkspacePlugin ? { "workspace-probe": { enabled: true } } : {}),
        },
        load: { paths: healthyDir ? [siblingDir, healthyDir] : [siblingDir] },
        slots: { memory: "none" },
      },
    };
    setRuntimeConfigSnapshot(initialConfig);
    const log = { ...createSubsystemLogger("gateway/plugins"), ...logs };
    const initialMetadata = await resolveConfigWidePluginMetadataSnapshotAsync({
      config: initialConfig,
      env,
    });
    expect(initialMetadata.manifestRegistry.plugins.map((plugin) => plugin.id).toSorted()).toEqual(
      [
        "sibling",
        ...(bundledDir ? ["bundled-probe"] : []),
        ...(healthyDir ? ["healthy"] : []),
        ...(hasWorkspacePlugin ? ["workspace-probe"] : []),
      ].toSorted(),
    );
    const initial = await bootstrap.prepareGatewayPluginLoad({
      pluginMetadataSnapshot: initialMetadata,
      pluginLookUpTable: loadPluginLookUpTable({
        config: initialConfig,
        workspaceDir,
        env,
        metadataSnapshot: initialMetadata,
        ambientEnvTriggers: "suppress",
      }),
      cfg: initialConfig,
      workspaceDir,
      env,
      log,
      baseMethods: [],
      ambientEnvTriggers: "suppress",
      loadIntent: "startup",
    });
    activatePluginRegistry(initial.pluginRegistry, null, "gateway-bindable", workspaceDir);
    const scheduler = createTestGatewayScheduler();
    let currentServices: PluginServicesHandle | null = await startPluginServices({
      scheduler,
      registry: initial.pluginRegistry,
      config: initialConfig,
      workspaceDir,
    });
    const owner = createGatewayPluginRuntimeGeneration({
      getServices: () => currentServices,
      setServices: (handle) => {
        currentServices = handle;
      },
    });
    const registryOwner = createPluginRegistryOwner(initial.pluginRegistry, workspaceDir);
    const metadata = retainGatewayPluginMetadata(scheduler);
    metadata.publish(initialMetadata);
    const loaded = [initial];
    let beforeAttachment: ((candidate: (typeof loaded)[number]) => void) | undefined;
    cleanups.push(async () => {
      try {
        await currentServices?.stop({
          strict: true,
          deadlineAtMs: Date.now() + 5_000,
        });
      } finally {
        for (const generation of loaded) {
          generation.retireGatewayRuntimeBindings?.();
        }
        await registryOwner.close();
        await metadata.close();
        await scheduler.stop();
      }
    });
    const runtime = {
      scheduler,
      requestEntryLifetime: new GatewayRequestEntryLifetime(),
      pluginMetadataSnapshot: initialMetadata,
      pluginRuntime: registryOwner,
      pluginWorkspaceDir: workspaceDir,
      kernel: {
        pluginRuntimeGeneration: owner,
        pluginMetadata: metadata,
        getCronService: () => runtime.runtimeState.cronState.cron,
      },
      runtimeState: { cronState: {}, gatewayLifetimeSidecars: createGatewaySidecarStopOwner() },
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
    const probe = async (id: string, serviceCalls = { starts: 1, stops: 0 }) => {
      const method = `${id}.probe`;
      const respond = vi.fn();
      const handler = runtime.pluginRuntime.registry.gatewayHandlers[method];
      assert.ok(handler, `${method} must be registered`);
      await handler({
        req: { type: "req", id: "ledger-reload", method },
        params: {},
        client: null,
        isWebchatConnect: () => false,
        respond,
        context: {} as GatewayRequestHandlerOptions["context"],
      });
      expect(respond).toHaveBeenCalledExactlyOnceWith(
        true,
        {
          helper: expect.any(String),
          instance: expect.any(String),
          ...serviceCalls,
          settings: expect.any(Object),
        },
        undefined,
        undefined,
      );
      const response = respond.mock.calls[0];
      assert.ok(response);
      return response[1];
    };
    const workspacePlugin = hasWorkspacePlugin ? await probe("workspace-probe") : undefined;
    const sibling = await probe("sibling");
    expect(sibling.settings).toEqual(settings === "defaulted" ? { mode: "auto" } : {});
    const siblingRecord = initial.pluginRegistry.plugins.find((record) => record.id === "sibling");
    const siblingHandler = initial.pluginRegistry.gatewayHandlers["sibling.probe"];
    const packageDir = writePackage("installed-probe");
    const canonicalPackageDir = fs.realpathSync(packageDir);
    const config: OpenClawConfig = {
      ...initialConfig,
      plugins: {
        ...initialConfig.plugins,
        allow: [...(initialConfig.plugins?.allow ?? []), "installed-probe"],
        entries: { ...initialConfig.plugins?.entries, "installed-probe": { enabled: true } },
      },
    };
    const writeInstall = (installedAt?: string, version = "1.0.0") =>
      writePersistedInstalledPluginIndex(
        loadInstalledPluginIndex({
          config,
          env,
          workspaceDir,
          installRecords: {
            "installed-probe": {
              source: "npm",
              spec: `installed-probe@${version}`,
              version,
              installPath: packageDir,
              ...(installedAt ? { installedAt } : {}),
            },
          },
        }),
        { env },
      );
    await writeInstall();
    fs.writeFileSync(path.join(stateDir, "openclaw.json"), JSON.stringify(config));
    const reload = async (
      nextConfig = config,
      pluginIds = ["installed-probe"],
      reason: PluginLifecycleReason = "reload",
      assertInvokerOwned?: () => void,
      sourceConfig = nextConfig,
      beforePublish?: () => void,
      refuseBeforeCommit = false,
    ) =>
      await reloadGatewayPlugins(
        {
          runtime,
          port: 0,
          log,
          loadGatewayPluginBootstrapModule: async () => bootstrap,
          prepareAttachedPluginRuntime: async (candidate, trackActivationCleanup) => {
            loaded.push(candidate);
            beforeAttachment?.(candidate);
            return {
              publish: () => {
                activatePluginRegistry(
                  candidate.pluginRegistry,
                  null,
                  "gateway-bindable",
                  workspaceDir,
                  runtime.pluginRuntime.registry,
                  trackActivationCleanup,
                );
                registryOwner.publish(candidate.pluginRegistry);
              },
              afterCommit: () => {},
            };
          },
        },
        {
          nextConfig,
          sourceConfig,
          changedPaths: [],
          prepareConfigEffects: () => ({ retire: () => {}, rollback: async () => {} }),
          assertInvokerOwned,
          pluginLifecycle: {
            reason,
            operationId: "installed-package-reload",
            pluginIds,
          },
          commitRuntime: async (publication) => {
            if (refuseBeforeCommit) {
              throw new Error("synthetic publication refused");
            }
            await publication?.beforeCommit?.();
            beforePublish?.();
            publication?.publish();
            setRuntimeConfigSnapshot(nextConfig);
            publication?.afterCommit?.();
          },
          env,
        },
      );
    const refresh = () =>
      refreshManagedPlugins({
        env,
        applyRuntime: async ({ config: nextConfig, pluginIds, reason, assertInvokerOwned }) =>
          (await reload(nextConfig, [...pluginIds], reason, assertInvokerOwned)).runtime,
      });
    const validated = validateConfigObjectWithPlugins(config, { env });
    assert.ok(validated.ok, JSON.stringify(validated));
    expect(validated.config.plugins?.entries?.sibling?.config).toEqual(sibling.settings);
    assert.ok(siblingRecord);
    const siblingInstance = getPluginInstance(siblingRecord);
    assert.ok(siblingInstance);
    const applyMiddleware = () =>
      withPluginRuntimeRegistryScope(runtime.pluginRuntime.registry, () =>
        createAgentToolResultMiddlewareRunner({ runtime: "openclaw" }).applyToolResultMiddleware({
          toolName: "exec",
          toolCallId: "installed-middleware",
          args: {},
          result: { content: [{ type: "text", text: "raw" }], details: {} },
        }),
      );
    if (usesMiddleware) {
      expect((await applyMiddleware()).content).toEqual([{ type: "text", text: "raw" }]);
    }
    using posts =
      scenario === "worker-exit" ? vi.spyOn(NativeWorker.prototype, "postMessage") : undefined;
    const releaseSiblingWork = siblingInstance.retainWork();
    let firstReceipt: Awaited<ReturnType<typeof reload>>;
    try {
      writeSiblingControlUi("build-b");
      firstReceipt = await reload(
        validated.config,
        ["installed-probe"],
        "install",
        undefined,
        config,
      );
    } finally {
      releaseSiblingWork();
    }
    if (usesMiddleware) {
      expect(
        runtime.pluginRuntime.registry.agentToolResultMiddlewares.map((entry) => entry.pluginId),
      ).toEqual(["installed-probe"]);
      expect((await applyMiddleware()).content).toEqual([{ type: "text", text: "A" }]);
    }
    if (posts) {
      const capture = posts.mock.calls.findIndex(
        ([message]) =>
          isRecord(message) &&
          isRecord(message.input) &&
          message.input.operation === "capture" &&
          message.input.rootDir === canonicalPackageDir,
      );
      const worker = posts.mock.contexts[capture];
      assert.ok(
        worker instanceof NativeWorker,
        "expected a preparation worker for the installed plugin",
      );
      const previous = await probe("installed-probe");
      await worker.terminate();
      const replacement = await reload(validated.config, ["installed-probe"]);
      expect(replacement.runtime.restartRequired ?? false).toBe(false);
      expect(replacement.runtime.warnings).toContainEqual(
        expect.stringContaining("rollback cannot restore this plugin's previous code"),
      );
      expect((await probe("installed-probe")).instance).not.toBe(previous.instance);
      expect(await probe("sibling")).toEqual(sibling);
      return;
    }
    expect(firstReceipt.runtime.pluginIds).toEqual(["installed-probe"]);
    expect(firstReceipt.runtime.warnings ?? []).not.toEqual(
      expect.arrayContaining([expect.stringContaining("retained work")]),
    );
    expect(runtime.pluginRuntime.registry.plugins.find((record) => record.id === "sibling")).toBe(
      siblingRecord,
    );
    expect(await probe("sibling")).toEqual(sibling);
    if (workspacePlugin) {
      expect(await probe("workspace-probe")).toEqual(workspacePlugin);
    }
    if (settings === "empty" && !cleanupRetry) {
      fs.appendFileSync(path.join(packageDir, "index.ts"), "\n// edited without rebuilding dist\n");
      const unbuilt = await reload();
      expect((await probe("installed-probe")).helper).toBe("A");
      expect(unbuilt.runtime.restartRequired ?? false).toBe(false);
      expect(unbuilt.runtime.generation).toBeGreaterThan(firstReceipt.runtime.generation);
      expect(unbuilt.runtime.sourceDigests).not.toEqual(firstReceipt.runtime.sourceDigests);
      expect(unbuilt.runtime.selectedEntries).toEqual({
        "installed-probe": path.join(canonicalPackageDir, "dist", "index.js"),
      });
    }
    const first = await probe("installed-probe");
    expect(first.helper).toBe("A");
    if (cleanupRetry === "mixed-recovery") {
      assert.ok(healthyDir);
      const healthy = await probe("healthy");
      const healthyRecord = runtime.pluginRuntime.registry.plugins.find(
        (record) => record.id === "healthy",
      );
      fs.writeFileSync(stopFailurePath, "fail once");
      try {
        await expect(reload()).rejects.toMatchObject({ details: { phase: "drain" } });
      } finally {
        fs.rmSync(stopFailurePath, { force: true });
      }
      expect(registrations).toEqual([first.instance]);
      expect(fs.existsSync(resourcePath)).toBe(false);
      expect(await probe("healthy")).toEqual(healthy);
      const healthyHelper = path.join(healthyDir, "dist", "helper.cjs");
      fs.writeFileSync(healthyHelper, 'module.exports = "candidate-D";');
      beforeAttachment = () => {
        fs.writeFileSync(healthyHelper, "module.exports = ;");
        beforeAttachment = undefined;
      };
      const mixedConfig: OpenClawConfig = {
        ...config,
        plugins: {
          ...config.plugins,
          entries: {
            ...config.plugins?.entries,
            "installed-probe": { enabled: true, config: { failStart: true } },
            healthy: { enabled: true, config: { candidate: true } },
          },
        },
      };
      await expect(reload(mixedConfig, ["installed-probe", "healthy"])).rejects.toMatchObject({
        details: { phase: "activate", committed: false },
      });
      const recoveredHealthy = await probe("healthy");
      expect(recoveredHealthy).toEqual({ ...healthy, instance: expect.any(String) });
      expect(recoveredHealthy.instance).not.toBe(healthy.instance);
      expect(
        runtime.pluginRuntime.registry.plugins.find((record) => record.id === "healthy"),
      ).not.toBe(healthyRecord);
      expect(
        runtime.pluginRuntime.registry.gatewayHandlers["installed-probe.probe"],
      ).toBeUndefined();
      expect(owner.getReloadStatus()).toMatchObject({
        phase: "failed",
        pluginIds: ["installed-probe"],
      });
      expect(registrations).toHaveLength(2);
      expect(fs.existsSync(resourcePath)).toBe(false);
      expect(runtime.pluginRuntime.registry.plugins.find((record) => record.id === "sibling")).toBe(
        siblingRecord,
      );
      expect(runtime.pluginRuntime.registry.gatewayHandlers["sibling.probe"]).toBe(siblingHandler);
      expect(await probe("sibling")).toEqual(sibling);
      return;
    }
    if (cleanupRetry) {
      const retiredRegistry = runtime.pluginRuntime.registry;
      const retiredRecord = retiredRegistry.plugins.find(
        (record) => record.id === "installed-probe",
      );
      assert.ok(retiredRecord);
      const retiredInstance = getPluginInstance(retiredRecord);
      assert.ok(retiredInstance);
      if (cleanupRetry === "active-call") {
        const release = createDeferredCore();
        const effectsPath = path.join(root, "completed-call.txt");
        const call = retiredInstance.run(async () => {
          await release.promise;
          fs.writeFileSync(effectsPath, "completed once");
        });
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
        let failedSettled = false;
        const failed = reload().catch((error: unknown) => {
          failedSettled = true;
          return error;
        });
        try {
          await vi.waitFor(() => expect(retiredInstance.acceptingCalls).toBe(false));
          await vi.advanceTimersByTimeAsync(5_000);
          expect(failedSettled).toBe(false);
          expect(owner.getReloadStatus()).toMatchObject({
            phase: "reloading",
            deadlineAtMs: expect.any(Number),
            reason: expect.stringContaining("admitted work"),
          });
          expect(retiredInstance.disposing).toBe(false);
          expect(retiredInstance.lifecycle.signal.aborted).toBe(false);
          expect(fs.existsSync(resourcePath)).toBe(true);
          expect(registrations).toEqual([first.instance]);
          const deadlineAtMs = owner.getReloadStatus()?.deadlineAtMs;
          assert.ok(deadlineAtMs);
          await vi.advanceTimersByTimeAsync(deadlineAtMs - Date.now());
          expect(await failed).toMatchObject({
            details: { phase: "drain", committed: false, pluginIds: ["installed-probe"] },
            message: expect.stringMatching(
              /plugin installed-probe admitted work.*previous plugin generation stays active/,
            ),
          });
          expect(owner.getReloadStatus()).toBeUndefined();
          expect(retiredInstance.acceptingCalls).toBe(true);
          expect(retiredInstance.disposing).toBe(false);
          expect(retiredInstance.lifecycle.signal.aborted).toBe(false);
          expect(runtime.pluginRuntime.registry).toBe(retiredRegistry);
          expect(registrations).toEqual([first.instance]);
          expect(fs.existsSync(resourcePath)).toBe(true);
          expect(fs.existsSync(effectsPath)).toBe(false);
          expect(retiredInstance.run(() => "still serving")).toBe("still serving");
          expect(await probe("installed-probe")).toEqual(first);
          expect(await probe("sibling")).toEqual(sibling);

          release.resolve();
          await call;
          expect(fs.readFileSync(effectsPath, "utf8")).toBe("completed once");
          expect(retiredInstance.run(() => "still serving")).toBe("still serving");
          fs.writeFileSync(
            path.join(packageDir, "dist", "helper.cjs"),
            'module.exports = "retry";',
          );
          await expect(reload()).resolves.toMatchObject({
            runtime: { pluginIds: ["installed-probe"] },
          });
          expect(owner.getReloadStatus()).toBeUndefined();
          const current = await probe("installed-probe");
          expect(current.helper).toBe("retry");
          expect(current.instance).not.toBe(first.instance);
          expect(registrations).toEqual([first.instance, current.instance]);
          expect(retiredInstance.disposing).toBe(true);
          expect(fs.readFileSync(effectsPath, "utf8")).toBe("completed once");
          expect(
            runtime.pluginRuntime.registry.plugins.find((record) => record.id === "sibling"),
          ).toBe(siblingRecord);
          expect(runtime.pluginRuntime.registry.gatewayHandlers["sibling.probe"]).toBe(
            siblingHandler,
          );
          expect(await probe("sibling")).toEqual(sibling);
        } finally {
          release.resolve();
          try {
            await call;
            await vi.advanceTimersByTimeAsync(5_000);
            await failed;
          } finally {
            vi.useRealTimers();
          }
        }
        return;
      }
      const entered = createDeferredCore();
      const release = createDeferredCore();
      let blockedInstance = retiredInstance;
      let capturedEntry: string | undefined;
      let capturedBytes: string | undefined;
      const gateDisposal = () => {
        capturedEntry = capturedEntries.get(registrations.at(-1)!);
        assert.ok(capturedEntry);
        expect(capturedEntry).not.toBe(path.join(packageDir, "dist", "index.js"));
        capturedBytes = fs.readFileSync(capturedEntry, "utf8");
        blockedInstance.onModuleDispose(async () => {
          entered.resolve();
          await release.promise;
        });
      };
      let rejectedConfig = config;
      const rejectedRuntime =
        cleanupRetry === "candidate-disposal" || cleanupRetry === "recovery-disposal";
      if (cleanupRetry === "pending-disposal") {
        gateDisposal();
      } else if (cleanupRetry === "gateway-stop") {
        fs.writeFileSync(stopFailurePath, "fail once");
      } else {
        rejectedConfig = {
          ...config,
          plugins: {
            ...config.plugins,
            entries: {
              ...config.plugins?.entries,
              "installed-probe": { enabled: true, config: { failStart: true } },
            },
          },
        };
        let attachments = 0;
        beforeAttachment = (candidate) => {
          attachments++;
          if (attachments !== (cleanupRetry === "candidate-disposal" ? 1 : 2)) {
            return;
          }
          const record = candidate.pluginRegistry.plugins.find(
            (entry) => entry.id === "installed-probe",
          );
          assert.ok(record);
          const instance = getPluginInstance(record);
          assert.ok(instance);
          blockedInstance = instance;
          gateDisposal();
          if (cleanupRetry === "recovery-disposal") {
            throw new Error("synthetic recovery attachment failed");
          }
        };
      }
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const failed = reload(rejectedConfig).catch((error: unknown) => error);
      let retry: Promise<Awaited<ReturnType<typeof reload>>> | undefined;
      try {
        if (cleanupRetry !== "gateway-stop") {
          await entered.promise;
          await vi.advanceTimersByTimeAsync(rejectedRuntime ? 10_000 : 5_000);
        }
        expect(await failed).toMatchObject({
          details: {
            phase: rejectedRuntime ? "activate" : "drain",
            committed: false,
            pluginIds: ["installed-probe"],
          },
        });
        expect(runtime.pluginRuntime.registry).toBe(retiredRegistry);
        expect(registrations).toHaveLength(
          cleanupRetry === "candidate-disposal" ? 2 : cleanupRetry === "recovery-disposal" ? 3 : 1,
        );
        const failedRegistrations = [...registrations];
        expect(() => retiredInstance.run(() => "retired dispatch")).toThrow("reloaded or disabled");
        expect(await probe("sibling")).toEqual(sibling);

        fs.rmSync(stopFailurePath, { force: true });
        fs.writeFileSync(path.join(packageDir, "dist", "helper.cjs"), 'module.exports = "retry";');
        if (cleanupRetry !== "gateway-stop") {
          assert.ok(capturedEntry);
          expect(fs.existsSync(resourcePath)).toBe(false);
          expect(fs.readFileSync(capturedEntry, "utf8")).toBe(capturedBytes);
          retry = reload();
          const pendingOutcome = retry.then(
            () => ({ accepted: true as const }),
            (error: unknown) => ({ accepted: false as const, error }),
          );
          await nextTurn();
          expect(registrations).toEqual(failedRegistrations);
          expect(fs.existsSync(resourcePath)).toBe(false);
          expect(fs.readFileSync(capturedEntry, "utf8")).toBe(capturedBytes);
          release.resolve();
          const { errors } = await blockedInstance.dispose();
          expect(errors).toHaveLength(1);
          const timeout = errors[0];
          assert.ok(timeout instanceof PluginInstanceDrainTimeoutError);
          await timeout.settled;
          expect(fs.existsSync(capturedEntry)).toBe(false);
          const outcome = await pendingOutcome;
          if (!outcome.accepted) {
            expect(outcome.error).toMatchObject({ details: { committed: false } });
            retry = reload();
          }
        } else {
          expect(fs.existsSync(resourcePath)).toBe(false);
          retry = reload();
        }
        await expect(retry).resolves.toMatchObject({ runtime: { pluginIds: ["installed-probe"] } });
        const current = await probe("installed-probe");
        expect(current.helper).toBe("retry");
        expect(current.instance).not.toBe(first.instance);
        expect(registrations).toEqual([...failedRegistrations, current.instance]);
        expect(fs.existsSync(resourcePath)).toBe(true);
        expect(
          runtime.pluginRuntime.registry.plugins.find((record) => record.id === "sibling"),
        ).toBe(siblingRecord);
        expect(runtime.pluginRuntime.registry.gatewayHandlers["sibling.probe"]).toBe(
          siblingHandler,
        );
        expect(await probe("sibling")).toEqual(sibling);
      } finally {
        fs.rmSync(stopFailurePath, { force: true });
        release.resolve();
        await Promise.allSettled([
          failed,
          retry,
          retiredInstance.dispose(),
          blockedInstance.dispose(),
        ]);
        vi.useRealTimers();
      }
      return;
    }
    const unchangedReceipt = await refresh();
    expect(await probe("installed-probe")).toEqual(first);
    expect(await probe("sibling")).toEqual(sibling);
    expect(unchangedReceipt.application.pluginIds).toEqual([]);

    fs.writeFileSync(path.join(packageDir, "dist", "helper.cjs"), 'module.exports = "B";');
    await writeInstall("2026-09-07T00:00:00.000Z");
    const changedReceipt = await refresh();
    expect(runtime.pluginMetadataSnapshot?.index.installRecords["installed-probe"]).toMatchObject({
      installedAt: "2026-09-07T00:00:00.000Z",
    });
    const selectedManifest = runtime.pluginMetadataSnapshot?.manifestRegistry.plugins.find(
      (record) => record.id === "installed-probe",
    );
    assert.ok(selectedManifest);
    expect(resolvePluginManifestInstallOwner(selectedManifest)).toBe("installed-probe");
    const updated = await probe("installed-probe");
    expect(updated.helper).toBe("B");
    expect(updated.instance).not.toBe(first.instance);
    expect(changedReceipt.application.pluginIds).toEqual(["installed-probe"]);
    expect(await probe("sibling")).toEqual(sibling);

    const handoffsBeforeSecond = observedSerialHandoffs.length;
    const secondReceipt = await reload();
    const second = await probe("installed-probe");
    expect(observedSerialHandoffs.slice(handoffsBeforeSecond)).toEqual([
      { reason: "restart", successorVersion: "1.0.0", deferrable: true },
    ]);
    expect(second.helper).toBe("B");
    expect(second.instance).not.toBe(updated.instance);
    expect(secondReceipt.runtime.pluginIds).toEqual(["installed-probe"]);
    expect(secondReceipt.runtime.sourceDigests).toEqual(changedReceipt.application.sourceDigests);
    assert.ok(firstReceipt.runtime && secondReceipt.runtime);
    expect(secondReceipt.runtime.generation).toBeGreaterThan(firstReceipt.runtime.generation);
    expect(firstReceipt.runtime.sourceDigests?.["installed-probe"]).toEqual(expect.any(String));
    expect(secondReceipt.runtime.sourceDigests?.["installed-probe"]).not.toBe(
      firstReceipt.runtime.sourceDigests?.["installed-probe"],
    );

    fs.writeFileSync(path.join(packageDir, "dist", "helper.cjs"), 'module.exports = "C";');
    const sourceOnlyRefresh = await refresh();
    expect(sourceOnlyRefresh.application.pluginIds).toEqual([]);
    expect(await probe("installed-probe")).toEqual(second);
    const sourceOnlyReload = await reload();
    const current = await probe("installed-probe");
    expect(current.helper).toBe("C");
    expect(current.instance).not.toBe(second.instance);
    expect(sourceOnlyReload.runtime.pluginIds).toEqual(["installed-probe"]);
    expect(sourceOnlyReload.runtime.sourceDigests).not.toEqual(secondReceipt.runtime.sourceDigests);

    const lastGoodRegistry = runtime.pluginRuntime.registry;
    const handoffsBeforeSyntaxError = observedSerialHandoffs.length;
    fs.writeFileSync(path.join(packageDir, "dist", "helper.cjs"), "module.exports = ;");
    await expect(reload()).rejects.toMatchObject({
      details: { phase: "activate", committed: false, pluginIds: ["installed-probe"] },
    });
    expect(runtime.pluginRuntime.registry).not.toBe(lastGoodRegistry);
    const syntaxRecovery = await probe("installed-probe");
    expect(syntaxRecovery).toEqual({ ...current, instance: expect.any(String) });
    expect(syntaxRecovery.instance).not.toBe(current.instance);
    expect(observedSerialHandoffs.slice(handoffsBeforeSyntaxError)).toEqual([
      { reason: "restart", successorVersion: "1.0.0", deferrable: true },
    ]);
    expect(runtime.pluginRuntime.registry.plugins.find((record) => record.id === "sibling")).toBe(
      siblingRecord,
    );
    expect(runtime.pluginRuntime.registry.gatewayHandlers["sibling.probe"]).toBe(siblingHandler);
    expect(await probe("sibling")).toEqual(sibling);

    fs.writeFileSync(path.join(packageDir, "dist", "helper.cjs"), 'module.exports = "C";');
    const rejectedConfig: OpenClawConfig = {
      ...config,
      plugins: {
        ...config.plugins,
        entries: {
          ...config.plugins?.entries,
          "installed-probe": { enabled: true, config: { failStart: true } },
        },
      },
    };
    const handoffsBeforeStartFailure = observedSerialHandoffs.length;
    await expect(reload(rejectedConfig, [])).rejects.toMatchObject({
      details: { phase: "activate", committed: false, pluginIds: ["installed-probe"] },
    });
    const activationRecoveryRegistry = runtime.pluginRuntime.registry;
    expect(activationRecoveryRegistry).not.toBe(lastGoodRegistry);
    const activationRecovery = await probe("installed-probe");
    expect(activationRecovery).toEqual({ ...current, instance: expect.any(String) });
    expect(activationRecovery.instance).not.toBe(syntaxRecovery.instance);
    expect(observedSerialHandoffs.slice(handoffsBeforeStartFailure)).toEqual([
      { reason: "restart", successorVersion: "1.0.0", deferrable: true },
    ]);
    expect(await probe("sibling")).toEqual(sibling);
    const invalidSettings: OpenClawConfig = {
      ...config,
      plugins: {
        ...config.plugins,
        entries: { ...config.plugins?.entries, sibling: { enabled: true, config: { mode: 42 } } },
      },
    };
    await expect(reload(invalidSettings, [])).rejects.toMatchObject({
      details: { phase: "prepare", committed: false },
    });
    expect(runtime.pluginRuntime.registry).toBe(activationRecoveryRegistry);
    expect(await probe("sibling")).toEqual(sibling);
    const changedSettings: OpenClawConfig = {
      ...config,
      plugins: {
        ...config.plugins,
        entries: {
          ...config.plugins?.entries,
          "installed-probe": { enabled: true, config: { label: "changed" } },
        },
      },
    };
    const configReceipt = await reload(changedSettings, []);
    expect(configReceipt.runtime.pluginIds).toEqual(["installed-probe"]);
    const configured = await probe("installed-probe");
    expect(configured.instance).not.toBe(current.instance);
    expect(configured.settings).toEqual({ label: "changed" });
    expect(await probe("sibling")).toEqual(sibling);
    if (settings === "empty") {
      const listedVersion = async () =>
        (
          await listManagedPlugins({
            config: changedSettings,
            env,
            officialCatalog: { entries: [] },
          })
        ).plugins.find((plugin) => plugin.id === "installed-probe")?.version;
      expect(await listedVersion()).toBe("1.0.0");
      const previousRegistry = runtime.pluginRuntime.registry;
      const previousRecord = previousRegistry.plugins.find(
        (record) => record.id === "installed-probe",
      );
      assert.ok(previousRecord);
      const previousInstance = getPluginInstance(previousRecord);
      assert.ok(previousInstance);
      const finishFirstRun = retainRuntimePluginWork([previousRegistry]);
      expect(await probe("installed-probe")).toEqual(configured);
      const finishSecondRun = retainRuntimePluginWork([previousRegistry]);
      const packageManifestPath = path.join(packageDir, "package.json");
      const packageManifest = JSON.parse(fs.readFileSync(packageManifestPath, "utf8"));
      fs.writeFileSync(
        packageManifestPath,
        JSON.stringify({ ...packageManifest, version: "1.1.0" }),
      );
      await writeInstall("2026-09-08T00:00:00.000Z", "1.1.0");
      const drainEntered = createDeferredCore();
      const wait = previousInstance.waitForRetainedWork.bind(previousInstance);
      const observation = vi
        .spyOn(previousInstance, "waitForRetainedWork")
        .mockImplementation((...args) => {
          const draining = wait(...args);
          drainEntered.resolve();
          return draining;
        });
      const replacing = reload(changedSettings);
      void replacing.catch(drainEntered.reject);
      try {
        await drainEntered.promise;
        expect(owner.getReloadStatus()).toMatchObject({
          phase: "reloading",
          reason: expect.stringContaining("queued behind 2 retained work"),
        });
        expect(await listedVersion()).toBe("1.0.0");
        expect(await probe("installed-probe")).toEqual(configured);
        finishFirstRun();
        expect(await probe("installed-probe")).toEqual(configured);
        expect(runtime.pluginRuntime.registry).toBe(previousRegistry);
        expect(previousInstance.disposing).toBe(false);
        finishSecondRun();
        await expect(replacing).resolves.toMatchObject({
          runtime: { pluginIds: ["installed-probe"] },
        });
        const finishNewRun = retainRuntimePluginWork([runtime.pluginRuntime.registry]);
        try {
          const upgraded = await probe("installed-probe");
          expect(upgraded).toEqual({ ...configured, instance: expect.any(String) });
          expect(upgraded.instance).not.toBe(configured.instance);
          expect(await listedVersion()).toBe("1.1.0");
          expect(previousInstance.disposing).toBe(true);
          expect(owner.getReloadStatus()).toBeUndefined();
          expect(await probe("sibling")).toEqual(sibling);
        } finally {
          finishNewRun();
        }
      } finally {
        finishFirstRun();
        finishSecondRun();
        observation.mockRestore();
        await replacing.catch(() => {});
      }
    }
    if (workspacePlugin) {
      expect(await probe("workspace-probe")).toEqual(workspacePlugin);
    }
    if (bundledDir) {
      expect((await probe("bundled-probe")).helper).toBe("A");
      const originalBundled = await probe("bundled-probe");
      const unchangedBundled = await reload(changedSettings, ["bundled-probe"]);
      expect(unchangedBundled.runtime.restartRequired).toBe(true);
      const freshBundled = await probe("bundled-probe", { starts: 2, stops: 1 });
      expect(freshBundled).toMatchObject({
        helper: "A",
        instance: originalBundled.instance,
      });
      fs.writeFileSync(path.join(bundledDir, "dist", "helper.cjs"), 'module.exports = "B";');
      const bundledReload = await reload(changedSettings, ["bundled-probe"]);
      expect(await probe("bundled-probe", { starts: 3, stops: 2 })).toMatchObject({ helper: "A" });
      expect(bundledReload.runtime.restartRequired).toBe(true);
      expect(bundledReload.runtime.pluginIds).toEqual(["bundled-probe"]);
      expect(bundledReload.runtime.generation).toBeGreaterThan(configReceipt.runtime.generation);
      const repeatedBundled = await reload(changedSettings, ["bundled-probe"]);
      expect(repeatedBundled.runtime.restartRequired).toBe(true);
      expect(await probe("bundled-probe", { starts: 4, stops: 3 })).toMatchObject({ helper: "A" });
      expect(await probe("sibling")).toEqual(sibling);

      vi.stubEnv("OPENCLAW_DEV_RELOAD_BUNDLED_PLUGINS", "1");
      try {
        const devReload = await reload(changedSettings, ["bundled-probe"]);
        expect(devReload.runtime.restartRequired).toBeUndefined();
        expect(devReload.runtime.warnings).toContain(
          formatBundledPluginDevReloadWarning("bundled-probe"),
        );
        const devBundled = await probe("bundled-probe");
        expect(devBundled.helper).toBe("B");
        expect(devBundled.instance).not.toBe(originalBundled.instance);
        fs.writeFileSync(path.join(bundledDir, "dist", "helper.cjs"), 'module.exports = "C";');
        const repeatedDevReload = await reload(changedSettings, ["bundled-probe"]);
        expect(repeatedDevReload.runtime.restartRequired).toBeUndefined();
        expect(await probe("bundled-probe")).toMatchObject({ helper: "C" });
        expect(await probe("sibling")).toEqual(sibling);
      } finally {
        vi.unstubAllEnvs();
      }
    }
    const beforeCrossVersion = poolStates.at(-1)!;
    assert.ok(beforeCrossVersion);
    writePackage("installed-probe", packageDir, "2.0.0");
    await writeInstall("2026-09-09T00:00:00.000Z", "2.0.0");
    await expect(reload(rejectedConfig, ["installed-probe"])).rejects.toMatchObject({
      details: { phase: "activate", committed: false, pluginIds: ["installed-probe"] },
    });
    expect(beforeCrossVersion.poolAlive).toBe(true);
    expect(beforeCrossVersion.deferredDisposals).toBe(0);
    const recoveredPool = poolStates.at(-1)!;
    assert.ok(recoveredPool);
    expect(recoveredPool.instance).not.toBe(beforeCrossVersion.instance);
    expect(recoveredPool.ownVersion).toBe(beforeCrossVersion.ownVersion);
    expect(recoveredPool.poolAlive).toBe(true);
    let poolAliveAtCommit: boolean | undefined;
    await expect(
      reload(config, ["installed-probe"], "reload", undefined, config, () => {
        poolAliveAtCommit = recoveredPool.poolAlive;
      }),
    ).resolves.toMatchObject({ runtime: { pluginIds: ["installed-probe"] } });
    expect(poolAliveAtCommit).toBe(false);
    expect(recoveredPool.deferredDisposals).toBe(1);
    expect(poolStates.at(-1)).toMatchObject({ ownVersion: "2.0.0", poolAlive: true });
  });
}

it("keeps the outgoing cross-version pool alive when publication is refused after services start", () =>
  verifyCrossVersionPublicationBoundary("refused"));

it("fences normal rollback when deferred outgoing teardown fails or times out", () =>
  verifyCrossVersionPublicationBoundary("teardown-failure"));

async function verifyCrossVersionPublicationBoundary(mode: "refused" | "teardown-failure") {
  const bootstrap = await import("./server-plugin-bootstrap.js");
  const root = makeTrackedTempDir(`openclaw-gateway-plugin-cross-version-${mode}`, tempDirs);
  const stateDir = path.join(root, "state");
  const workspaceDir = path.join(root, "workspace");
  const env = {
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(root, "bundled"),
  };
  fs.mkdirSync(env.OPENCLAW_BUNDLED_PLUGINS_DIR, { recursive: true });
  const writePackage = createInstalledReloadPackageWriter({
    stateDir,
    settings: "empty",
    usesMiddleware: false,
  });
  const packageDir = writePackage("installed-probe");
  const config: OpenClawConfig = {
    agents: { ownership: "explicit", entries: { main: { workspace: workspaceDir } } },
    plugins: {
      allow: ["installed-probe"],
      entries: { "installed-probe": { enabled: true } },
      slots: { memory: "none" },
    },
  };
  const writeInstall = async (version: string, installedAt: string) =>
    writePersistedInstalledPluginIndex(
      loadInstalledPluginIndex({
        config,
        env,
        workspaceDir,
        installRecords: {
          "installed-probe": {
            source: "npm",
            spec: `installed-probe@${version}`,
            version,
            installPath: packageDir,
            installedAt,
          },
        },
      }),
      { env },
    );
  await writeInstall("1.0.0", "2026-09-07T00:00:00.000Z");
  fs.writeFileSync(path.join(stateDir, "openclaw.json"), JSON.stringify(config));
  const poolStates: Array<{
    instance: string;
    ownVersion: string;
    poolAlive: boolean;
    deferredDisposals: number;
    disposeAttempts: number;
  }> = [];
  const observePool = (state: (typeof poolStates)[number]) => {
    poolStates.push(state);
  };
  process.on("installed-pool-register", observePool);
  cleanups.push(async () => {
    process.off("installed-pool-register", observePool);
  });
  const metadataState = resolveGlobalSingleton<{ owner?: unknown }>(
    Symbol.for("openclaw.gatewayPluginMetadataOwner"),
    () => ({}),
  );
  await withEnvAsync(env, async () => {
    setRuntimeConfigSnapshot(config);
    const log = { ...createSubsystemLogger("gateway/plugins"), ...logs };
    const initialMetadata = await resolveConfigWidePluginMetadataSnapshotAsync({ config, env });
    const initial = await bootstrap.prepareGatewayPluginLoad({
      pluginMetadataSnapshot: initialMetadata,
      pluginLookUpTable: loadPluginLookUpTable({
        config,
        workspaceDir,
        env,
        metadataSnapshot: initialMetadata,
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
    const scheduler = createTestGatewayScheduler();
    let currentServices: PluginServicesHandle | null = await startPluginServices({
      scheduler,
      registry: initial.pluginRegistry,
      config,
      workspaceDir,
    });
    const owner = createGatewayPluginRuntimeGeneration({
      getServices: () => currentServices,
      setServices: (handle) => {
        currentServices = handle;
      },
    });
    const registryOwner = createPluginRegistryOwner(initial.pluginRegistry, workspaceDir);
    const metadata = retainGatewayPluginMetadata(scheduler);
    metadata.publish(initialMetadata);
    const loaded = [initial];
    cleanups.push(async () => {
      try {
        await currentServices?.stop({ strict: true, deadlineAtMs: Date.now() + 5_000 });
      } finally {
        for (const generation of loaded) {
          generation.retireGatewayRuntimeBindings?.();
        }
        await registryOwner.close();
        if (mode === "refused") {
          await metadata.close();
        } else {
          await expect(metadata.close()).rejects.toMatchObject({
            name: "PluginRuntimeCloseRetainedError",
          });
          delete metadataState.owner;
          resetPluginCache();
        }
        await scheduler.stop();
      }
    });
    const runtime = {
      scheduler,
      requestEntryLifetime: new GatewayRequestEntryLifetime(),
      pluginMetadataSnapshot: initialMetadata,
      pluginRuntime: registryOwner,
      pluginWorkspaceDir: workspaceDir,
      kernel: { pluginRuntimeGeneration: owner, pluginMetadata: metadata },
      runtimeState: { cronState: {}, gatewayLifetimeSidecars: createGatewaySidecarStopOwner() },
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
    const reload = async (refuseBeforeCommit = false) => {
      const candidate = await bootstrap.prepareGatewayPluginLoad({
        pluginMetadataSnapshot: initialMetadata,
        pluginLookUpTable: loadPluginLookUpTable({
          config,
          workspaceDir,
          env,
          metadataSnapshot: initialMetadata,
          ambientEnvTriggers: "suppress",
        }),
        cfg: config,
        workspaceDir,
        env,
        log,
        baseMethods: [],
        ambientEnvTriggers: "suppress",
        loadIntent: "replacement",
        previousRegistry: runtime.pluginRuntime.registry,
      });
      loaded.push(candidate);
      return reloadGatewayPlugins(
        {
          runtime,
          port: 0,
          log,
          loadGatewayPluginBootstrapModule: async () => bootstrap,
          prepareAttachedPluginRuntime: async (loadedCandidate, trackActivationCleanup) => ({
            publish: () => {
              activatePluginRegistry(
                loadedCandidate.pluginRegistry,
                null,
                "gateway-bindable",
                workspaceDir,
                runtime.pluginRuntime.registry,
                trackActivationCleanup,
              );
              registryOwner.publish(loadedCandidate.pluginRegistry);
            },
            afterCommit: () => {},
          }),
        },
        {
          nextConfig: config,
          sourceConfig: config,
          changedPaths: [],
          prepareConfigEffects: () => ({ retire: () => {}, rollback: async () => {} }),
          pluginLifecycle: {
            reason: "reload",
            operationId: `cross-version-${mode}`,
            pluginIds: ["installed-probe"],
          },
          commitRuntime: async (publication) => {
            if (refuseBeforeCommit) {
              throw new Error("synthetic publication refused");
            }
            await publication?.beforeCommit?.();
            publication?.publish();
            setRuntimeConfigSnapshot(config);
            publication?.afterCommit?.();
          },
          env,
        },
      );
    };
    try {
      const v1 = poolStates.at(-1)!;
      writePackage("installed-probe", packageDir, "2.0.0");
      await writeInstall("2.0.0", "2026-09-08T00:00:00.000Z");

      if (mode === "refused") {
        await expect(reload(true)).rejects.toMatchObject({
          details: { committed: false, pluginIds: ["installed-probe"] },
        });
        expect(v1).toMatchObject({ poolAlive: true, deferredDisposals: 0, disposeAttempts: 0 });
        const recovered = poolStates.at(-1)!;
        expect(recovered).toMatchObject({
          ownVersion: "1.0.0",
          poolAlive: true,
          deferredDisposals: 0,
          disposeAttempts: 0,
        });
        expect(recovered.instance).not.toBe(v1.instance);

        await expect(reload()).resolves.toMatchObject({
          runtime: { pluginIds: ["installed-probe"] },
        });
        expect(recovered).toMatchObject({
          poolAlive: false,
          deferredDisposals: 1,
          disposeAttempts: 1,
        });
        expect(poolStates.at(-1)).toMatchObject({ ownVersion: "2.0.0", poolAlive: true });
        return;
      }

      vi.stubEnv("INSTALLED_PROBE_DISPOSE_MODE", "throw");
      await expect(reload()).rejects.toMatchObject({
        details: { committed: false, pluginIds: ["installed-probe"] },
      });
      expect(v1).toMatchObject({ poolAlive: true, deferredDisposals: 0, disposeAttempts: 1 });
      expect(poolStates).toHaveLength(2);
      expect(poolStates[0]).toBe(v1);
      expect(poolStates[1]).toMatchObject({ ownVersion: "2.0.0" });
    } finally {
      vi.unstubAllEnvs();
      vi.useRealTimers();
    }
  });
}

it.each(["empty", "defaulted"] as const)(
  "loads installed package roots and retains a sibling with %s runtime config",
  (settings) => verifyInstalledPackageRetention(settings),
);

it.each(["gateway-stop", "pending-disposal", "candidate-disposal", "recovery-disposal"] as const)(
  "retries a real installed plugin after %s cleanup failure without restarting its sibling",
  (cleanupRetry) => verifyInstalledPackageRetention("empty", cleanupRetry),
);

it("recovers a healthy changed plugin from captured code while excluding a previously retired plugin", () =>
  verifyInstalledPackageRetention("empty", "mixed-recovery"));

it("retries after an admitted call outlasts the replacement deadline without restarting its sibling", () =>
  verifyInstalledPackageRetention("empty", "active-call"));

it("reloads an installed plugin after its preparation worker exits", () =>
  verifyInstalledPackageRetention("defaulted", "worker-exit"));
