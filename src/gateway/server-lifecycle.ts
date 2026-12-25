import { closeAuthProfileUsage } from "../agents/auth-profiles/usage-lifecycle.js";
import { prepareSandboxRegistryClose } from "../agents/sandbox/registry-lifecycle.js";
import { fenceSessionSuspensionWritesForGatewayShutdown } from "../agents/session-suspension.js";
import { prepareWorktreeRunEndClose } from "../agents/worktrees/run-end-lifecycle.js";
import { listLoadedChannelPluginsForRegistry } from "../channels/plugins/registry-loaded.js";
import { getRuntimeConfig } from "../config/io.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { gatewaySubsystems } from "../infra/gateway-subsystems.js";
import { markGatewaySuspendExiting } from "../infra/gateway-suspend-coordinator.js";
import { commitPresence, upsertPresence } from "../infra/system-presence.js";
import { stopGatewayDiagnosticHeartbeat } from "../logging/diagnostic.js";
import type { createSubsystemLogger } from "../logging/subsystem.js";
import type { LegacyPluginSdkResourceHost } from "../plugins/legacy-sdk-resource-host.js";
import type { GatewayPluginMetadataOwner } from "../plugins/plugin-metadata-lifecycle.js";
import {
  getGatewayContextLifetime,
  withPluginRuntimeRegistryScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { beginGatewayShutdownCleanup } from "../process/gateway-work-admission.js";
import { clearSecretsRuntimeSnapshotState } from "../secrets/runtime-state.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  recordRemoteNodeInfo,
  removeRemoteNodeInfo,
  removeRemoteNodeInfoForConnection,
} from "../skills/runtime/remote.js";
import { createControlUiSessionPrRead } from "./control-ui-session-pr-read.js";
import { createControlUiSessionPullRequestSubscriptions } from "./control-ui-session-pr-subscriptions.js";
import { retireDeviceTokenClients } from "./device-token-client-lifecycle.js";
import { publishHooksTokenEnvKey } from "./hooks.js";
import { STARTUP_UNAVAILABLE_GATEWAY_METHODS } from "./methods/core-method-policy.js";
import { startNodeConnectionNotifications } from "./node-connection-notifications.js";
import { waitForNodeWorkerSupervisor } from "./node-registry-private.js";
import { clearNodeWakeState } from "./node-wake-state.js";
import { measureGatewayCloseStep } from "./restart-trace.js";
import { createLazyGatewayCronState } from "./server-cron-lazy.js";
import { createGatewayCronReconciliation } from "./server-cron-reconciled.js";
import { createGatewayDiagnosticsConfigurator } from "./server-diagnostics.js";
import { applyGatewayLaneConcurrency, resolveGatewayLaneConcurrency } from "./server-lanes.js";
import { createGatewayCloseEntrypoints } from "./server-lifecycle-close.js";
import { createGatewayServerLiveState } from "./server-live-state.js";
import { createGatewayPluginRuntimeGeneration } from "./server-plugin-runtime-generation.js";
import type { GatewayCloseOptions, GatewayServerOptions } from "./server-public.js";
import { GatewayRequestEntryLifetime } from "./server-request-entry.js";
import type { prepareGatewayKernelState } from "./server-runtime-state-prepare.js";
import { resolveGatewayShutdownNotice, runGatewayCloseSteps } from "./server-shutdown.js";
import type { GatewayShutdownRuntime } from "./server-shutdown.runtime.js";
import { createGatewaySidecarStopOwner } from "./server-sidecar-owners.js";
import { createGatewayReadyAnnouncer } from "./server-startup-readiness.js";
import { refreshGatewayHealthSnapshot } from "./server/health-state.js";
import { createSessionViewerPresenceDeclarations } from "./session-viewer-presence.js";
import { prepareTalkConnectionClose } from "./talk/session-registry.js";
import { withAgentTerminalOpenAdmission } from "./terminal/open-admission.js";
import { disposeGatewayDelegationCredentials } from "./trusted-proxy-delegation.js";

type GatewayRuntimePreparation = Awaited<ReturnType<typeof prepareGatewayKernelState>>;
type GatewayLogger = ReturnType<typeof createSubsystemLogger>;

