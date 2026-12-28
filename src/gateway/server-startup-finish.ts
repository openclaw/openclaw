import {
  getRuntimeConfig,
  getRuntimeConfigSourceSnapshot,
  promoteConfigSnapshotToLastKnownGood,
  readConfigFileSnapshotForRuntimeTransaction,
  registerConfigWriteListener,
} from "../config/io.js";
import { hashConfigRaw } from "../config/io.read-helpers.js";
import { isNixMode } from "../config/paths.js";
import { copyConfigResolutionFacts } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { flushDiagnosticsTimeline } from "../infra/diagnostics-timeline.js";
import { gatewaySubsystems } from "../infra/gateway-subsystems.js";
import type { createSubsystemLogger } from "../logging/subsystem.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { getActiveGatewayRootWorkCount } from "../process/gateway-work-admission.js";
import {
  isCredentialNeutralConfigChange,
  projectCredentialNeutralChange,
} from "../secrets/runtime-source-contract.js";
import { createDeferredCore } from "../shared/deferred.js";
import { getAgentDatabaseStartupAdmission } from "../state/agent-database-startup.js";
import { resolveGatewayAuth } from "./auth.js";
import { diffGatewayReloadPaths } from "./config-diff.js";
import {
  buildGatewayReloadPlan,
  listConfigReloadRefinementPrefixes,
} from "./config-reload-plan.js";
import { isCustomPluginUiEnabled } from "./control-ui-plugin-policy.js";
import { GATEWAY_EVENTS } from "./events.js";
import { startOpenClawIdPeopleEvents } from "./openclaw-id/people-events.js";
import {
  indexPluginNodeCapabilitySurfaces,
  reconcileClientPluginNodeCapabilities,
} from "./plugin-node-capability.js";
import { collectGatewayProcessMemoryUsageMb, finishGatewayRestartTrace } from "./restart-trace.js";
import { activateGatewayAgentDatabaseStartup } from "./server-agent-database-startup.js";
import type { GatewayKernelRuntime } from "./server-kernel-request-runtime.js";
import { clearGatewayMaintenanceHandles } from "./server-maintenance-lifecycle.js";
import { refreshConnectedNodeSurfaceCaches } from "./server-methods/nodes.read.js";
import { broadcastPortalChange } from "./server-methods/portals.session.js";
import {
  assertGatewayRestartCandidateAuth,
  assertGatewayRuntimeSecurityConfig,
} from "./server-runtime-config.js";
import { logGatewayReady } from "./server-startup-readiness.js";
import { startGatewayTlsRenewal } from "./server-tls-renewal.js";
import type { GatewayHttpTransport } from "./server-transport-bridge.js";
import { startWorkerHumanPresence } from "./server/client-human-presence.js";
import { collectGatewayWorkerPoolMetrics } from "./server/process-vitals.js";
import { disconnectDisallowedGatewayPolicyClients } from "./server/ws-origin-policy.js";
import {
  checkGatewayInstallationReplacement,
  isGatewayInstallationSettled,
} from "./stale-install.js";
import { DEFAULT_TERMINAL_DETACH_SECONDS } from "./terminal/session-limits.js";

type GatewayLogger = ReturnType<typeof createSubsystemLogger>;
const [POST_READY_MAINTENANCE_DELAY_MS, RETAINED_PLUGIN_CLEANUP_DELAY_MS] = [250, 30_000];

type GatewayStartedRuntime = GatewayKernelRuntime & GatewayHttpTransport;

