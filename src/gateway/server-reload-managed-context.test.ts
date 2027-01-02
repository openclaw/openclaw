import { AsyncLocalStorage } from "node:async_hooks";
import { assert, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { createRuntimeConfigWriteApplication } from "../config/runtime-write-application.js";
import { ownedTranscriptWriteContext } from "../config/sessions/transcript-write-context-store.js";
import { withOwnedSessionTranscriptWrites } from "../config/sessions/transcript-write-context.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { requestGatewayRestartWithSignalAdmission } from "../infra/restart.js";
import {
  getLegacyPluginSdkResourceHost,
  LegacyPluginSdkResourceHost,
} from "../plugins/legacy-sdk-resource-host.js";
import {
  hasPluginLifecycleLease,
  withPluginLifecycleLeaseAsync,
} from "../plugins/plugin-lifecycle-lease.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import {
  captureGatewayRootWorkAdmissionContinuationScope,
  getActiveGatewayRootWorkCount,
  tryBeginGatewayRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { clearSecretsRuntimeSnapshot } from "../secrets/runtime.js";
import { AsyncWorkScope, getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { installWatcherMock } from "./config-reload.watcher.test-support.js";
import {
  captureConfigWriteListener,
  createConfigWriteNotification,
  createConfigWriteListenerRef,
  createManagedReloadTestParams,
  createValidConfigSnapshot,
  enableChannelReloadsForTest,
  makePluginReloadResult,
  publishConfigWrite,
} from "./server-reload-handlers.config.test-support.js";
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

it.each(["watcher", "awaiting RPC", "direct plugin lifecycle"] as const)(
  "starts replacement channels with the current Gateway owner (%s)",
  async (mode) => {
    const direct = mode === "direct plugin lifecycle";
    const awaitingRpc = mode !== "watcher";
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
    const assertReloadContext = () => {
      const host = getLegacyPluginSdkResourceHost();
      expect(
        hasPluginLifecycleLease(),
        "reload must retain its already-owned lifecycle lease",
      ).toBe(true);
      expect(writerContext.getStore()).toBeUndefined();
      expect(ownedTranscriptWriteContext.getStore()).toBeUndefined();
      const workSignal = getAsyncWorkSignal();
      expect(workSignal).not.toBe(writerWork.signal);
      if (!direct) {
        expect(workSignal, "reload work must remain owned by its scheduler").toBeDefined();
        expect(workSignal).not.toBe(startupWork.signal);
      }
      expect(host, "reload must use the current Gateway SDK host").toBe(currentGateway);
      return host;
    };
    const startChannel = vi.fn(async () => assertReloadContext().invoke(() => new Map()));
    const reloadPlugins = vi.fn<
      NonNullable<Parameters<typeof createManagedReloadTestParams>[0]["reloadPlugins"]>
    >(async ({ prepareConfigEffects, commitRuntime, pluginLifecycle }) => {
      if (direct) {
        assertReloadContext();
        expect(captureGatewayRootWorkAdmissionContinuationScope()).not.toBeNull();
        expect(getActiveGatewayRootWorkCount({ excludeCurrent: true })).toBe(0);
      }
      prepareConfigEffects({ pluginIds: new Set(), channels: new Set() }).retire();
      if (direct) {
        await commitRuntime();
        return makePluginReloadResult({
          runtime: {
            operationId: pluginLifecycle!.operationId,
            generation: 2,
            pluginIds: ["telegram"],
          },
          activeChannels: new Set(["telegram"]),
        });
      }
      return makePluginReloadResult();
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
            reloadPlugins,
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
    if (direct) {
      assert(request);
      await request.run(() =>
        writerContext.run("installing-turn", () =>
          writerWork.run(() =>
            withOwnedSessionTranscriptWrites(
              {
                sessionTarget: { agentId: "main", sessionId: "A", sessionKey: "agent:main:a" },
                assertCommitAllowed: () => {},
                withTranscriptWrite: async (write) => await write(),
              },
              () =>
                withPluginLifecycleLeaseAsync({}, async (lease) => {
                  const params = {
                    config: nextConfig,
                    pluginIds: ["telegram"],
                    reason: "install" as const,
                  };
                  const refused = new Error("invoker no longer owns the operation");
                  await expect(
                    reloader.applyPluginLifecycleChange({
                      ...params,
                      assertInvokerOwned: () => {
                        throw refused;
                      },
                    }),
                  ).rejects.toBe(refused);
                  await expect(
                    reloader.applyPluginLifecycleChange({
                      ...params,
                      assertInvokerOwned: lease.assertCurrent,
                    }),
                  ).resolves.toMatchObject({ pluginIds: ["telegram"], generation: 2 });
                }),
            ),
          ),
        ),
      );
      request.release();
      await writerWork.drain();
      expect(reloadPlugins).toHaveBeenCalledOnce();
      expect(startChannel).toHaveBeenCalledOnce();
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      return;
    }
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