// ATL-3029: bound the Talk persistence drain so a sealed state-DB read admission
// cannot fail the gateway close prelude, while still letting Talk cleanup settle.
const TALK_CLOSE_DRAIN_TIMEOUT_MS = 15_000;
const describeCloseError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export async function prepareGatewayLifecycle(params: {
  runtime: GatewayRuntimePreparation;
  sdkResourceHost: LegacyPluginSdkResourceHost;
  pluginMetadata: GatewayPluginMetadataOwner;
  port: number;
  log: GatewayLogger;
  logCron: GatewayLogger;
  shutdownRuntime: GatewayShutdownRuntime;
  exitAfterStartupFailure?: GatewayServerOptions["exitAfterStartupFailure"];
}) {
  const { runtime, port, log, logCron, shutdownRuntime } = params;
  const requestEntryLifetime = new GatewayRequestEntryLifetime();
  const worktreeRunEnd = prepareWorktreeRunEndClose();
  const sandboxRegistry = prepareSandboxRegistryClose();
  const talkClose = prepareTalkConnectionClose(runtime.clients, log);
  const {
    transportBridge,
    sessionMessageSubscribers,
    isConnectionActive,
    clients,
    mentionInbox,
    broadcast,
    cfgAtStart,
    cronStorePath,
    pluginRuntime,
    authRateLimiter,
    nodeReapprovalCoordinator,
    channelManager,
    deps,
    initialHooksConfig,
    initialHookClientIpConfig,
    runtimeStateRef,
    gatewayInstanceRuntimeRef,
    startupState,
    unavailableGatewayMethods,
    readinessEventLoopHealth,
    browserAuthRateLimiter,
    chatRunState,
    listActiveGatewayMethods,
    broadcastToConnIds,
    getBufferedAmount,
    sessionEventSubscribers,
    watchNodeRequestHandler,
    defaultWorkspaceDir,
    desktopSessionRegistry,
    nodeDesktopStreamBroker,
    bindDeviceNodeControl,
    bindWorkerNodeDesktopControl,
    workerPlacementRuntime,
    lifecycle,
  } = runtime;
  const nodeDesktopServiceRef: {
    current?: import("./desktop/node-source.js").NodeDesktopService;
  } = {};
  const { createGatewayNodeSessionRuntime } = await import("./server-node-session-runtime.js");
  const { nodeWorkerSupervisorTransport, closeHostStats, ...nodeRuntime } =
    createGatewayNodeSessionRuntime({
      broadcast,
      captureNodeSessionRead: runtime.captureNodeSessionRead,
      sessionEventSubscribers,
      sessionMessageSubscribers,
      listRegisteredNodePluginToolCommands: () => pluginRuntime.registry.nodeHostCommands,
      getConfig: getRuntimeConfig,
      onRunnerStateChanged: (nodeId, change) => {
        if (change.availabilityChanged) {
          workerPlacementRuntime?.runnerAvailability.markChanged(nodeId);
          void workerPlacementRuntime?.scheduleNodeWorkspaceRetention(nodeId);
        }
      },
      onPairingInvalidated: ({ nodeId, connId }) => {
        void nodeDesktopServiceRef.current?.stopNode(nodeId);
        upsertPresence(nodeId, { reason: "disconnect" });
        commitPresence(nodeId, connId);
        runtime.publishPresence();
        removeRemoteNodeInfoForConnection(nodeId, connId);
      },
      onPairingGenerationChanged: ({ nodeId }) => {
        void nodeDesktopServiceRef.current?.stopNode(nodeId);
      },
    });
  const { nodeRegistry, nodeUnsubscribeAll } = nodeRuntime;
  const stopNodeConnectionNotifications = gatewaySubsystems.nodes
    ? startNodeConnectionNotifications(nodeRegistry, runtime.scheduler)
    : undefined;
  const nodeDesktopService = nodeDesktopStreamBroker
    ? (await import("./desktop/node-source.js")).createNodeDesktopService({
        getConfig: getRuntimeConfig,
        nodeRegistry,
        desktopRegistry: desktopSessionRegistry,
        streamBroker: nodeDesktopStreamBroker,
      })
    : undefined;
  nodeDesktopServiceRef.current = nodeDesktopService;
  if (gatewaySubsystems.nodes) {
    workerPlacementRuntime?.bindNodeWorkerAvailability((nodeId, options) =>
      waitForNodeWorkerSupervisor(nodeRegistry, nodeId, options),
    );
    bindDeviceNodeControl?.(nodeWorkerSupervisorTransport);
    bindWorkerNodeDesktopControl?.(nodeWorkerSupervisorTransport);
  }
  const watchNodeHttpRuntime = gatewaySubsystems.nodes
    ? (await import("./watch-node-http.js")).createWatchNodeHttpRuntime({
        nodeRegistry,
        getConfig: getRuntimeConfig,
        broadcast,
        rateLimiter: authRateLimiter,
        nodeReapprovalCoordinator,
        onDeviceTokensReplaced: (deviceId, roles) => {
          const context = runtime.resolvePluginGatewayContext();
          if (!context) {
            throw new Error("Gateway request context is unavailable during device setup");
          }
          retireDeviceTokenClients(context, deviceId, roles, "device-token-rotated");
        },
        onNodeConnected: (session) => {
          upsertPresence(
            session.nodeId,
            {
              connectionId: session.connId,
              host: session.displayName ?? session.clientId ?? session.nodeId,
              clientId: session.clientId,
              ip: session.remoteIp,
              version: session.version,
              platform: session.platform,
              deviceFamily: session.deviceFamily,
              modelIdentifier: session.modelIdentifier,
              mode: session.clientMode,
              deviceId: session.nodeId,
              roles: ["node"],
              scopes: [],
              instanceId: session.nodeId,
              reason: "connect",
            },
            { pending: false },
          );
          runtime.publishPresence();
          recordRemoteNodeInfo({
            nodeId: session.nodeId,
            connId: session.connId,
            displayName: session.displayName,
            platform: session.platform,
            deviceFamily: session.deviceFamily,
            commands: session.commands,
            remoteIp: session.remoteIp,
            pairingGeneration: session.pairingGeneration,
          });
        },
        onNodeDisconnected: (nodeId) => {
          upsertPresence(nodeId, { reason: "disconnect" });
          runtime.publishPresence();
          removeRemoteNodeInfo(nodeId);
          nodeUnsubscribeAll(nodeId);
          clearNodeWakeState(nodeId);
        },
        onError: (message, error) => log.warn(`${message}: ${String(error)}`),
      })
    : {
        handleRequest: undefined,
        invalidateSessionsForDevice: () => {},
        disconnectSessionsForDevice: () => {},
        close: async () => {},
      };
  watchNodeRequestHandler.current = watchNodeHttpRuntime.handleRequest;
  const { createGatewayTerminalSessions, DEFAULT_TERMINAL_DETACH_SECONDS } =
    await import("./terminal/session-manager.js");
  const { TERMINAL_EVENT_DATA } = await import("./terminal/session-types.js");
  const terminalSessions = createGatewayTerminalSessions(
    {
      disableGatewayLocalTerminals: isTruthyEnvValue(
        process.env.OPENCLAW_DISABLE_GATEWAY_LOCAL_TERMINALS,
      ),
      withOpenAdmission: withAgentTerminalOpenAdmission,
      emit: (connId: string, event: string, payload: unknown) =>
        broadcastToConnIds(event, payload, new Set([connId]), {
          dropIfSlow: event === TERMINAL_EVENT_DATA,
        }),
      getBufferedAmount,
      detachGraceMs:
        (cfgAtStart.gateway?.terminal?.detachedSessionTimeoutSeconds ??
          DEFAULT_TERMINAL_DETACH_SECONDS) * 1000,
    },
    runtime.terminalLaunchPolicy.isEnabled,
  );
  applyGatewayLaneConcurrency(resolveGatewayLaneConcurrency(cfgAtStart), { gatewayStart: true });

  runtimeStateRef.current = createGatewayServerLiveState({
    hooksConfig: initialHooksConfig,
    hookClientIpConfig: initialHookClientIpConfig,
    cronState: createLazyGatewayCronState({
      scheduler: runtime.scheduler,
      storePath: cronStorePath,
      cfg: cfgAtStart,
      deps,
      broadcast,
      resolveGatewayContext: runtime.resolvePluginGatewayContext,
      resolvePluginRegistry: () => pluginRuntime.registry,
    }),
    gatewayMethods: listActiveGatewayMethods(pluginRuntime.baseGatewayMethods),
  });
  const runtimeState = runtimeStateRef.current;
  const pluginRuntimeGeneration = createGatewayPluginRuntimeGeneration({
    getServices: () => runtimeState.pluginServices,
    setServices: (services) => {
      runtimeState.pluginServices = services;
    },
  });
  const startupMethodsReady = createDeferredCore();
  if (unavailableGatewayMethods.size === 0) {
    startupMethodsReady.resolve();
  }
  const announceReady = createGatewayReadyAnnouncer({
    getReadiness: runtime.getReadiness,
    isClosing: () => lifecycle.closePreludeStarted,
    isChatSendAvailable: () => !unavailableGatewayMethods.has("chat.send"),
    areSidecarsReady: () => startupState.sidecarsReady,
    startupTrace: runtime.startupTrace,
    log,
  });
  const kernel = {
    startupMethodsReady: startupMethodsReady.promise,
    pluginRuntimeGeneration,
    pluginMetadata: params.pluginMetadata,
    setDispatchReady: (ready: boolean) => {
      startupState.dispatchReady = ready;
    },
    markSidecarsReady: () => {
      startupState.sidecarsReady = true;
    },
    unlockStartupMethods: () => {
      for (const method of STARTUP_UNAVAILABLE_GATEWAY_METHODS) {
        unavailableGatewayMethods.delete(method);
      }
      startupMethodsReady.resolve();
      return announceReady();
    },
    publishMethodSurface: (methods: readonly string[]) => {
      runtimeState.gatewayMethods.splice(0, runtimeState.gatewayMethods.length, ...methods);
    },
    setEarlyRuntimeHandles: (handles: {
      skillsChangeUnsub: typeof runtimeState.skillsChangeUnsub;
    }) => {
      runtimeState.skillsChangeUnsub = handles.skillsChangeUnsub;
    },
    swapDiscovery: (next: typeof runtimeState.discovery) => {
      const previous = runtimeState.discovery;
      runtimeState.discovery = next;
      return previous;
    },
    setScheduledServiceHandles: (handles: {
      stopScheduledServices: typeof runtimeState.stopScheduledServices;
      stopDeliveryRecovery: typeof runtimeState.stopDeliveryRecovery;
    }) => {
      runtimeState.stopScheduledServices = handles.stopScheduledServices;
      runtimeState.stopDeliveryRecovery = handles.stopDeliveryRecovery;
    },
    setPostAttachHandles: (handles: {
      stopGatewayUpdateCheck: typeof runtimeState.stopGatewayUpdateCheck;
    }) => {
      runtimeState.stopGatewayUpdateCheck = handles.stopGatewayUpdateCheck;
    },
    setTailscaleCleanup: (cleanup: typeof runtimeState.tailscaleCleanup) => {
      runtimeState.tailscaleCleanup = cleanup;
    },
    setConfigReloaderHandle: (configReloader: typeof runtimeState.configReloader) => {
      runtimeState.configReloader = configReloader;
    },
    getReloadState: () => ({
      hooksConfig: runtimeState.hooksConfig,
      hookClientIpConfig: runtimeState.hookClientIpConfig,
      cronState: runtimeState.cronState,
    }),
    setReloadHookState: (next: {
      hooksConfig: typeof runtimeState.hooksConfig;
      hookClientIpConfig: typeof runtimeState.hookClientIpConfig;
    }) => {
      runtimeState.hooksConfig = next.hooksConfig;
      publishHooksTokenEnvKey(next.hooksConfig);
      runtimeState.hookClientIpConfig = next.hookClientIpConfig;
    },
    getCronService: () => runtimeState.cronState.cron,
    swapCronState: (next: typeof runtimeState.cronState) => {
      const previous = runtimeState.cronState;
      runtimeState.cronState = next;
      deps.cron = next.cron;
      return previous;
    },
    setChannelHealthMonitor: (next: typeof runtimeState.channelHealthMonitor) => {
      runtimeState.channelHealthMonitor = next;
    },
    applyPluginLifecycleChange: (
      change: Parameters<typeof runtimeState.configReloader.applyPluginLifecycleChange>[0],
    ) => runtimeState.configReloader.applyPluginLifecycleChange(change),
    getConfigReloaderHotReloadStatus: () => runtimeState.configReloader.hotReloadStatus?.(),
    setMaintenanceHandles: (handles: NonNullable<typeof runtimeState.maintenance>) => {
      runtimeState.maintenance = handles;
      runtimeState.stopMediaCleanup = handles.stopMediaCleanup;
    },
  };
  runtimeState.controlUiSessionPullRequests = createControlUiSessionPullRequestSubscriptions({
    scheduler: runtime.scheduler,
    getSessionRowProjection: runtime.getSessionRowProjection,
    broadcastToConnIds,
    isConnectionActive,
    prepareRead: async (connId, session) => {
      const client = clients.getByConnectionId(connId);
      return client
        ? createControlUiSessionPrRead({
            allowOwnImportedPullRequest: true,
            client,
            ...session,
            getRuntimeConfig,
            getSessionRowProjection: runtime.getSessionRowProjection,
            isCurrentClient: () => clients.getByConnectionId(connId) === client,
          })
        : undefined;
    },
  });
  runtimeState.sessionViewerPresence = createSessionViewerPresenceDeclarations({
    clients,
    publishPresence: runtime.publishPresence,
  });
  runtime.attachSessionViewerPresence(runtimeState.sessionViewerPresence);
  deps.cron = runtimeState.cronState.cron;
  const cronReconciliation = createGatewayCronReconciliation({
    port,
    workspaceDir: defaultWorkspaceDir,
    isClosing: () => lifecycle.closePreludeStarted,
    runHook: async (event, ctx) => {
      try {
        const hookRunner = (await import("../plugins/hooks.js")).createHookRunner(
          pluginRuntime.registry,
        );
        if (hookRunner.hasHooks("cron_reconciled")) {
          await hookRunner.runCronReconciled(event, ctx);
        }
      } catch (err) {
        logCron.error(`cron_reconciled hook failed: ${String(err)}`);
      }
    },
  });
  let mediaCleanupStopPromise: ReturnType<typeof runtimeState.stopMediaCleanup> | null = null;
  const stopMediaCleanupForClose = () =>
    (mediaCleanupStopPromise ??= runtimeState.stopMediaCleanup());
  let modelAccountStopPromise: Promise<void> | undefined;
  const stopModelAccountsForClose = () =>
    (modelAccountStopPromise ??= runtime
      .resolvePluginGatewayContext()
      ?.modelAccountConnectService?.stop());
  const healthWork = new AsyncWorkScope();
  let closeCleanupStarted = false;
  const markClosePreludeStarted = (options?: GatewayCloseOptions) => {
    if (closeCleanupStarted) {
      return params.pluginMetadata.beginClose();
    }
    closeCleanupStarted = true;
    beginGatewayShutdownCleanup();
    const prelude = params.pluginMetadata.beginClose();
    const notice = resolveGatewayShutdownNotice(options);
    markGatewaySuspendExiting();
    authRateLimiter.dispose();
    disposeGatewayDelegationCredentials();
    browserAuthRateLimiter.dispose();
    talkClose.beginClose();
    void runtimeState.maintenance?.stopPeriodicTasks();
    healthWork.beginClose();
    broadcast("shutdown", notice);
    connectionDependentSidecarStopOwner.beginClose();
    void runtimeState.stopDeliveryRecovery();
    void stopMediaCleanupForClose();
    void runtimeState.stopGatewayUpdateCheck().catch(() => {});
    void stopConfigReloaderForClose().catch(() => {});
    void runtimeState.controlUiSessionPullRequests?.stop();
    runtimeState.sessionViewerPresence?.stop();
    runtime.stopPresencePublications();
    return prelude;
  };
  let configReloaderStopPromise: Promise<void> | null = null;
  const stopConfigReloaderForClose = () =>
    (configReloaderStopPromise ??= runtimeState.configReloader.stop());
  const step = <T>(name: string, run: () => T | Promise<T>) =>
    measureGatewayCloseStep(`restart.close.${name}`, run);
  // ATL-3029: start the Talk drain while state-DB read admission is still open.
  // prepareGatewayClose releases session admissions, after which Talk persistence
  // reads are sealed and an unsettled drain would fail the close prelude.
  const drainTalkPersistenceEarly = async () => {
    try {
      await Promise.race([
        talkClose.drain().catch((error: unknown) => {
          log.warn(`talk persistence drain (early) failed: ${describeCloseError(error)}`);
        }),
        new Promise<void>((resolve) => setTimeout(resolve, TALK_CLOSE_DRAIN_TIMEOUT_MS)),
      ]);
    } catch (error) {
      log.warn(`talk persistence drain (early) could not start: ${describeCloseError(error)}`);
    }
  };
  const drainClosePersistence = () =>
    Promise.all([
      step("auth-profile-usage", () => closeAuthProfileUsage(params.sdkResourceHost)),
      step("model-accounts", stopModelAccountsForClose),
      step("mention-inbox", () => mentionInbox.dispose()),
      step("sandbox-registry", () => sandboxRegistry.drain()),
    ]);
  const beginClosePrelude = async (options?: GatewayCloseOptions) => {
    await step("prelude-fence", () => markClosePreludeStarted(options));
    await Promise.all([
      drainClosePersistence(),
      step("pending-request-entries", () => requestEntryLifetime.waitForPendingEntries()),
      step("delivery-recovery", runtimeState.stopDeliveryRecovery),
      step("media-cleanup", stopMediaCleanupForClose),
      step("update-check", () => runtimeState.stopGatewayUpdateCheck()),
      step("config-reloader", () => stopConfigReloaderForClose().catch(() => {})),
      step("periodic-maintenance", () =>
        runtimeState.maintenance?.stopPeriodicTasks().catch(() => {}),
      ),
      step("session-pull-requests", () => runtimeState.controlUiSessionPullRequests?.stop()),
      step("health-work", () => healthWork.drain()),
    ]);
  };
  let exitAfterClose = false;
  const runClosePrelude = async () => {
    await beginClosePrelude();
    try {
      await step("talk-persistence", () =>
        Promise.race([
          talkClose.drain(),
          new Promise<void>((resolve) => setTimeout(resolve, TALK_CLOSE_DRAIN_TIMEOUT_MS)),
        ]).catch((error: unknown) => {
          log.warn(`talk-persistence did not settle: ${describeCloseError(error)}`);
        }),
      );
    } finally {
      stopNodeConnectionNotifications?.();
      await watchNodeHttpRuntime.close();
      await shutdownRuntime.runGatewayClosePrelude({
        stopDiagnostics: stopGatewayDiagnosticHeartbeat,
        skillsChangeUnsub: () => runtimeState.skillsChangeUnsub({ exitAfterClose }),
        disposeNodeReapproval: () => nodeReapprovalCoordinator?.dispose(),
        stopChannelHealthMonitor: async () => {
          const monitor = runtimeState?.channelHealthMonitor;
          monitor?.shutdown();
          await monitor?.waitForIdle();
        },
        stopReadinessEventLoopHealth: readinessEventLoopHealth.stop,
        closeMcpServer: shutdownRuntime.closeMcpLoopbackServer,
      });
    }
  };
  const { getRuntimeSnapshot, startChannels, startChannel, stopChannel, markChannelLoggedOut } =
    channelManager;
  const refreshGatewayHealthSnapshotWithRuntime: typeof refreshGatewayHealthSnapshot = (
    optsResult,
  ) => {
    if (healthWork.isClosing) {
      return Promise.reject(new Error("Gateway health refresh owner is closed"));
    }
    return healthWork.track(() =>
      refreshGatewayHealthSnapshot({
        ...optsResult,
        getRuntimeSnapshot,
        getEventLoopHealth: readinessEventLoopHealth.snapshot,
        getConfigReloaderHotReloadStatus: kernel.getConfigReloaderHotReloadStatus,
        getSessionRowProjection: runtime.getSessionRowProjection,
        getCronState: () => runtimeState.cronState,
      }),
    );
  };
  const connectionDependentSidecarStopOwner = createGatewaySidecarStopOwner();
  const stopConnectionDependentSidecars = connectionDependentSidecarStopOwner.stopAndJoin;
  const postReadySidecarStopOwner = runtimeState.postReadySidecars;
  const gatewayLifetimeSidecarStopOwner = runtimeState.gatewayLifetimeSidecars;
  const sealAndJoinRegisteredSidecarStops = async () => {
    const results = await Promise.allSettled([
      postReadySidecarStopOwner.sealAndJoin(),
      gatewayLifetimeSidecarStopOwner.sealAndJoin(),
    ]);
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failure) {
      throw failure.reason;
    }
  };
  const prepareClose = async (optsValue?: GatewayCloseOptions) => {
    exitAfterClose = optsValue?.exitAfterClose === true;
    fenceSessionSuspensionWritesForGatewayShutdown();
    lifecycle.closePreludeStarted = true;
    worktreeRunEnd.beginClose();
    sandboxRegistry.beginClose();
    void mentionInbox.dispose();
    void stopModelAccountsForClose();
    void closeAuthProfileUsage(params.sdkResourceHost);
    requestEntryLifetime.beginClose();
    runtime.scheduler.fence();
    runtime.resolvePluginGatewayContext()?.scopeUpgradeCoordinator?.beginClose();
    cronReconciliation.invalidate();
    await drainTalkPersistenceEarly();
    const preparation = await shutdownRuntime.prepareGatewayClose(
      {
        resolveGatewayContext: runtime.resolvePluginGatewayContext,
        preparePluginRegistryClose: () => pluginRuntime.prepareClose(),
        persistRunningSessionsForRestart: async (signal, collectNotice) => {
          const cfg = runtimeState.configReloader.getCommittedRuntimeConfig?.();
          if (!cfg) {
            return;
          }
          await shutdownRuntime.sessionRestartResume.persistRunningSessionsForRestart({
            cfg,
            signal,
            ...(optsValue?.restartExpectedMs != null ? { collectNotice } : {}),
          });
        },
        terminateRunningSubagentsForShutdown: async () => {
          void Promise.resolve(markClosePreludeStarted(optsValue)).catch(() => {});
          await shutdownRuntime.subagentRegistry.terminateLiveSubagentsForShutdown(
            runtime.resolvePluginGatewayContext,
          );
        },
        cancelReceivedWork: (reason) => {
          requestEntryLifetime.retire(reason);
          runtime.scheduler.beginClose();
          runtime.connectionWork.beginClose(reason);
        },
        disposeAllCodeModeRuns: shutdownRuntime.disposeAllCodeModeRuns,
        updateCheckStop: runtimeState.stopGatewayUpdateCheck,
        configReloader: { stop: stopConfigReloaderForClose },
      },
      optsValue,
    );
    await beginClosePrelude(optsValue);
    return async () => {
      kernel.setDispatchReady(false);
      gatewayInstanceRuntimeRef.current?.close();
      const channelIds = listLoadedChannelPluginsForRegistry(pluginRuntime.registry).map(
        (plugin) => plugin.id,
      );
      const transport = transportBridge.current();
      const contextLifetime = getGatewayContextLifetime(runtime.resolvePluginGatewayContext);
      try {
        await measureGatewayCloseStep("restart.close.portal-service", () =>
          transport?.portalService.closeAll(),
        );
      } finally {
        await withPluginRuntimeRegistryScope(pluginRuntime.registry, () =>
          shutdownRuntime.completeGatewayClose(
            {
              retainSharedState: optsValue?.retainSharedState,
              resolveGatewayContext: runtime.resolvePluginGatewayContext,
              closePluginRegistry: (onRetirement) => pluginRuntime.close(onRetirement),
              pluginMetadata: {
                beginClose: params.pluginMetadata.beginClose,
                close: async (...args) => {
                  try {
                    return await params.pluginMetadata.close(...args);
                  } finally {
                    contextLifetime.abort(new Error("Gateway closed; plugin runtime unavailable."));
                  }
                },
              },
              bonjourStop: kernel.swapDiscovery(null)?.stop ?? null,
              tailscaleCleanup: runtimeState.tailscaleCleanup,
              clearSecretsRuntimeSnapshot: clearSecretsRuntimeSnapshotState,
              channelIds,
              stopChannel,
              pluginServices: runtimeState.pluginServices,
              cron: runtimeState.cronState.cron,
              stopCronMaintenance: shutdownRuntime.stopCronMaintenance,
              stopScheduledServices: runtimeState.stopScheduledServices,
              maintenance: runtimeState.maintenance,
              stopMediaCleanup: stopMediaCleanupForClose,
              agentUnsub: runtimeState.agentUnsub,
              transcriptUnsub: runtimeState.transcriptUnsub,
              lifecycleUnsub: runtimeState.lifecycleUnsub,
              chatRunState,
              clients,
              finishRequestEntries: async () => {
                await requestEntryLifetime.sealAndJoin();
                await closeHostStats();
              },
              drainSdkWork: () => params.sdkResourceHost.drainWork(),
              stopScheduler: () => runtime.scheduler.stop(),
              closeSdkResources: () => params.sdkResourceHost.close(),
              ...(transport
                ? {
                    wss: transport.wss,
                    httpServer: transport.httpServer,
                    httpServers: transport.httpServers,
                  }
                : {}),
              drainActiveSessionsForShutdown: shutdownRuntime.drainActiveSessionsForShutdown,
              disposeAllBundleLspRuntimes: shutdownRuntime.disposeAllBundleLspRuntimes,
              drainWorktreeRunEnd: () => worktreeRunEnd.drain(),
              drainRetainedOpenAiEmbeddingProviders:
                shutdownRuntime.drainRetainedOpenAiEmbeddingProviders,
              stopGmailWatcher: shutdownRuntime.stopGmailWatcher,
              closeProviderTransportDispatcherPool:
                shutdownRuntime.closeProviderTransportDispatcherPool,
            },
            preparation,
          ),
        );
      }
      await requestEntryLifetime.sealAndJoin();
      await shutdownRuntime.waitForPluginCacheRetirement();
    };
  };
  const closeStepOwner = {
    connectionWork: runtime.connectionWork,
    stopConnectionDependentSidecars,
    stopRegisteredGatewayLifetimeSidecars: gatewayLifetimeSidecarStopOwner.stop,
    stopRegisteredPostReadySidecars: postReadySidecarStopOwner.stop,
    runClosePrelude,
    sealAndJoinRegisteredSidecarStops,
  };
  let startupFailureClose: Promise<void> | undefined;
  const closeOnStartupFailure = (startupError?: unknown) =>
    (startupFailureClose ??= closeStartupFailure(startupError).catch((error: unknown) => {
      startupFailureClose = undefined;
      throw error;
    }));
  const closeStartupFailure = async (error: unknown) => {
    const closeOptions = {
      reason: "gateway startup failed",
      exitAfterClose: params.exitAfterStartupFailure?.(error) === true,
    };
    runtime.startupTrace.close();
    await runGatewayCloseSteps({
      owner: closeStepOwner,
      exitAfterClose: closeOptions.exitAfterClose,
      close: await prepareClose(closeOptions),
      onError: (message) => log.error(message),
    });
  };

  const configureDiagnostics = createGatewayDiagnosticsConfigurator({
    scheduler: runtime.scheduler,
    isClosing: () => lifecycle.closePreludeStarted,
    sampleLiveness: readinessEventLoopHealth.persistentDegradationSnapshot,
  });
  configureDiagnostics(cfgAtStart);

  return {
    ...runtime,
    ...closeStepOwner,
    sdkResourceHost: params.sdkResourceHost,
    configureDiagnostics,
    requestEntryLifetime,
    subscribeSessionMessageEvents: sessionMessageSubscribers.subscribe,
    unsubscribeSessionMessageEvents: sessionMessageSubscribers.unsubscribe,
    ...nodeRuntime,
    nodeDesktopService,
    watchNodeHttpRuntime,
    terminalSessions,
    runtimeState,
    unavailableGatewayMethods,
    kernel,
    pluginHostServices: {
      get cron() {
        return kernel.getCronService();
      },
    },
    shutdownRuntime,
    lifecycle,
    cronReconciliation,
    getRuntimeSnapshot,
    startChannels,
    startChannel,
    stopChannel,
    markChannelLoggedOut,
    refreshGatewayHealthSnapshotWithRuntime,
    registerConnectionDependentSidecars: connectionDependentSidecarStopOwner.publish,
    unregisterConnectionDependentSidecar: connectionDependentSidecarStopOwner.remove,
    registerPostReadySidecars: postReadySidecarStopOwner.publish,
    registerGatewayLifetimeSidecars: gatewayLifetimeSidecarStopOwner.publish,
    ...createGatewayCloseEntrypoints(params.sdkResourceHost, prepareClose, closeOnStartupFailure),
  };
}
