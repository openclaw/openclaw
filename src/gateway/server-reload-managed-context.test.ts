import { AsyncLocalStorage } from "node:async_hooks";
import { assert, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { createRuntimeConfigWriteApplication } from "../config/runtime-write-application.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readGatewayShellPath, startGatewayShellPath } from "../infra/gateway-shell-path.js";
import { requestGatewayRestartWithSignalAdmission } from "../infra/restart.js";
import * as shellEnv from "../infra/shell-env.js";
import {
  getLegacyPluginSdkResourceHost,
  LegacyPluginSdkResourceHost,
} from "../plugins/legacy-sdk-resource-host.js";
import { hasPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import {
  captureGatewayRootWorkAdmissionContinuationScope,
  tryBeginGatewayRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { clearSecretsRuntimeSnapshot } from "../secrets/runtime.js";
import { AsyncWorkScope, getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { installWatcherMock } from "./config-reload.watcher.test-support.js";
import { createChannelManager } from "./server-channels.js";
import {
  captureConfigWriteListener,
  createConfigWriteNotification,
  createConfigWriteListenerRef,
  createDirectConfigWriteFixture,
  createManagedReloadTestParams,
  createValidConfigSnapshot,
  enableChannelReloadsForTest,
  makePluginReloadResult,
  publishConfigWrite,
} from "./server-reload-handlers.config.test-support.js";
import { startManagedGatewayConfigReloader } from "./server-reload-managed.js";
import {
  createTestRuntimeSecretsActivator,
  makePreparedSecretsSnapshot,
} from "./server-startup-config.test-support.js";

vi.mock("../agents/prepared-model-runtime.js", () => ({
  advancePreparedModelRuntimeConfig: vi.fn(),
  beginPreparedModelRuntimePluginDrain: () => ({ pendingPublication: false, release: () => {} }),
  markPreparedModelRuntimeSnapshotsStale: vi.fn(),
  rejectPendingPreparedModelRuntimeReplacement: vi.fn(),
  refreshPreparedModelRuntimeSnapshots: vi.fn(async () => {}),
}));

it.skipIf(process.platform === "win32")(
  "updates login PATH only when the Gateway commits a change to exec policy",
  async () => {
    await using cleanup = new AsyncDisposableStack();
    const state = await createOpenClawTestState({
      label: "reload-login",
      layout: "home",
      applyEnv: true,
    });
    cleanup.defer(() => state.cleanup());
    const watcher = installWatcherMock();
    const originalRegistry = captureActivePluginRegistrySnapshot();
    const owner = new AbortController();
    cleanup.defer(() => {
      owner.abort();
      watcher.restore();
      clearSecretsRuntimeSnapshot();
      clearRuntimeConfigSnapshot();
      restoreActivePluginRegistrySnapshot(originalRegistry);
      vi.unstubAllEnvs();
    });
    vi.stubEnv("SHELL", "/bin/sh");
    const registry = createTestRegistry([]);
    setActivePluginRegistry(registry);
    const denied = { tools: { deny: ["exec"] } };
    const enabled = { tools: { deny: ["canvas"] } };
    const writer = createDirectConfigWriteFixture(denied);
    const clock = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(clock.clock);
    const channelManager = createChannelManager({
      scheduler,
      getRuntimeConfig: () => denied,
      getPluginRegistry: () => registry,
      channelLogs: {},
      channelRuntimeEnvs: {},
    });
    let reject = true;
    setRuntimeConfigSnapshot(denied);
    using prepare = vi.spyOn(shellEnv, "prepareShellPathFromLoginShell");
    startGatewayShellPath(denied, owner.signal);
    await expect(readGatewayShellPath()).rejects.toThrow("disabled");
    prepare.mockClear();
    const reloader = startManagedGatewayConfigReloader(
      createManagedReloadTestParams({
        initialConfig: denied,
        scheduler,
        readSnapshot: writer.readSnapshot,
        subscribeToWrites: writer.subscribeToWrites,
        channelManager,
        activateRuntimeSecrets: createTestRuntimeSecretsActivator(async ({ config }) => {
          if (reject) {
            throw new Error("invalid candidate");
          }
          return makePreparedSecretsSnapshot(config);
        }),
      }),
    );
    cleanup.defer(() => reloader.stop());
    await reloader.ready;
    const write = async (config: OpenClawConfig, revision: number) => {
      const listener = writer.ref.current;
      assert(listener);
      const result = publishConfigWrite(
        listener,
        createConfigWriteNotification(
          config,
          `policy-${revision}`,
          revision,
          `runtime-${revision}`,
          `source-${revision}`,
        ),
      );
      await clock.wake();
      return result;
    };
    await expect(write(enabled, 1)).resolves.toBe("failed");
    await expect(readGatewayShellPath()).rejects.toThrow("disabled");
    expect(prepare).not.toHaveBeenCalled();
    reject = false;
    await expect(write(enabled, 2)).resolves.toBe("applied");
    const path = await readGatewayShellPath();
    expect(path).toBeTruthy();
    await expect(write({ ...enabled, logging: { level: "warn" } }, 3)).resolves.toBe("applied");
    await expect(readGatewayShellPath()).resolves.toBe(path);
    expect(prepare).toHaveBeenCalledOnce();
    await expect(write(denied, 4)).resolves.toBe("applied");
    await expect(readGatewayShellPath()).rejects.toThrow("disabled");
  },
);

it.each([false, true])(
  "starts replacement channels with the current Gateway owner (awaiting RPC: %s)",
  async (awaitingRpc) => {
    await using cleanup = new AsyncDisposableStack();
    const request = awaitingRpc ? tryBeginGatewayRootWorkAdmission() : null;
    assert(!awaitingRpc || request, "Expected request admission");
    cleanup.defer(() => request?.release());
    const watcher = installWatcherMock();
    const pluginRegistrySnapshot = captureActivePluginRegistrySnapshot();
    const restoreChannelReloadEnv = enableChannelReloadsForTest();
    cleanup.defer(() => {
      watcher.restore();
      clearSecretsRuntimeSnapshot();
      clearRuntimeConfigSnapshot();
      restoreActivePluginRegistrySnapshot(pluginRegistrySnapshot);
      restoreChannelReloadEnv();
    });
    const time = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(time.clock);
    const channelConfig = (name: string): OpenClawConfig => ({
      channels: { telegram: { accounts: { default: { name } } } },
    });
    const initialConfig = channelConfig("Before");
    const nextConfig = channelConfig("After");
    const plugin: ChannelPlugin = {
      ...createChannelTestPluginBase({ id: "telegram" }),
      reload: { configPrefixes: ["channels.telegram"] },
    };
    setActivePluginRegistry(createTestRegistry([{ pluginId: "telegram", plugin, source: "test" }]));
    const writerContext = new AsyncLocalStorage<string>();
    const previousGateway = new LegacyPluginSdkResourceHost();
    const currentGateway = new LegacyPluginSdkResourceHost();
    const writerWork = new AsyncWorkScope();
    const writeListenerRef = createConfigWriteListenerRef();
    const logReloadError = vi.fn<(message: string) => void>();
    const startChannel = vi.fn(async () => {
      const host = getLegacyPluginSdkResourceHost();
      expect(
        hasPluginLifecycleLease(),
        "reload must retain its already-owned lifecycle lease",
      ).toBe(true);
      expect(writerContext.getStore()).toBeUndefined();
      const workSignal = getAsyncWorkSignal();
      expect(workSignal, "reload work must remain owned by its scheduler").toBeDefined();
      expect(workSignal).not.toBe(writerWork.signal);
      expect(workSignal).not.toBe(startupWork.signal);
      expect(host, "reload must use the current Gateway SDK host").toBe(currentGateway);
      return host.invoke(() => new Map());
    });
    const startupWork = new AsyncWorkScope();
    cleanup.defer(async () => {
      await scheduler.stop();
      await Promise.all([previousGateway.close(), currentGateway.close()]);
    });
    const { startManagedGatewayConfigReloader: startReloader } = await previousGateway.run(
      () => import("./server-reload-managed.js"),
    );
    await previousGateway.close();
    const reloader = currentGateway.run(() =>
      startupWork.run(() => {
        setRuntimeConfigSnapshot(initialConfig);
        return startReloader(
          createManagedReloadTestParams({
            scheduler,
            initialConfig,
            readSnapshot: async () => createValidConfigSnapshot(nextConfig, "profile-change"),
            subscribeToWrites: captureConfigWriteListener(writeListenerRef),
            startChannel,
            logReload: { info: vi.fn(), warn: vi.fn(), error: logReloadError },
            reloadPlugins: vi.fn(async ({ prepareConfigEffects }) => {
              prepareConfigEffects({ pluginIds: new Set(), channels: new Set() }).retire();
              return makePluginReloadResult();
            }),
            channelManager: {
              pruneInactiveChannelAccountState: vi.fn(),
              releaseChannelRouteHandoffs: vi.fn(),
            } as never,
            activateRuntimeSecrets: createTestRuntimeSecretsActivator(async ({ config }) =>
              makePreparedSecretsSnapshot(config),
            ),
            requestRecoveryRestart: requestGatewayRestartWithSignalAdmission,
          }),
        );
      }),
    );
    cleanup.defer(() => reloader.stop());
    await reloader.ready;
    await startupWork.drain();
    const application = request
      ? await request.run(async () =>
          createRuntimeConfigWriteApplication(
            captureGatewayRootWorkAdmissionContinuationScope()?.run,
          ),
        )
      : undefined;
    const listener = writeListenerRef.current;
    assert(listener, "Expected managed config write listener");
    const applied = writerContext.run("channel-turn", () =>
      writerWork.run(() =>
        publishConfigWrite(
          listener,
          createConfigWriteNotification(
            nextConfig,
            "profile-change",
            1,
            "runtime-profile-change",
            "source-profile-change",
          ),
          application,
        ),
      ),
    );
    await writerWork.drain();
    expect(startChannel).not.toHaveBeenCalled();
    await time.advanceBy(0);

    const status = await applied;
    expect(startChannel).toHaveBeenCalled();
    await startChannel.mock.results[0]?.value;
    expect(status, logReloadError.mock.calls.flat().join("\n")).toBe("applied");
  },
);