export async function finishGatewayStartup(params: {
  kernelRuntime: GatewayStartedRuntime;
  port: number;
  bootId: string;
  opts: GatewayStartedRuntime["opts"];
  log: GatewayLogger;
  logHealth: GatewayLogger;
  logWsControl: GatewayLogger;
  logHooks: GatewayLogger;
  logChannels: GatewayLogger;
  logCron: GatewayLogger;
  logReload: GatewayLogger;
  waitForPostReadyWork: () => Promise<void>;
}) {
  const {
    kernelRuntime: runtime,
    port,
    opts,
    log,
    logHealth,
    logWsControl,
    logHooks,
    logChannels,
    logCron,
    logReload,
  } = params;
  const {
    minimalTestGateway,
    deps,
    runtimeState,
    kernel,
    startupTrace,
    broadcast,
    broadcastToConnIds,
    clients,
    sharedGatewaySessionGenerationState,
    workerEnvironmentService,
    workerPlacementRuntime,
    terminalLaunchPolicy,
    terminalSessions,
    startChannel,
    stopChannel,
    lifecycle,
    startupState,
    pluginRuntime,
    resolvePluginGatewayContext,
    gatewayTls,
    bindHost,
    getResolvedAuth,
    authRateLimiter,
    browserAuthRateLimiter,
    nodeReapprovalCoordinator,
    gatewayPluginConfigAtStart,
    startupActivationSourceConfig,
    defaultWorkspaceDir,
    pluginManifestRecords,
    pluginMetadataSnapshot,
    ambientEnvTriggers,
    startChannels,
    broadcastPluginEvent,
    controlUiRootLifecycle,
    sidecarStartup,
    cfgAtStart,
    releaseStartupAccountStarts,
    cronReconciliation,
    cronStartState,
    prepareReloadCandidate,
    configSnapshot,
    channelManager,
    activateRuntimeSecrets,
    applyFixedGatewayOverlays,
    resolveSharedGatewaySessionGenerationForConfig,
    stopRegisteredPostReadySidecars,
    registerPostReadySidecars,
    registerGatewayLifetimeSidecars,
    registerConnectionDependentSidecars,
    unregisterConnectionDependentSidecar,
    chatMetadataLifecycle,
    gatewayRequestContext,
    getPluginMetadataSnapshot,
    getPluginNodeCapabilities,
  } = runtime;
  const databaseStartupAdmission = getAgentDatabaseStartupAdmission();
  const databasePreparationReady = createDeferredCore();
  const scheduleSessionFactsBackfill =
    minimalTestGateway || opts.updateCanary
      ? undefined
      : (
          await import("./server-startup-session-migration.js")
        ).createGatewaySessionFactsBackfillScheduler({
          scheduler: runtime.scheduler,
          signal: runtime.connectionWork.signal,
          waitForReady: () => kernel.startupMethodsReady,
          log,
        });
  const getReadiness = runtime.createHttpTransportOptions().getReadiness;
  const { attachGatewayWsConnectionHandler } = await startupTrace.measure(
    "gateway.ws-imports",
    () => import("./server/ws-connection.js"),
  );
  await startupTrace.measure("gateway.ws-attach", () =>
    attachGatewayWsConnectionHandler({
      wss: runtime.wss,
      clients,
      connectionWork: runtime.connectionWork,
      bootId: params.bootId,
      preauthConnectionBudget: runtime.preauthConnectionBudget,
      port,
      gatewayHost: bindHost ?? undefined,
      pluginSurfaceScheme: gatewayTls.enabled ? "https" : "http",
      getPluginNodeCapabilities,
      getResolvedAuth,
      gatewayExposure: { bindHost, tailscaleMode: runtime.tailscaleMode },
      getRequiredSharedGatewaySessionGeneration: sharedGatewaySessionGenerationState.reader,
      rateLimiter: authRateLimiter,
      browserRateLimiter: browserAuthRateLimiter,
      nodeReapprovalCoordinator,
      isConnectPending: () => !startupState.dispatchReady,
      startupMethodsReady: kernel.startupMethodsReady,
      isStartupPending: runtime.isGatewayStartupPending,
      isPendingWorkerNodeSetup: workerEnvironmentService?.hasPendingNodeEnrollmentSetup,
      admitsNodeSetupCompletion: workerEnvironmentService?.admitsNodeSetupCompletion,
      gatewayMethods: runtimeState.gatewayMethods,
      events: GATEWAY_EVENTS.filter(
        (event) =>
          (gatewaySubsystems.nodes || !event.startsWith("node.")) &&
          (gatewaySubsystems.portals || !event.startsWith("portal.")),
      ),
      logGateway: log,
      logHealth,
      logWsControl,
      extraHandlers: runtime.attachedGatewayExtraHandlers,
      getMethodRegistry: () => runtime.getAttachedGatewayMethodRegistry(),
      ...(workerEnvironmentService ? { workerConnectionService: workerEnvironmentService } : {}),
      broadcast,
      refreshHealthSnapshot: gatewayRequestContext.refreshHealthSnapshot,
      buildRequestContext: () => gatewayRequestContext,
    }),
  );
  await startupTrace.measure("http.listen", () => runtime.startListening());
  startupTrace.mark("http.bound");
  if (!opts.updateCanary) {
    runtime.startPermanentPortals(() =>
      broadcastPortalChange({ broadcast }, runtime.portalService),
    );
  }
  const worktreeMaintenanceReady =
    minimalTestGateway || opts.updateCanary
      ? undefined
      : startupTrace.measure("runtime.worktree-maintenance", async () => {
          const { prepareGatewayWorktreeMaintenance } =
            await import("./server-worktree-maintenance.js");
          if (lifecycle.closePreludeStarted) {
            return undefined;
          }
          const maintenance = withPluginRuntimeGatewayContextResolver(
            resolvePluginGatewayContext,
            () =>
              prepareGatewayWorktreeMaintenance({
                scheduler: runtime.scheduler,
                getRuntimeConfig: gatewayRequestContext.getRuntimeConfig,
                logHealth,
              }),
            { inheritRequestScope: false },
          );
          registerGatewayLifetimeSidecars({ name: "worktree-maintenance", stop: maintenance.stop });
          return maintenance;
        });
  const requestRuntimeReady = Promise.all([
    runtime.ensureRequestRuntimeReady(),
    worktreeMaintenanceReady,
  ]).then(([, worktreeMaintenance]) => {
    flushDiagnosticsTimeline();
    kernel.setDispatchReady(true);
    if (databaseStartupAdmission && !opts.updateCanary && !lifecycle.closePreludeStarted) {
      activateGatewayAgentDatabaseStartup({
        admission: databaseStartupAdmission,
        context: gatewayRequestContext,
        defaultWorkspaceDir,
        preparationReady: databasePreparationReady.promise,
        waitForPostReadyWork: params.waitForPostReadyWork,
        scheduleSessionFactsBackfill,
        getConfig: getRuntimeConfig,
        getPluginRegistry: () => pluginRuntime.registry,
        getPluginMetadataSnapshot,
        isCurrent: () => !lifecycle.closePreludeStarted,
        log,
      });
    }
    return worktreeMaintenance;
  });
  const earlyRuntimeReady = runtime.startEarlyRuntime();
  await Promise.allSettled([requestRuntimeReady, earlyRuntimeReady]);
  const worktreeMaintenance = await requestRuntimeReady;
  const earlyRuntime = await earlyRuntimeReady;
  const sessionDeliveryRecoveryMaxEnqueuedAt = Date.now();
  let postAttachRuntimeReturned = false;
  let scheduledServicesActivated = false;
  const activateScheduledServicesWhenReady = () => {
    if (
      opts.updateCanary ||
      lifecycle.closePreludeStarted ||
      !postAttachRuntimeReturned ||
      !startupState.sidecarsReady ||
      scheduledServicesActivated
    ) {
      return;
    }
    scheduledServicesActivated = true;
    void import("./server-runtime-services.js").then((gatewayRuntimeServices) => {
      if (lifecycle.closePreludeStarted) {
        return;
      }
      const activated = gatewayRuntimeServices.activateGatewayScheduledServices({
        scheduler: runtime.scheduler,
        minimalTestGateway,
        cfgAtStart,
        deps,
        sessionDeliveryRecoveryMaxEnqueuedAt,
        log,
        resolveGatewayContext: resolvePluginGatewayContext,
      });
      kernel.setScheduledServiceHandles(activated);
    });
  };
  const { startGatewayActiveWork } = await startupTrace.measure(
    "gateway.active-work-import",
    () => import("./server-work-metrics.js"),
  );
  const activeWorkInspectors = startGatewayActiveWork(runtime, log);
  const trackStartupWork = <T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const operation = Promise.resolve().then(() => run(runtime.connectionWork.signal));
    return runtime.connectionWork.track(() => operation);
  };
  let postAttachSpanSettled = false;
  let postAttachSidecarsReady = false;
  const postAttachHandles = await trackStartupWork(() =>
    startupTrace.measure("runtime.post-attach", () =>
      import("./server-startup-post-attach.js").then(({ startGatewayPostAttachRuntime }) =>
        startGatewayPostAttachRuntime({
          scheduler: runtime.scheduler,
          minimalTestGateway,
          updateCanary: opts.updateCanary,
          cfgAtStart,
          getConfig: getRuntimeConfig,
          port,
          log,
          isNixMode,
          startupStartedAt: opts.startupStartedAt,
          broadcastToConnIds,
          broadcast,
          getClientConnIds: gatewayRequestContext.getClientConnIds!,
          broadcastPluginEvent,
          controlUiRootLifecycle,
          gatewayPluginConfigAtStart,
          activationSourceConfig: startupActivationSourceConfig,
          pluginManifestRecords,
          ...(pluginMetadataSnapshot ? { pluginMetadataSnapshot } : {}),
          getCurrentPluginRegistry: () => pluginRuntime.registry,
          shouldStartPluginServices: () =>
            kernel.pluginRuntimeGeneration.currentServices() === null &&
            kernel.pluginRuntimeGeneration.getReloadStatus() === undefined,
          ambientEnvTriggers,
          pluginRegistry: pluginRuntime.registry,
          defaultWorkspaceDir,
          deps,
          startChannels,
          resolveGatewayContext: gatewayRequestContext.resolveGatewayContext!,
          logHooks,
          logChannels,
          unlockStartupMethods: kernel.unlockStartupMethods,
          refreshChatMetadata: chatMetadataLifecycle.refresh,
          loadStartupPlugins: async () => {
            const { loadGatewayStartupPluginRuntime } = await import("./server-startup-plugins.js");
            return loadGatewayStartupPluginRuntime({
              cfg: gatewayPluginConfigAtStart,
              signal: runtime.connectionWork.signal,
              activationSourceConfig: startupActivationSourceConfig,
              workspaceDir: runtime.pluginWorkspaceDir,
              log,
              baseMethods: runtime.baseMethods,
              coreGatewayMethodNames: runtime.coreGatewayMethodNames,
              hostServices: runtime.pluginHostServices,
              startupPluginIds: runtime.startupPluginIds,
              pluginLookUpTable: runtime.pluginLookUpTable,
              startupTrace,
              ambientEnvTriggers,
              resolveGatewayContext: resolvePluginGatewayContext,
            });
          },
          onStartupPluginsLoading: () => {
            startupState.pendingReason = "startup-sidecars";
          },
          onStartupPluginsLoaded: async (loaded) => {
            const activationCleanup: Promise<void>[] = [];
            const prepared = await runtime.prepareAttachedPluginRuntime(loaded, (completion) =>
              activationCleanup.push(completion),
            );
            try {
              if (lifecycle.closePreludeStarted) {
                return false;
              }
              prepared.publish();
              startupState.pendingReason = "startup-sidecars";
              prepared.afterCommit();
              const nodeCapabilitySurfaces = indexPluginNodeCapabilitySurfaces(
                getPluginNodeCapabilities(),
              );
              for (const client of clients) {
                reconcileClientPluginNodeCapabilities(client, nodeCapabilitySurfaces);
              }
              await runtime.refreshAttachedGatewayDiscovery(loaded.pluginRegistry);
              return true;
            } finally {
              await Promise.allSettled(activationCleanup);
            }
          },
          getCronService: kernel.getCronService,
          onChannelsStarted: releaseStartupAccountStarts,
          onPluginServices: (pluginServices) =>
            kernel.pluginRuntimeGeneration.setServices(pluginServices),
          onPostReadySidecars: registerPostReadySidecars,
          onGatewayLifetimeSidecars: registerGatewayLifetimeSidecars,
          trackStartupWork,
          unregisterConnectionDependentSidecar,
          startWorkerEnvironmentRuntime: async () => {
            if (lifecycle.closePreludeStarted) {
              return null;
            }
            if (workerEnvironmentService) {
              log.info("Prepared worker maintenance started in background");
              void startWorkerHumanPresence({
                clients,
                service: workerEnvironmentService,
                log,
                registerSidecar: registerGatewayLifetimeSidecars,
              }).then(
                () => log.info("Prepared worker maintenance finished"),
                (error: unknown) =>
                  log.warn(`Prepared worker maintenance failed: ${String(error)}`),
              );
            }
            databasePreparationReady.resolve();
            return workerPlacementRuntime
              ? await workerPlacementRuntime.startRuntime({
                  startupTrace,
                  isClosePreludeStarted: () => lifecycle.closePreludeStarted,
                  registerSidecar: registerConnectionDependentSidecars,
                  unregisterSidecar: unregisterConnectionDependentSidecar,
                })
              : null;
          },
          onSidecarsReady: () => {
            postAttachSidecarsReady = true;
            if (sidecarStartup === "defer" || postAttachSpanSettled) {
              kernel.markSidecarsReady();
            }
            activateScheduledServicesWhenReady();
          },
          getReadiness,
          isClosing: () => lifecycle.closePreludeStarted,
          startupTrace,
          sidecarStartup,
          waitForPostReadyWork: params.waitForPostReadyWork,
          activeWorkInspectors,
        }),
      ),
    ),
  );
  flushDiagnosticsTimeline();
  postAttachSpanSettled = true;
  if (postAttachSidecarsReady && sidecarStartup !== "defer") {
    kernel.markSidecarsReady();
  }
  kernel.setPostAttachHandles(postAttachHandles);
  if (minimalTestGateway) {
    databasePreparationReady.resolve();
  }
  startupTrace.detail("memory.ready", [
    ...collectGatewayProcessMemoryUsageMb(),
    ...(minimalTestGateway
      ? []
      : await startupTrace.measure("runtime.worker-pool-metrics", collectGatewayWorkerPoolMetrics)),
  ]);
  await logGatewayReady(
    {
      getReadiness,
      log,
      startupTrace,
      isClosing: () => lifecycle.closePreludeStarted,
      waitForAgentPreparation: databaseStartupAdmission?.waitForAgentPreparation,
    },
    opts.updateCanary,
  );
  finishGatewayRestartTrace("restart.ready", collectGatewayProcessMemoryUsageMb());
  if (opts.updateCanary) {
    return { startupSettled: postAttachHandles.startupSettled };
  }
  postAttachRuntimeReturned = true;
  activateScheduledServicesWhenReady();
  registerGatewayLifetimeSidecars(
    startOpenClawIdPeopleEvents({
      clients,
      service: runtime.openclawIdService,
      broadcastToConnIds,
      log,
    }),
  );
  runtime.openclawIdService.bindEffects(async () => {
    const [{ createOpenClawIdRemovalEffects }, { createOpenClawIdMemberActivity }] =
      await Promise.all([
        import("./openclaw-id/removal-effects.js"),
        import("./openclaw-id/member-activity.js"),
      ]);
    return {
      ...createOpenClawIdRemovalEffects({
        clients: () => clients.authorityClients,
        context: () => gatewayRequestContext,
        log,
      }),
      describeActivity: createOpenClawIdMemberActivity({ clients: () => clients }).describe,
    };
  });
  void runtime.openclawIdService
    .reconcileRuntimePolicy()
    .catch((error: unknown) => log.warn(`openclaw-id: start failed: ${String(error)}`));

  const { startManagedGatewayConfigReloader } = await import("./server-reload-managed.js");
  const assertRuntimeSecurityConfig = (cfg: OpenClawConfig, env?: NodeJS.ProcessEnv) => {
    assertGatewayRuntimeSecurityConfig({
      cfg,
      port,
      bindHost,
      controlUiEnabled: opts.controlUiEnabled ?? cfg.gateway?.controlUi?.enabled ?? true,
      tailscaleMode: runtime.tailscaleMode,
      resolvedAuth: resolveGatewayAuth({
        authConfig: cfg.gateway?.auth,
        tailscaleMode: runtime.tailscaleMode,
        env,
      }),
    });
  };
  const tlsRenewal = startGatewayTlsRenewal({
    scheduler: runtime.scheduler,
    runtime: gatewayTls,
    servers: runtime.httpServers,
    enabled: cfgAtStart.gateway?.reload?.mode !== "off",
    onRenewed: async () =>
      runtimeState.discovery?.update({
        gatewayTlsFingerprintSha256: gatewayTls.fingerprintSha256,
      }),
    log: log.child("tls"),
  });
  if (tlsRenewal) {
    gatewayRequestContext.getTlsRenewalValidFrom = tlsRenewal.getPendingValidFrom;
    registerGatewayLifetimeSidecars(tlsRenewal);
  }
  let appliedCustomPluginUiEnabled = isCustomPluginUiEnabled(gatewayPluginConfigAtStart);
  const configReloaderParams: Parameters<typeof startManagedGatewayConfigReloader>[0] = {
    scheduler: runtime.scheduler,
    onReloadEnabledChange: tlsRenewal?.setEnabled,
    configRevisionProjector: gatewayRequestContext.configRevisionProjector,
    resolveGatewayContext: resolvePluginGatewayContext,
    minimalTestGateway,
    initialConfig: getRuntimeConfig(),
    initialPluginInstallRecords: pluginMetadataSnapshot?.index.installRecords,
    initialCompareConfig: configSnapshot.sourceConfig,
    initialSnapshotRawHash: configSnapshot.exists ? hashConfigRaw(configSnapshot.raw) : null,
    initialAuthoredConfig: configSnapshot.parsed,
    initialSshSource: configSnapshot.authoredConfig?.gateway?.nodes?.ssh,
    initialIncludedPaths: configSnapshot.includedPaths ?? [],
    initialSnapshotValid: configSnapshot.valid,
    initialSnapshotIssues: configSnapshot.issues,
    watchPath: configSnapshot.path,
    readSnapshot: readConfigFileSnapshotForRuntimeTransaction,
    promoteSnapshot: promoteConfigSnapshotToLastKnownGood,
    subscribeToWrites: (listener, getAcceptedSource) =>
      registerConfigWriteListener(listener, {
        ownsRuntimeActivationFor: configSnapshot.path,
        preCommitRuntimePreflight: async (sourceConfig, runtimeRefresh, baseSnapshot) => {
          let runtimeConfig = sourceConfig;
          if (
            baseSnapshot?.valid &&
            isCredentialNeutralConfigChange(baseSnapshot.sourceConfig, sourceConfig)
          ) {
            runtimeConfig = { ...baseSnapshot.runtimeConfig };
            projectCredentialNeutralChange(runtimeConfig, baseSnapshot.sourceConfig, sourceConfig);
            copyConfigResolutionFacts(baseSnapshot.runtimeConfig, runtimeConfig);
          }
          const candidate = await prepareReloadCandidate({
            runtimeConfig,
            sourceConfig,
          });
          const prepare = () =>
            activateRuntimeSecrets(candidate.runtimeConfig, {
              reason: "reload",
              activate: false,
              env: candidate.runtimeEnv.env,
              includeAuthStoreRefs: runtimeRefresh?.includeAuthStoreRefs,
              assertCurrent: runtimeRefresh?.assertPreflightCurrent,
            });
          const prepared = await (runtimeRefresh?.prepareSecrets
            ? runtimeRefresh.prepareSecrets(candidate.runtimeConfig, prepare, getAcceptedSource?.())
            : prepare());
          const previousConfig = getRuntimeConfig();
          const plan = buildGatewayReloadPlan(
            diffGatewayReloadPaths(
              getRuntimeConfigSourceSnapshot() ?? configSnapshot.sourceConfig,
              sourceConfig,
              listConfigReloadRefinementPrefixes(),
            ),
            { previousConfig, candidateConfig: prepared.config },
          );
          if (runtimeRefresh?.requireImmediateApplication) {
            if (prepared.config.gateway?.reload?.mode === "off") {
              throw new Error(
                "The saved sign-in is inactive because Gateway reload is disabled. Enable config reload and restart the Gateway before retrying it.",
              );
            }
            if (plan.restartGateway || plan.reloadPlugins) {
              throw new Error(
                plan.reloadPlugins
                  ? "Update or enable the selected provider plugin in Plugins, then retry this saved sign-in. Your current connection is unchanged."
                  : "Apply the required Gateway settings update separately, then retry this saved sign-in. Your current connection is unchanged.",
              );
            }
          }
          if (plan.restartGateway) {
            await assertGatewayRestartCandidateAuth({
              cfg: prepared.config,
              auth: opts.auth,
              tailscale: opts.tailscale,
            });
          } else {
            assertRuntimeSecurityConfig(prepared.config, candidate.runtimeEnv.env);
          }
          return candidate;
        },
      }),
    deps,
    broadcast,
    getState: kernel.getReloadState,
    setState: (nextState) => {
      kernel.setReloadHookState(nextState);
      const previousCronState = kernel.swapCronState(nextState.cronState);
      if (previousCronState !== nextState.cronState) {
        cronStartState.handled = true;
      }
    },
    getPluginMetadataSnapshot,
    getPluginRegistry: () => runtime.pluginRuntime.registry,
    startChannel,
    stopChannel,
    getChannelAutostartSuppression: channelManager.getAutostartSuppression,
    stopPostReadySidecars: stopRegisteredPostReadySidecars,
    reloadPlugins: kernel.reloadPlugins,
    reloadPluginServices: async (config, serviceIds) => {
      const services = runtimeState.pluginServices;
      if (!services) {
        throw new Error("Plugin services are not attached");
      }
      await services.reload(config, serviceIds);
    },
    logHooks,
    logChannels,
    logCron,
    logReload,
    cronReconciliation,
    onCronRestart: () => {
      cronStartState.handled = true;
    },
    prepareTerminalConfig: (plan, nextConfig) => {
      terminalLaunchPolicy.prepareConfig(nextConfig, { restartPending: plan.restartGateway });
    },
    reconcileRuntimePolicy: async (nextConfig, phase) => {
      terminalSessions.closeDisallowedAgents((agentId) => terminalLaunchPolicy.resolve(agentId).ok);
      if (phase !== "committed") {
        return;
      }
      terminalSessions.updateDetachGraceMs(
        (nextConfig.gateway?.terminal?.detachedSessionTimeoutSeconds ??
          DEFAULT_TERMINAL_DETACH_SECONDS) * 1000,
      );
      disconnectDisallowedGatewayPolicyClients(clients.authorityClients, nextConfig);
      for (const nodeSession of runtime.nodeRegistry.refreshRuntimePolicy(nextConfig)) {
        refreshConnectedNodeSurfaceCaches({ context: gatewayRequestContext, nodeSession });
      }
      void runtime.openclawIdService.reconcileRuntimePolicy().catch((error: unknown) => {
        logReload.warn(`OpenClaw ID policy reconciliation failed: ${String(error)}`);
      });
      const reconciled = await Promise.allSettled([
        runtime.hostDesktopService.reconcileRuntimePolicy(),
        runtime.gatewayComputerService.reconcileRuntimePolicy(),
        workerEnvironmentService?.reconcileDesktopPolicy(),
        runtime.nodeDesktopService?.reconcileRuntimePolicy(),
        runtimeState.discovery?.update({ mdnsMode: nextConfig.discovery?.mdns?.mode }),
        (async () => {
          const customPluginUiEnabled = isCustomPluginUiEnabled(nextConfig);
          if (customPluginUiEnabled !== appliedCustomPluginUiEnabled) {
            const { listControlUiPluginCatalog } = await import("./control-ui-plugin-assets.js");
            const catalog = await listControlUiPluginCatalog();
            broadcast("plugins.controlUi.changed", { revision: catalog.revision });
            appliedCustomPluginUiEnabled = customPluginUiEnabled;
          }
        })(),
      ]);
      const failed = reconciled.find((result) => result.status === "rejected");
      if (failed) {
        throw failed.reason;
      }
    },
    commitRuntimePolicy: (nextConfig) => {
      controlUiRootLifecycle.setEnabled(
        opts.controlUiEnabled ?? nextConfig.gateway?.controlUi?.enabled ?? true,
      );
      runtime.configureDiagnostics(nextConfig);
      runtimeState.reconcileAuditPolicy?.(nextConfig);
      const rateLimit = nextConfig.gateway?.auth?.rateLimit;
      authRateLimiter.updateConfig(rateLimit);
      browserAuthRateLimiter.updateConfig({ ...rateLimit, exemptLoopback: false });
      nodeReapprovalCoordinator?.updateConfig(rateLimit);
      terminalLaunchPolicy.commitConfig();
      workerEnvironmentService?.schedulePreparedRefill();
    },
    acceptTerminalConfig: terminalLaunchPolicy.acceptConfig,
    channelManager,
    activateRuntimeSecrets,
    assertRuntimeSecurityConfig,
    prepareConfigCandidate: prepareReloadCandidate,
    applyRuntimeConfigOverrides: applyFixedGatewayOverlays,
    resolveSharedGatewaySessionGenerationForConfig,
    sharedGatewaySessionGenerationState,
    clients,
    ...(opts.hotReloadRecovery ? { requestRecoveryRestart: opts.hotReloadRecovery } : {}),
    restartRecoveryAvailable: opts.hotReloadRecovery !== undefined,
  };
  if (lifecycle.closePreludeStarted) {
    return { startupSettled: postAttachHandles.startupSettled };
  }
  const configReloader = startManagedGatewayConfigReloader(configReloaderParams);
  kernel.setConfigReloaderHandle(configReloader);
  await configReloader.ready;
  if (lifecycle.closePreludeStarted) {
    return { startupSettled: postAttachHandles.startupSettled };
  }
  await promoteConfigSnapshotToLastKnownGood(configSnapshot).catch((err: unknown) => {
    log.warn(`gateway: failed to promote config last-known-good backup: ${String(err)}`);
  });
  if (!minimalTestGateway) {
    const gatewayRuntimeServices = await import("./server-runtime-services.js");
    gatewayRuntimeServices.scheduleGatewayPostReadyMaintenance({
      scheduler: runtime.scheduler,
      signal: runtime.connectionWork.signal,
      delayMs: POST_READY_MAINTENANCE_DELAY_MS,
      isClosing: () => lifecycle.closePreludeStarted,
      waitForPostReadyWork: params.waitForPostReadyWork,
      startupMaintenance: runtime,
      scheduleSessionFactsBackfill,
      startMaintenance: () =>
        earlyRuntime.startMaintenance(activeWorkInspectors, resolvePluginGatewayContext),
      applyMaintenance: async (maintenance) => {
        if (lifecycle.closePreludeStarted) {
          await clearGatewayMaintenanceHandles(maintenance);
          return;
        }
        kernel.setMaintenanceHandles(maintenance);
        worktreeMaintenance?.startBackground();
        maintenance.startMediaCleanup();
      },
      shouldStartCron: () => !lifecycle.closePreludeStarted && !cronStartState.handled,
      markCronStartHandled: () => {
        cronStartState.handled = true;
      },
      cronState: runtimeState.cronState,
      cronReconciliation,
      cronConfig: cfgAtStart,
      logCron,
      log,
      recordPostReadyMemory: () => {
        startupTrace.detail("memory.post-ready", collectGatewayProcessMemoryUsageMb());
      },
    });
    if (
      process.platform === "darwin" &&
      cfgAtStart.desktop?.computer &&
      cfgAtStart.desktop.computer !== "off" &&
      cfgAtStart.plugins?.entries?.["cua-computer"]?.enabled
    ) {
      const { scheduleMacGatewayMaintenance } =
        await import("./desktop/mac-gateway-maintenance.js");
      registerGatewayLifetimeSidecars(
        scheduleMacGatewayMaintenance({
          service: runtime.gatewayComputerService,
          scheduler: runtime.scheduler,
          delayMs: POST_READY_MAINTENANCE_DELAY_MS,
          isClosing: () => {
            if (lifecycle.closePreludeStarted) {
              return true;
            }
            const live = getRuntimeConfig();
            return (
              live.desktop?.computer !== cfgAtStart.desktop?.computer ||
              live.plugins?.enabled === false ||
              live.plugins?.entries?.["cua-computer"]?.enabled !== true
            );
          },
          waitForReady: params.waitForPostReadyWork,
          isBusy: () => !getReadiness().coreReady || !isGatewayInstallationSettled(),
          log,
        }),
      );
    }
    if (opts.pruneRecoveryImages) {
      registerGatewayLifetimeSidecars(
        gatewayRuntimeServices.scheduleGatewayIdleTask({
          id: "maintenance:recovery-images",
          scheduler: runtime.scheduler,
          delayMs: POST_READY_MAINTENANCE_DELAY_MS,
          retryDelayMs: POST_READY_MAINTENANCE_DELAY_MS,
          isClosing: () => lifecycle.closePreludeStarted,
          waitForReady: params.waitForPostReadyWork,
          isBusy: () =>
            !getReadiness().coreReady ||
            getActiveGatewayRootWorkCount({ excludeCurrent: true }) > 0,
          run: opts.pruneRecoveryImages,
          log,
          errorMessage: "Recovery image cleanup failed",
        }),
      );
    }
    const startupInstallPaths = [
      ...Object.values(pluginMetadataSnapshot?.index.installRecords ?? {}).flatMap((record) =>
        record.installPath ? [record.installPath] : [],
      ),
      ...(pluginMetadataSnapshot?.plugins.flatMap((record) =>
        record.setupSource
          ? [record.rootDir, record.source, record.setupSource]
          : [record.rootDir, record.source],
      ) ?? []),
    ];
    registerGatewayLifetimeSidecars(
      gatewayRuntimeServices.scheduleGatewayIdleTask({
        id: "maintenance:retained-plugin-generations",
        scheduler: runtime.scheduler,
        delayMs: RETAINED_PLUGIN_CLEANUP_DELAY_MS,
        retryDelayMs: RETAINED_PLUGIN_CLEANUP_DELAY_MS,
        repeatDelayMs: 60 * 60_000,
        isClosing: () => lifecycle.closePreludeStarted,
        isBusy: () => getActiveGatewayRootWorkCount({ excludeCurrent: true }) > 0,
        run: async () => {
          await params.waitForPostReadyWork();
          if (await checkGatewayInstallationReplacement()) {
            return;
          }
          const { cleanupGatewayRetiredPluginArtifacts } =
            await import("./server-retained-plugin-cleanup.js");
          await cleanupGatewayRetiredPluginArtifacts({
            log,
            startupInstallPaths,
            startupConfig: cfgAtStart,
            signal: runtime.connectionWork.signal,
            assertCurrent: () => {
              if (lifecycle.closePreludeStarted) {
                throw runtime.connectionWork.signal.reason ?? new Error("Gateway is closing");
              }
            },
          });
        },
        log,
        errorMessage: "retained npm generation cleanup failed",
      }),
    );
  } else {
    startupTrace.detail("memory.post-ready", collectGatewayProcessMemoryUsageMb());
  }
  return { startupSettled: postAttachHandles.startupSettled };
}
