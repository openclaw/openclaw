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
import { writePersistedInstalledPluginIndex } from "../plugins/installed-plugin-index-store-write.js";
import { loadInstalledPluginIndex } from "../plugins/installed-plugin-index.js";
import type { PluginLifecycleReason } from "../plugins/lifecycle.js";
import { activatePluginRegistry } from "../plugins/loader-shared.js";
import { refreshManagedPlugins } from "../plugins/management-mutations.js";
import { listManagedPlugins } from "../plugins/management-service.js";
import { resolvePluginManifestInstallOwner } from "../plugins/manifest-install-owner.js";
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
import { setPluginEnabledInConfig } from "../plugins/toggle-config.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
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

beforeEach(() => {
  vi.clearAllMocks();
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
    | "worker-exit"
    | "gateway-stop"
    | "pending-disposal"
    | "candidate-disposal"
    | "recovery-disposal"
    | "mixed-recovery",
) {
  const cleanupRetry = scenario && scenario !== "worker-exit" ? scenario : undefined;
  const bootstrap = await import("./server-plugin-bootstrap.js");
  const root = makeTrackedTempDir("openclaw-gateway-plugin-ledger-reload", tempDirs);
  const stateDir = path.join(root, "state");
  const workspaceDir = path.join(root, "workspace");
  const resourcePath = path.join(root, "exclusive-resource.lock");
  const stopFailurePath = path.join(root, "refuse-stop");
  const registrations: string[] = [];
  const capturedEntries = new Map<string, string>();
  const registrationEvent = `installed-retry-registration:${root}`;
  if (cleanupRetry) {
    const observe = (instance: string, filename: string) => {
      registrations.push(instance);
      capturedEntries.set(instance, filename);
    };
    process.on(registrationEvent, observe);
    cleanups.push(async () => {
      process.off(registrationEvent, observe);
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
    const config: OpenClawConfig = {
      ...initialConfig,
      plugins: {
        ...initialConfig.plugins,
        allow: [...(initialConfig.plugins?.allow ?? []), "installed-probe"],
        entries: { ...initialConfig.plugins?.entries, "installed-probe": { enabled: true } },
      },
    };
    // Managed npm roots live outside discovery directories and are owned by the persisted ledger.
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
    let beforeAttachment: ((candidate: (typeof loaded)[number]) => void) | undefined;
    let beforePublication: (() => void) | undefined;
    const reload = async (
      nextConfig = config,
      pluginIds = ["installed-probe"],
      reason: PluginLifecycleReason = "reload",
      assertInvokerOwned?: () => void,
      sourceConfig = nextConfig,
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
            beforePublication?.();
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
    // Startup uses authored config; the first install applies a validated runtime snapshot.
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
          message.input.rootDir === packageDir,
      );
      const worker = posts.mock.contexts[capture];
      assert.ok(
        worker instanceof NativeWorker,
        "expected a preparation worker for the installed plugin",
      );
      const previous = await probe("installed-probe");
      await worker.terminate();
      const replacement = await reload(validated.config, ["installed-probe"]);
      expect(replacement.runtime.restartRequired).toBe(true);
      expect((await probe("installed-probe")).instance).toBe(previous.instance);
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
      expect(unbuilt.runtime.restartRequired).toBe(true);
      expect(unbuilt.runtime.generation).toBe(firstReceipt.runtime.generation);
      expect(unbuilt.runtime.sourceDigests).toEqual(firstReceipt.runtime.sourceDigests);
      expect(unbuilt.runtime.selectedEntries).toEqual({
        "installed-probe": path.join(packageDir, "dist", "index.js"),
      });
    }
    const first = await probe("installed-probe");
    expect(first.helper).toBe("A");
    if (cleanupRetry === "mixed-recovery") {
      assert(healthyDir);
      await reload(setPluginEnabledInConfig(config, "installed-probe", false));
      const healthy = await probe("healthy");
      const healthyRecord = runtime.pluginRuntime.registry.plugins.find(
        ({ id }) => id === "healthy",
      );
      const healthyHelper = path.join(healthyDir, "dist", "helper.cjs");
      fs.writeFileSync(healthyHelper, 'module.exports = "candidate-D";');
      beforeAttachment = () => {
        fs.writeFileSync(healthyHelper, "module.exports = ;");
        beforeAttachment = undefined;
      };
      const mixedConfig = setPluginEnabledInConfig(config, "healthy", false);
      mixedConfig.plugins!.entries!["installed-probe"]!.config = { failStart: true };
      await expect(reload(mixedConfig, ["installed-probe", "healthy"])).rejects.toMatchObject({
        details: { phase: "activate", committed: false },
      });
      const recoveredHealthy = await probe("healthy");
      expect(recoveredHealthy).toEqual({ ...healthy, instance: expect.any(String) });
      expect(recoveredHealthy.instance).not.toBe(healthy.instance);
      expect(runtime.pluginRuntime.registry.plugins.find(({ id }) => id === "healthy")).not.toBe(
        healthyRecord,
      );
      expect(
        runtime.pluginRuntime.registry.gatewayHandlers["installed-probe.probe"],
      ).toBeUndefined();
      expect(fs.existsSync(resourcePath)).toBe(false);
      expect(runtime.pluginRuntime.registry.plugins.find(({ id }) => id === "sibling")).toBe(
        siblingRecord,
      );
      expect(runtime.pluginRuntime.registry.gatewayHandlers["sibling.probe"]).toBe(siblingHandler);
      expect(await probe("sibling")).toEqual(sibling);
      return;
    }
    if (cleanupRetry) {
      const disabled = setPluginEnabledInConfig(config, "installed-probe", false);
      const oldRegistry = runtime.pluginRuntime.registry;
      const oldInstance = getPluginInstance(
        oldRegistry.plugins.find(({ id }) => id === "installed-probe")!,
      );
      assert(oldInstance);
      const entered = createDeferredCore();
      const release = createDeferredCore();
      let blockedInstance = oldInstance;
      let capturedEntry: string | undefined;
      let capturedBytes: string | undefined;
      const gateDisposal = () => {
        capturedEntry = capturedEntries.get(registrations.at(-1)!);
        assert(capturedEntry);
        expect(capturedEntry).not.toBe(path.join(packageDir, "dist", "index.js"));
        capturedBytes = fs.readFileSync(capturedEntry, "utf8");
        blockedInstance.onModuleDispose(async () => {
          entered.resolve();
          await release.promise;
        });
      };
      let target = disabled;
      if (cleanupRetry === "candidate-disposal") {
        await reload(disabled);
        target = setPluginEnabledInConfig(config, "installed-probe", true);
        target.plugins!.entries!["installed-probe"]!.config = { failStart: true };
        beforeAttachment = (candidate) => {
          beforeAttachment = undefined;
          blockedInstance = getPluginInstance(
            candidate.pluginRegistry.plugins.find(({ id }) => id === "installed-probe")!,
          )!;
          gateDisposal();
        };
      } else if (cleanupRetry === "recovery-disposal") {
        beforePublication = () => {
          beforePublication = undefined;
          throw new Error("synthetic removal publication failed");
        };
        let attachments = 0;
        beforeAttachment = (candidate) => {
          if (++attachments !== 2) return;
          beforeAttachment = undefined;
          blockedInstance = getPluginInstance(
            candidate.pluginRegistry.plugins.find(({ id }) => id === "installed-probe")!,
          )!;
          gateDisposal();
          throw new Error("synthetic recovery attachment failed");
        };
      } else if (cleanupRetry === "pending-disposal") {
        gateDisposal();
      } else {
        fs.writeFileSync(stopFailurePath, "fail once");
      }
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const operation = reload(target).catch((error: unknown) => error);
      try {
        if (cleanupRetry !== "gateway-stop") {
          await Promise.race([
            entered.promise,
            operation.then((result) => {
              if (result instanceof Error) throw result;
            }),
          ]);
          await vi.advanceTimersByTimeAsync(15_000);
        }
        const result = await operation;
        if (cleanupRetry === "candidate-disposal" || cleanupRetry === "recovery-disposal") {
          expect(result).toMatchObject({ details: { phase: "activate", committed: false } });
        } else {
          expect(result).toMatchObject({ runtime: { pluginIds: ["installed-probe"] } });
          expect(result).toMatchObject({
            runtime: { warnings: expect.arrayContaining([expect.any(String)]) },
          });
        }
        expect(await probe("sibling")).toEqual(sibling);
        fs.rmSync(stopFailurePath, { force: true });
        if (cleanupRetry !== "gateway-stop") {
          assert(capturedEntry);
          expect(fs.existsSync(resourcePath)).toBe(false);
          expect(fs.readFileSync(capturedEntry, "utf8")).toBe(capturedBytes);
          const count = registrations.length;
          const retry = reload(config).catch((error: unknown) => error);
          await nextTurn();
          expect(registrations).toHaveLength(count);
          expect(fs.readFileSync(capturedEntry, "utf8")).toBe(capturedBytes);
          release.resolve();
          const { errors } = await blockedInstance.dispose();
          expect(errors).toContainEqual(expect.any(PluginInstanceDrainTimeoutError));
          for (const error of errors) {
            if (error instanceof PluginInstanceDrainTimeoutError) await error.settled;
          }
          expect(fs.existsSync(capturedEntry)).toBe(false);
          await retry;
        }
        // Clear a failed recovery's retired record before first activation.
        await reload(disabled);
        fs.writeFileSync(path.join(packageDir, "dist", "helper.cjs"), 'module.exports = "retry";');
        await expect(reload(config)).resolves.toMatchObject({
          runtime: { pluginIds: ["installed-probe"] },
        });
        expect((await probe("installed-probe")).helper).toBe("retry");
        expect(fs.existsSync(resourcePath)).toBe(true);
        expect(runtime.pluginRuntime.registry.plugins.find(({ id }) => id === "sibling")).toBe(
          siblingRecord,
        );
        expect(runtime.pluginRuntime.registry.gatewayHandlers["sibling.probe"]).toBe(
          siblingHandler,
        );
        expect(await probe("sibling")).toEqual(sibling);
      } finally {
        release.resolve();
        fs.rmSync(stopFailurePath, { force: true });
        await operation;
        vi.useRealTimers();
      }
      return;
    }
    const unchangedReceipt = await refresh();
    expect(await probe("installed-probe")).toEqual(first);
    expect(await probe("sibling")).toEqual(sibling);
    expect(unchangedReceipt.application.pluginIds).toEqual([]);

    // Same-version reinstall changes the committed install input, not the manifest.
    fs.writeFileSync(path.join(packageDir, "dist", "helper.cjs"), 'module.exports = "B";');
    const lastGoodMetadata = runtime.pluginMetadataSnapshot;
    await writeInstall("2026-09-07T00:00:00.000Z");
    const changedReceipt = await refresh();
    expect(runtime.pluginMetadataSnapshot).toBe(lastGoodMetadata);
    const selectedManifest = runtime.pluginMetadataSnapshot?.manifestRegistry.plugins.find(
      (record) => record.id === "installed-probe",
    );
    assert.ok(selectedManifest);
    expect(resolvePluginManifestInstallOwner(selectedManifest)).toBe("installed-probe");
    const updated = await probe("installed-probe");
    expect(updated).toEqual(first);
    expect(changedReceipt.application.pluginIds).toEqual(["installed-probe"]);
    expect(changedReceipt.application.restartRequired).toBe(true);
    expect(await probe("sibling")).toEqual(sibling);

    // Explicit reload cannot release an exclusive predecessor's resources either.
    const secondReceipt = await reload();
    const second = await probe("installed-probe");
    expect(second).toEqual(first);
    expect(secondReceipt.runtime.pluginIds).toEqual(["installed-probe"]);
    expect(secondReceipt.runtime.sourceDigests).toEqual(changedReceipt.application.sourceDigests);
    assert.ok(firstReceipt.runtime && secondReceipt.runtime);
    expect(secondReceipt.runtime.generation).toBe(changedReceipt.application.generation);
    expect(firstReceipt.runtime.sourceDigests?.["installed-probe"]).toEqual(expect.any(String));
    expect(secondReceipt.runtime.sourceDigests).toEqual(firstReceipt.runtime.sourceDigests);

    fs.writeFileSync(path.join(packageDir, "dist", "helper.cjs"), 'module.exports = "C";');
    const sourceOnlyRefresh = await refresh();
    // The earlier install is still pending against the running metadata snapshot.
    expect(sourceOnlyRefresh.application.pluginIds).toEqual(["installed-probe"]);
    expect(sourceOnlyRefresh.application.restartRequired).toBe(true);
    expect(await probe("installed-probe")).toEqual(second);
    const sourceOnlyReload = await reload();
    const current = await probe("installed-probe");
    expect(current).toEqual(first);
    expect(sourceOnlyReload.runtime.pluginIds).toEqual(["installed-probe"]);
    expect(sourceOnlyReload.runtime.restartRequired).toBe(true);
    expect(sourceOnlyReload.runtime.sourceDigests).toEqual(secondReceipt.runtime.sourceDigests);

    const lastGoodRegistry = runtime.pluginRuntime.registry;
    fs.writeFileSync(path.join(packageDir, "dist", "helper.cjs"), "module.exports = ;");
    await expect(reload()).resolves.toMatchObject({ runtime: { restartRequired: true } });
    expect(runtime.pluginRuntime.registry).toBe(lastGoodRegistry);
    expect(await probe("installed-probe")).toEqual(first);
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
    // Broad configuration reloads derive their affected owners from candidate identity.
    await expect(reload(rejectedConfig, [])).resolves.toMatchObject({
      runtime: { restartRequired: true, pluginIds: ["installed-probe"] },
    });
    const activationRecoveryRegistry = runtime.pluginRuntime.registry;
    expect(activationRecoveryRegistry).toBe(lastGoodRegistry);
    expect(await probe("installed-probe")).toEqual(first);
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
    expect(configReceipt.runtime.restartRequired).toBe(true);
    expect(configured).toEqual(first);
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
      const replacing = reload(changedSettings);
      try {
        await expect(replacing).resolves.toMatchObject({
          runtime: { restartRequired: true, pluginIds: ["installed-probe"] },
        });
        expect(owner.getReloadStatus()).toBeUndefined();
        expect(runtime.pluginRuntime.registry).toBe(previousRegistry);
        expect(previousInstance).toMatchObject({ acceptingCalls: true, disposing: false });
        expect(await probe("installed-probe")).toEqual(configured);
      } finally {
        finishFirstRun();
        finishSecondRun();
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
      const freshBundled = await probe("bundled-probe");
      expect(freshBundled).toMatchObject({
        helper: "A",
        instance: originalBundled.instance,
      });
      fs.writeFileSync(path.join(bundledDir, "dist", "helper.cjs"), 'module.exports = "B";');
      const bundledReload = await reload(changedSettings, ["bundled-probe"]);
      expect(await probe("bundled-probe")).toMatchObject({ helper: "A" });
      expect(bundledReload.runtime.restartRequired).toBe(true);
      expect(bundledReload.runtime.pluginIds).toEqual(["bundled-probe", "installed-probe"]);
      expect(bundledReload.runtime.generation).toBe(configReceipt.runtime.generation);
      const repeatedBundled = await reload(changedSettings, ["bundled-probe"]);
      expect(repeatedBundled.runtime.restartRequired).toBe(true);
      expect(await probe("bundled-probe")).toMatchObject({ helper: "A" });
      expect(await probe("sibling")).toEqual(sibling);

      // Recapturing code does not authorize overlap with an exclusive predecessor.
      vi.stubEnv("OPENCLAW_DEV_RELOAD_BUNDLED_PLUGINS", "1");
      try {
        const devReload = await reload(changedSettings, ["bundled-probe"]);
        expect(devReload.runtime.restartRequired).toBe(true);
        expect(await probe("bundled-probe")).toEqual(originalBundled);
        fs.writeFileSync(path.join(bundledDir, "dist", "helper.cjs"), 'module.exports = "C";');
        const repeatedDevReload = await reload(changedSettings, ["bundled-probe"]);
        expect(repeatedDevReload.runtime.restartRequired).toBe(true);
        expect(await probe("bundled-probe")).toEqual(originalBundled);
        expect(await probe("sibling")).toEqual(sibling);
      } finally {
        vi.unstubAllEnvs();
      }
    }
    // Without a live successor handoff, disable, first activation, and removal keep working.
    const disabledConfig: OpenClawConfig = {
      ...config,
      plugins: {
        ...config.plugins,
        entries: { ...config.plugins?.entries, "installed-probe": { enabled: false } },
      },
    };
    const disabled = await reload(disabledConfig, ["installed-probe"], "disable");
    expect(disabled.runtime.restartRequired ?? false).toBe(false);
    expect(runtime.pluginRuntime.registry.gatewayHandlers["installed-probe.probe"]).toBeUndefined();
    const enabled = await reload(config, ["installed-probe"], "enable");
    expect(enabled.runtime.restartRequired ?? false).toBe(false);
    expect(enabled.runtime.generation).toBeGreaterThan(disabled.runtime.generation);
    expect((await probe("installed-probe")).helper).toBe("C");
    const removedConfig: OpenClawConfig = {
      ...config,
      plugins: {
        ...config.plugins,
        allow: config.plugins?.allow?.filter((id) => id !== "installed-probe"),
        entries: Object.fromEntries(
          Object.entries(config.plugins?.entries ?? {}).filter(([id]) => id !== "installed-probe"),
        ),
      },
    };
    await writePersistedInstalledPluginIndex(
      loadInstalledPluginIndex({ config: removedConfig, env, workspaceDir, installRecords: {} }),
      { env },
    );
    const removed = await reload(removedConfig, ["installed-probe"], "uninstall");
    expect(removed.runtime.restartRequired ?? false).toBe(false);
    expect(runtime.pluginRuntime.registry.gatewayHandlers["installed-probe.probe"]).toBeUndefined();
    expect(await probe("sibling")).toEqual(sibling);
  });
}

it.each(["empty", "defaulted"] as const)(
  "loads installed package roots and retains a sibling with %s runtime config",
  (settings) => verifyInstalledPackageRetention(settings),
);

it("keeps an installed plugin serving after its preparation worker exits", () =>
  verifyInstalledPackageRetention("defaulted", "worker-exit"));

it.each(["gateway-stop", "pending-disposal", "candidate-disposal", "recovery-disposal"] as const)(
  "retains captured installed source through %s cleanup on disable or first activation",
  (scenario) => verifyInstalledPackageRetention("empty", scenario),
);

it("recovers a healthy removed plugin from captured code while excluding its previously retired peer", () =>
  verifyInstalledPackageRetention("empty", "mixed-recovery"));
