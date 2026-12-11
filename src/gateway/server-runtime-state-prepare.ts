import type { IncomingMessage, ServerResponse } from "node:http";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { listLoadedChannelPluginsForRegistry } from "../channels/plugins/registry-loaded.js";
import type { ChannelId } from "../channels/plugins/types.public.js";
import { createDefaultDeps } from "../cli/deps.js";
import { getRuntimeConfig } from "../config/io.js";
import { resolveStateDir } from "../config/state-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadOrCreateProcessDeviceIdentityAsync } from "../infra/device-identity-async.js";
import { readDevicePairingNodeSnapshot } from "../infra/device-pairing-store-readonly.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { loadGatewayTlsServerRuntime } from "../infra/tls/gateway.js";
import type { createSubsystemLogger } from "../logging/subsystem.js";
import { runtimeForLogger } from "../logging/subsystem.js";
import type { createPluginRegistryOwner } from "../plugins/runtime.js";
import { isGatewayDraining } from "../process/command-queue.js";
import { getActiveGatewayRootWorkCount } from "../process/gateway-work-admission.js";
import type { RuntimeEnv } from "../runtime.js";
import { getActiveSecretsRuntimeConfigSnapshot } from "../secrets/runtime-state.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  canIsolateAgentDatabase,
  listAgentDatabaseAdmissionRefusals,
} from "../state/agent-database-admission.js";
import { openClawStateDatabaseCache } from "../state/openclaw-state-db-cache.js";
import { resolveDatabasePath } from "../state/openclaw-state-db.paths.js";
import { createGatewayAuthRateLimiter } from "./auth-rate-limit.js";
import { resolveGatewayAuth } from "./auth.js";
import { createDesktopSessionRegistry } from "./desktop/session-registry.js";
import { publishHooksTokenEnvKey } from "./hooks.js";
import { STARTUP_UNAVAILABLE_GATEWAY_METHODS } from "./methods/core-method-policy.js";
import { isLoopbackHost } from "./net.js";
import { createNodeReapprovalCoordinator } from "./node-reapproval-coordinator.js";
import { openclawIdAttentionIntent } from "./notification-intent.js";
import {
  resolveOpenClawIdOwnerAccount,
  resolveOpenClawIdOwnerProfile,
} from "./openclaw-id/owner-account.js";
import { createOpenClawIdService } from "./openclaw-id/service.js";
import { GatewayOperatorAccessUnavailableError } from "./operator-access-policy.js";
import { createGatewayConnectionState } from "./server-connection-state.js";
import { createGatewayControlUiRootLifecycle } from "./server-control-ui-root.js";
import type { GatewayInstanceRuntime } from "./server-instance-runtime.types.js";
import type { GatewayServerLiveState } from "./server-live-state.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import type { GatewayPluginReloadStatus } from "./server-plugin-reload-status.types.js";
import { SharedGatewaySessionGenerationState } from "./server-shared-auth-generation.js";
import { isChannelStartupSuppressedByEnvironment } from "./server-sidecar-startup-mode.js";
import type { prepareGatewayServerBootstrap } from "./server-startup-bootstrap.js";
import { createGatewayTransportBridge } from "./server-transport-bridge.js";
import { createWizardSessionTracker } from "./server-wizard-sessions.js";
import { createGatewayEventLoopHealthMonitor } from "./server/event-loop-health.js";
import { getHealthVersion, incrementPresenceVersion } from "./server/health-state.js";
import { resolveHookClientIpConfig } from "./server/hook-client-ip-config.js";
import { createPresencePublisher } from "./server/presence-events.js";
import { createReadinessChecker, createStartupChecker } from "./server/readiness.js";
import { resolveSharedGatewaySessionGeneration } from "./server/ws-shared-generation.js";

type GatewayBootstrap = Awaited<ReturnType<typeof prepareGatewayServerBootstrap>>;
type GatewayLogger = ReturnType<typeof createSubsystemLogger>;
type ChannelRuntime = ReturnType<
  (typeof import("../plugins/runtime/runtime-channel.js"))["createRuntimeChannel"]
>;

export async function prepareGatewayKernelState(params: {
  bootstrap: GatewayBootstrap;
  scheduler: GatewayScheduler;
  bootId: string;
  pluginRegistryOwner: ReturnType<typeof createPluginRegistryOwner>;
  getPluginReloadStatus: () => GatewayPluginReloadStatus | undefined;
  port: number;
  opts: GatewayBootstrap["opts"];
  log: GatewayLogger;
  logChannels: GatewayLogger;
  logHooks: GatewayLogger;
  logPlugins: GatewayLogger;
  gatewayRuntime: ReturnType<typeof import("../logging/subsystem.js").runtimeForLogger>;
  resolveChannelRuntime: () => Promise<ChannelRuntime>;
}) {
  const {
    bootstrap,
    scheduler,
    bootId,
    port,
    opts,
    log,
    logChannels,
    logHooks,
    logPlugins,
    gatewayRuntime,
    resolveChannelRuntime: getChannelRuntime,
  } = params;
  const {
    pluginBootstrap,
    workerEnvironmentStartup,
    startupTrace,
    cfgAtStart,
    resolvedStartupAuthOverride,
    startupTailscaleOverride,
    ambientAutostartSuppressedChannelIds,
    minimalTestGateway,
    pluginGatewayContext,
    resolvePluginGatewayContext,
  } = bootstrap;
  const pluginRuntime = Object.assign(params.pluginRegistryOwner, {
    baseGatewayMethods: pluginBootstrap.baseGatewayMethods,
  });
  const listGatewayStartupChannelPlugins = (registry = pluginRuntime.registry) =>
    listLoadedChannelPluginsForRegistry(registry);
  // Policy can enable an already-approved node without restarting the Gateway.
  // These owners allocate streams only when an authorized observation starts.
  const desktopSessionRegistry = createDesktopSessionRegistry();
  const nodeDesktopStreamBroker = (
    await startupTrace.measure(
      "node-desktop.runtime-import",
      () => import("./desktop/node-stream-broker.js"),
    )
  ).createNodeDesktopStreamBroker();
  const hostDesktopService = (
    await startupTrace.measure(
      "host-desktop.runtime-import",
      () => import("./desktop/host-source.js"),
    )
  ).createHostDesktopService({
    getConfig: () => getRuntimeConfig().desktop?.host,
    registry: desktopSessionRegistry,
  });
  const gatewayComputerService = (
    await startupTrace.measure(
      "computer.runtime-import",
      () => import("./desktop/computer-service.js"),
    )
  ).createGatewayComputerService({
    getConfig: getRuntimeConfig,
    getPluginRegistry: () => pluginRuntime.registry,
    hostDesktopService,
  });
  await startupTrace.measure("device-identity", () =>
    loadOrCreateProcessDeviceIdentityAsync().catch(() => {
      // Chat fingerprints are optional; admission owns the bounded unavailability warning.
    }),
  );
  await startupTrace.measure("device-pairing", () => readDevicePairingNodeSnapshot());
  const workerEnvironmentRuntime = workerEnvironmentStartup
    ? await startupTrace.measure("worker-environments.runtime-imports", async () => {
        const workerModule = await import("./server-worker-environment-startup.js");
        return await workerModule.createGatewayWorkerEnvironmentRuntime({
          scheduler,
          getPluginRegistry: () => pluginRuntime.registry,
          getPortalRuntime: () => pluginGatewayContext.current,
          resolveGatewayContext: resolvePluginGatewayContext,
          desktopSessionRegistry,
          nodeDesktopStreamBroker,
          startup: workerEnvironmentStartup,
          log,
        });
      })
    : {};
  const {
    workerEnvironmentService,
    workerLiveEvents,
    nodeWorkerGatewayNamespace,
    nodeWorkerBundleRetention,
    runtimeInstall,
    bindDeviceNodeControl,
    bindWorkerNodeDesktopControl,
    bindNodeWorkspaceBindingResolver,
    handleNodeWorkerBundleTransferRequest,
    handleWorkerBootstrapArtifactTransferRequest,
    handleNodeWorkspaceTransferRequest,
  } = workerEnvironmentRuntime;
  // Assigned once approval managers exist; placement dispatch must not run before then.
  const workerDispatchAuthority = {
    revoke: (_params: { sessionId: string; sessionKeys: readonly string[] }): void => {
      throw new Error("Worker dispatch authority revocation is not ready");
    },
  };
  const workerPlacementModule = workerEnvironmentStartup
    ? await startupTrace.measure(
        "worker-environments.placement-module",
        () => import("./server-worker-placement-startup.js"),
      )
    : undefined;
  const getCommittedRuntimeConfig = () => {
    const context = resolvePluginGatewayContext();
    if (!context) {
      throw new GatewayOperatorAccessUnavailableError();
    }
    return (context.getCommittedRuntimeConfig ?? context.getRuntimeConfig)();
  };
  const githubPublicationRuntime =
    workerEnvironmentStartup && workerPlacementModule
      ? workerPlacementModule.createGatewayGitHubPublicationRuntime({
          placements: workerEnvironmentStartup.placementStore,
          prepareRepositoryIntegration: async (
            identity,
            input,
          ): ReturnType<
            import("./repository-publication-integration.js").PrepareRepositoryPublicationIntegration
          > => {
            if (!workerPlacement) {
              throw new Error("Repository publication worker is unavailable");
            }
            return await workerPlacement.prepareRepositoryPublication(identity, input);
          },
          ...(workerEnvironmentService ? { environments: workerEnvironmentService } : {}),
          getCommittedRuntimeConfig,
          warn: (message) => log.warn(message),
        })
      : undefined;
  const workerPlacement =
    workerEnvironmentService &&
    workerEnvironmentStartup &&
    nodeWorkerGatewayNamespace &&
    workerPlacementModule
      ? await startupTrace.measure("worker-environments.placement-runtime", async () =>
          workerPlacementModule.createGatewayWorkerPlacementRuntime({
            scheduler,
            placements: workerEnvironmentStartup.placementStore,
            hasDesktopSession: desktopSessionRegistry.hasSession,
            initialPlacements: await workerEnvironmentStartup.placementStore.listAsync(),
            getCommittedRuntimeConfig,
            environments: workerEnvironmentService,
            gatewayNamespace: nodeWorkerGatewayNamespace,
            nodeWorkerBundleRetention,
            getSessionChangeContext: () => pluginGatewayContext.current,
            persistAbandonedPartial: async (request) => {
              // Placement runtime starts before chat state exists; callers run only after startup.
              const partial = connectionState.chatRunState.resolveBuffer(request.runId, {
                final: true,
              });
              const text = partial.displayText ?? partial.text;
              if (!text.trim() && !request.missingToolResultText) {
                return;
              }
              const transcript =
                await import("./server-methods/chat-transcript-persistence.runtime.js");
              await transcript.persistAbortedPartials({
                context: { logGateway: log },
                missingToolResultText: request.missingToolResultText,
                snapshots: [
                  transcript.captureAbortedPartial({
                    ...request,
                    text,
                    abortOrigin: "placement-abandon",
                    session: await transcript.prepareChatAbortSessionSnapshot({
                      cfg: getCommittedRuntimeConfig(),
                      key: request.sessionKey,
                      agentId: request.agentId,
                    }),
                  }),
                ],
              });
            },
            cancelSessionWork: async (request) => {
              const context = pluginGatewayContext.current;
              if (!context) {
                throw new Error("Worker session cancellation is not ready");
              }
              const { cancelGatewayWorkerSessionWork } =
                await import("./server-worker-placement-cancel.js");
              await cancelGatewayWorkerSessionWork(context, request);
            },
            revokeSessionAuthority: (request) => workerDispatchAuthority.revoke(request),
            info: (message) => log.info(message),
            warn: (message) => log.warn(message),
            ...(githubPublicationRuntime ? { githubPublicationRuntime } : {}),
          }),
        )
      : undefined;
  const workerPlacementRuntime = workerPlacement
    ? { ...workerPlacement, runtimeInstall }
    : undefined;
  if (workerPlacementRuntime && workerEnvironmentService) {
    const { createDevicePlacementDemandReader, createDevicePlacementDemandReaderAsync } =
      await import("./worker-environments/device-placement-demand.js");
    const demandSources = {
      resolveGatewayContext: resolvePluginGatewayContext,
      placements: workerPlacementRuntime.placements,
      environments: workerEnvironmentService,
    };
    Object.assign(workerPlacementRuntime.dispatchService, {
      getAdmittedDeviceSessionCounts: createDevicePlacementDemandReader(demandSources),
      getAdmittedDeviceSessionCountsAsync: createDevicePlacementDemandReaderAsync(demandSources),
    });
    bindNodeWorkspaceBindingResolver?.(workerPlacementRuntime.resolveNodeWorkspaceBinding);
    workerEnvironmentRuntime.bindWorkerSessionDispatch?.(
      workerPlacementRuntime.dispatchService.dispatch,
      workerPlacementRuntime.dispatchService.waitForInitialPlacement,
    );
  }
  const bindDeviceNodeRuntime = bindDeviceNodeControl
    ? (transport: Parameters<NonNullable<typeof bindDeviceNodeControl>>[0]) => {
        bindDeviceNodeControl(transport);
        workerPlacementRuntime?.bindNodeWorkerSupervisorTransport(transport);
      }
    : undefined;
  const workerPlacementControlAvailable = workerPlacementRuntime?.dispatchService;
  const channelLogs = Object.fromEntries(
    listGatewayStartupChannelPlugins().map((plugin) => [plugin.id, logChannels.child(plugin.id)]),
  ) as Record<ChannelId, ReturnType<typeof createSubsystemLogger>>;
  const channelRuntimeEnvs: Partial<Record<ChannelId, RuntimeEnv>> = Object.fromEntries(
    Object.entries(channelLogs).map(([id, logger]) => [id, runtimeForLogger(logger)]),
  );
  const listStartupChannelGatewayMethods = (registry = pluginRuntime.registry) => {
    const methods: string[] = [];
    for (const plugin of listGatewayStartupChannelPlugins(registry)) {
      methods.push(...(plugin.gatewayMethods ?? []));
      for (const descriptor of plugin.gatewayMethodDescriptors ?? []) {
        methods.push(descriptor.name);
      }
    }
    return methods;
  };
  const listActiveGatewayMethods = (nextBaseGatewayMethods: string[]) =>
    uniqueStrings([...nextBaseGatewayMethods, ...listStartupChannelGatewayMethods()]).filter(
      (method) =>
        (workerPlacementControlAvailable || method !== "sessions.dispatch") &&
        (workerPlacementControlAvailable ||
          (method !== "sessions.reclaim" && method !== "sessions.move")) &&
        (workerEnvironmentService ||
          (method !== "desktop.launch" &&
            method !== "worker.desktop.observe" &&
            method !== "worker.desktop.launch")),
    );
  const runtimeConfig = await startupTrace.measure("runtime.config", async () => {
    const { resolveGatewayRuntimeConfig } = await import("./server-runtime-config.js");
    return resolveGatewayRuntimeConfig({
      cfg: cfgAtStart,
      port,
      bind: opts.bind,
      host: opts.host,
      controlUiEnabled: opts.controlUiEnabled,
      auth: resolvedStartupAuthOverride,
      tailscale: startupTailscaleOverride,
    });
  });
  const {
    bindHost,
    controlUiEnabled,
    controlUiBasePath,
    controlUiRoot: controlUiRootOverride,
    resolvedAuth,
    tailscaleConfig,
    tailscaleMode,
  } = runtimeConfig;
  if (bootstrap.generatedStartupAuthToken && isLoopbackHost(bindHost)) {
    const { ensureStartupLocalCliPairing } = await startupTrace.measure(
      "runtime.local-cli-pairing-import",
      () => import("./startup-local-cli-pairing.js"),
    );
    const pairingResult = await startupTrace.measure("runtime.local-cli-pairing", () =>
      ensureStartupLocalCliPairing(),
    );
    if (pairingResult === "created") {
      log.info("runtime-only gateway auth paired the local CLI device before readiness");
    } else if (pairingResult === "unavailable") {
      log.warn(
        "runtime-only gateway auth could not prepare local CLI device credentials; configure gateway.auth.token or gateway.auth.password for CLI access",
      );
    }
  }
  const getResolvedAuth = () =>
    resolveGatewayAuth({
      authConfig:
        getActiveSecretsRuntimeConfigSnapshot()?.config.gateway?.auth ??
        getRuntimeConfig().gateway?.auth,
      authOverride: resolvedStartupAuthOverride,
      env: process.env,
      tailscaleMode,
    });
  const resolveSharedGatewaySessionGenerationForConfig = (config: OpenClawConfig) =>
    resolveSharedGatewaySessionGeneration(
      resolveGatewayAuth({
        authConfig: config.gateway?.auth,
        authOverride: resolvedStartupAuthOverride,
        env: process.env,
        tailscaleMode,
      }),
      config.gateway?.trustedProxies,
    );
  const resolveCurrentSharedGatewaySessionGeneration = () =>
    resolveSharedGatewaySessionGeneration(
      getResolvedAuth(),
      getRuntimeConfig().gateway?.trustedProxies,
    );
  const resolveSharedGatewaySessionGenerationForRuntimeSnapshot = () =>
    resolveSharedGatewaySessionGenerationForConfig(getRuntimeConfig());
  const sharedGatewaySessionGenerationState = new SharedGatewaySessionGenerationState({
    current: resolveCurrentSharedGatewaySessionGeneration(),
    required: null,
  });
  const resolveSharedOwnerGeneration = (): string | null => {
    const auth = getResolvedAuth();
    return auth.mode === "token" || auth.mode === "password"
      ? (sharedGatewaySessionGenerationState.requiredGeneration ?? null)
      : null;
  };
  const initialHooksConfig = runtimeConfig.hooksConfig;
  // Publish before startup prepares plugins and other host exec owners.
  publishHooksTokenEnvKey(initialHooksConfig);
  const initialHookClientIpConfig = resolveHookClientIpConfig(cfgAtStart);

  const rateLimitConfig = cfgAtStart.gateway?.auth?.rateLimit;
  const authRateLimiter = createGatewayAuthRateLimiter(rateLimitConfig, {
    scheduler,
    id: "auth/main",
  });
  // Browser-origin attempts are throttled even when local CLI clients are exempt.
  const browserAuthRateLimiter = createGatewayAuthRateLimiter(
    {
      ...rateLimitConfig,
      exemptLoopback: false,
    },
    { scheduler, id: "auth/browser" },
  );
  const nodeReapprovalCoordinator = createNodeReapprovalCoordinator(rateLimitConfig, { scheduler });

  const controlUiRootLifecycle = await startupTrace.measure("control-ui.root", () =>
    createGatewayControlUiRootLifecycle({
      controlUiRootOverride,
      controlUiEnabled,
      gatewayRuntime,
      log,
    }),
  );
  const { createTerminalLaunchPolicy } = await startupTrace.measure(
    "terminal.launch-import",
    () => import("./terminal/launch.js"),
  );
  const terminalLaunchPolicy = createTerminalLaunchPolicy(cfgAtStart);

  const { runDefaultChannelSetupWizard, runDefaultSetupWizard } = await startupTrace.measure(
    "gateway.wizard-imports",
    () => import("./server-methods/wizard.js"),
  );
  const wizardRunner = opts.wizardRunner ?? runDefaultSetupWizard;
  const channelWizardRunner = opts.channelWizardRunner ?? runDefaultChannelSetupWizard;
  const { wizardSessions, findRunningWizard, purgeWizardSession } = createWizardSessionTracker();
  const systemAgentSessions: GatewayRequestContext["systemAgentSessions"] = new Map();

  const deps = createDefaultDeps();
  const runtimeStateRef: { current: GatewayServerLiveState | null } = { current: null };
  const cronStartState = { handled: false };
  const gatewayTls = await startupTrace.measure("tls.runtime", () =>
    loadGatewayTlsServerRuntime(cfgAtStart.gateway?.tls, log.child("tls")),
  );
  const serverStartedAt = Date.now();
  const readinessEventLoopHealth = createGatewayEventLoopHealthMonitor({
    scheduler,
    isIdle: () => getActiveGatewayRootWorkCount({ excludeCurrent: true }) === 0,
  });
  const startupState = {
    sidecarsReady: minimalTestGateway,
    pendingReason: "startup-sidecars",
    dispatchReady: false,
  };
  const unavailableGatewayMethods = new Set<string>(
    minimalTestGateway ? [] : STARTUP_UNAVAILABLE_GATEWAY_METHODS,
  );
  const lifecycle = { closePreludeStarted: false };
  const startupAccountStarts = createDeferredCore();
  const gatewayInstanceRuntimeRef: { current: GatewayInstanceRuntime | undefined } = {
    current: undefined,
  };
  // Internal principals belong to this server generation and become usable only after bind.
  // Closing flips this first so delayed channel work cannot enter a retired context.

  const { createChannelManager } = await startupTrace.measure(
    "gateway.channel-manager-import",
    () => import("./server-channels.js"),
  );
  const channelManager = createChannelManager({
    scheduler,
    getRuntimeConfig,
    resolveGatewayContext: resolvePluginGatewayContext,
    channelLogs,
    channelRuntimeEnvs,
    resolveChannelRuntime: getChannelRuntime,
    getPluginRegistry: () => pluginRuntime.registry,
    startupTrace,
    deferStartupAccountStartsUntil: startupAccountStarts.promise,
    getNativeApprovalRuntime: () => gatewayInstanceRuntimeRef.current?.nativeApprovals,
    ambientAutostartSuppressedChannelIds,
    ...(opts.tryRecoverChannelAutostartSuppression
      ? { tryRecoverAutostartSuppression: opts.tryRecoverChannelAutostartSuppression }
      : {}),
    isClosing: () => lifecycle.closePreludeStarted,
  });
  channelManager.setAutostartSuppression(opts.channelAutostartSuppression ?? null);
  const sidecarStartup = opts.sidecarStartup ?? "start";
  const isGatewayStartupPending = () =>
    (!startupState.dispatchReady ||
      !startupState.sidecarsReady ||
      unavailableGatewayMethods.size > 0) &&
    !lifecycle.closePreludeStarted;
  const startupCheckerDeps = {
    startedAt: serverStartedAt,
    getStartupPending: isGatewayStartupPending,
    getStartupPendingReason: () => startupState.pendingReason,
    getGatewayDraining: () => lifecycle.closePreludeStarted || isGatewayDraining(),
  };
  const getStartup = createStartupChecker(
    { ...startupCheckerDeps, gatewayBootId: bootId },
    listAgentDatabaseAdmissionRefusals,
  );
  const getReadiness = createReadinessChecker({
    channelManager,
    ...startupCheckerDeps,
    getEventLoopHealth: readinessEventLoopHealth.snapshot,
    getStateDatabaseFailure: () =>
      openClawStateDatabaseCache.getOpenClawStateDatabaseRecordedFailure(resolveDatabasePath()),
    getAgentDatabaseAdmissionRefusals: () => {
      const cfg = getRuntimeConfig();
      return listAgentDatabaseAdmissionRefusals().filter(
        (refusal) =>
          refusal.code === "agent-deletion" || !canIsolateAgentDatabase(cfg, refusal.agentId),
      );
    },
    getPluginReloadStatus: params.getPluginReloadStatus,
    isChatSendAvailable: () => !unavailableGatewayMethods.has("chat.send"),
    shouldSkipChannelReadiness: isChannelStartupSuppressedByEnvironment,
  });
  const watchNodeRequestHandler: {
    current?: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
  } = {};
  // Preserve the operator-visible startup log order even though transport binds later.
  log.info("starting HTTP server...");
  const connectionState = await startupTrace.measure("runtime.state", () =>
    createGatewayConnectionState({
      resolveSharedOwnerGeneration,
      resolveGatewayContext: resolvePluginGatewayContext,
      scheduler,
      bootId,
      cfg: cfgAtStart,
      getRuntimeConfig,
    }),
  );
  const transportBridge = createGatewayTransportBridge();
  // Inert until the Labs switch is on; the switch is reconciled after ready. Saved
  // device-token bindings are read now, before any listener admits a connection.
  const openclawIdService = createOpenClawIdService({
    memberRolePresets: bootstrap.memberRolePresets,
    getConfig: () => getRuntimeConfig().gateway?.openclawId,
    getStateDir: () => resolveStateDir(),
    getGatewayServer: () => transportBridge.current()?.httpServer,
    log: log.child("openclaw-id"),
    onOwnerAttention: (item, isCurrent) => {
      const ownerAccountId = resolveOpenClawIdOwnerAccount();
      void resolveOpenClawIdOwnerProfile().then(
        (owner) =>
          connectionState.deliverNotification(
            openclawIdAttentionIntent({
              item,
              ownerProfileId: owner?.profileId,
              isOwnerCurrent: () => resolveOpenClawIdOwnerAccount() === ownerAccountId,
              isCurrent,
            }),
          ),
        (error: unknown) => log.warn(`openclaw-id: owner alert skipped: ${String(error)}`),
      );
    },
  });
  void openclawIdService.loadTokenBindings();
  const presencePublisher = createPresencePublisher({
    scheduler,
    broadcast: connectionState.broadcast,
    incrementPresenceVersion,
    getHealthVersion,
    prepare: () => {
      const projection = connectionState.getSessionRowProjection();
      return projection?.needsMembershipPreparation() ? projection.prepareMembership() : undefined;
    },
  });
  const createHttpTransportOptions = () => ({
    scheduler: params.scheduler,
    cfg: cfgAtStart,
    getRuntimeConfig,
    bindHost,
    port,
    controlUiEnabled: opts.controlUiEnabled,
    controlUiBasePath,
    controlUiRoot: controlUiRootLifecycle.state,
    openAiChatCompletionsEnabled: opts.openAiChatCompletionsEnabled,
    openResponsesEnabled: opts.openResponsesEnabled,
    resolvedAuth,
    rateLimiter: authRateLimiter,
    joinRateLimiter: browserAuthRateLimiter,
    isTerminalEnabled: terminalLaunchPolicy.isEnabled,
    gatewayTls,
    getResolvedAuth,
    hooksConfig: () =>
      runtimeStateRef.current === null ? initialHooksConfig : runtimeStateRef.current.hooksConfig,
    getHookClientIpConfig: () =>
      runtimeStateRef.current?.hookClientIpConfig ?? initialHookClientIpConfig,
    pluginRegistry: pluginRuntime.registry,
    getPluginRouteRegistry: () => pluginRuntime.registry,
    isRequestRuntimeReady: () => startupState.dispatchReady,
    isStartupPluginRuntimeReady: () => startupState.sidecarsReady,
    // Safe mode holds an account until breaker recovery, or until a manual channels.start
    // brings it to ready (its routes are registered by then).
    isChannelAutostartSuppressed: () =>
      channelManager.getAutostartSuppression() !== null &&
      Object.values(channelManager.getRuntimeSnapshot().channelAccounts).some((accounts) =>
        Object.values(accounts ?? {}).some(
          (account) =>
            account.enabled !== false &&
            account.configured !== false &&
            account.lifecycle !== "ready",
        ),
      ),
    getGatewayRequestContext: resolvePluginGatewayContext,
    deps,
    log,
    logHooks,
    logPlugins,
    getReadiness,
    getStartup,
    isStartupPending: isGatewayStartupPending,
    handleWatchNodeRequest: async (req: IncomingMessage, res: ServerResponse) =>
      (await watchNodeRequestHandler.current?.(req, res)) ?? false,
    handleNodeWorkerBundleTransferRequest,
    handleWorkerBootstrapArtifactTransferRequest,
    handleNodeWorkspaceTransferRequest,
    workerIngressEnabled: Boolean(workerEnvironmentService),
    desktopSessionRegistry,
    nodeDesktopStreamBroker,
    clients: connectionState.clients,
    tailscaleMode,
  });
  return {
    ...bootstrap,
    scheduler,
    bootId,
    pluginRuntime,
    workerEnvironmentService,
    workerLiveEvents,
    bindDeviceNodeControl: bindDeviceNodeRuntime,
    bindWorkerNodeDesktopControl,
    workerDispatchAuthority,
    workerPlacementRuntime,
    githubPublicationRuntime,
    githubPublicationService: githubPublicationRuntime?.coordinator,
    workerPlacementControlAvailable,
    desktopSessionRegistry,
    nodeDesktopStreamBroker,
    hostDesktopService,
    openclawIdService,
    gatewayComputerService,
    channelLogs,
    channelRuntimeEnvs,
    listStartupChannelGatewayMethods,
    listActiveGatewayMethods,
    bindHost,
    controlUiRootLifecycle,
    controlUiBasePath,
    resolvedAuth,
    tailscaleConfig,
    tailscaleMode,
    getResolvedAuth,
    resolveSharedGatewaySessionGenerationForConfig,
    resolveSharedGatewaySessionGenerationForRuntimeSnapshot,
    sharedGatewaySessionGenerationState,
    resolveSharedOwnerGeneration,
    initialHooksConfig,
    initialHookClientIpConfig,
    authRateLimiter,
    browserAuthRateLimiter,
    nodeReapprovalCoordinator,
    terminalLaunchPolicy,
    wizardRunner,
    channelWizardRunner,
    wizardSessions,
    findRunningWizard,
    purgeWizardSession,
    systemAgentSessions,
    deps,
    runtimeStateRef,
    cronStartState,
    gatewayTls,
    readinessEventLoopHealth,
    startupState,
    unavailableGatewayMethods,
    getReadiness,
    lifecycle,
    releaseStartupAccountStarts: startupAccountStarts.resolve,
    gatewayInstanceRuntimeRef,
    channelManager,
    sidecarStartup,
    isGatewayStartupPending,
    pluginGatewayContext,
    watchNodeRequestHandler,
    createHttpTransportOptions,
    transportBridge,
    ...connectionState,
    publishPresence: presencePublisher.publish,
    stopPresencePublications: presencePublisher.stop,
  };
}
