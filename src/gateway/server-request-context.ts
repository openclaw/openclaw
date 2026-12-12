import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_IDS,
  hasGatewayClientCap,
  type GatewayClientId,
} from "../../packages/gateway-protocol/src/client-info.js";
import { getRuntimeConfig } from "../config/io.js";
import { isInsideGatewayShutdownCleanupChain } from "../process/gateway-work-admission.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { getAgentDatabaseStartupAdmission } from "../state/agent-database-startup.js";
import { getResidentUserProfileDisplay } from "../state/user-profile-list.js";
import { NODE_DESKTOP_SERVICE_CONTEXT } from "./desktop/node-source-context.js";
import { invalidateGatewayDeviceRevocation } from "./device-revocation.js";
import { ScopeUpgradeCoordinator } from "./device-scope-upgrade.js";
import { participationExecApprovalRecipient } from "./exec-approval-delivery.js";
import type { ExecApprovalRecord } from "./exec-approval-manager.js";
import { canResolveParticipationExecApproval } from "./exec-approval-participation.js";
import { prepareGatewayRecipientProfile } from "./expected-profile.js";
import { currentOwnerDevicePrincipal } from "./openclaw-id/tunnel-principal.js";
import { publishOperatorRoleConfigChange } from "./operator-role-policy.js";
import { WEBSOCKET_OPEN_READY_STATE } from "./server-constants.js";
import type { startGatewayCoreRuntime } from "./server-core-runtime.js";
import {
  canAccessInvitedApprovalSession,
  readApprovalRequestSource,
  prepareProjectedApprovalSessionAccess,
} from "./server-methods/approval-record-lookup.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/types.js";
import {
  disconnectStaleSharedGatewayAuthClients,
  enforceSharedGatewaySessionGenerationForConfigWrite,
} from "./server-shared-auth-generation.js";
import {
  recordClientPresenceActivity,
  refreshClientPresence,
  snapshotClientPresence,
} from "./server/client-presence.js";
import type { GatewayClientRegistry } from "./server/client-registry.js";
import { getHealthCache } from "./server/health-state.js";
import { disconnectDisallowedGatewayPolicyClients } from "./server/ws-origin-policy.js";
import { invalidateGatewayPolicyClient } from "./server/ws-policy-close.js";
import { resolveSessionRequestTargets } from "./session-request-targets.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";

type GatewayCoreRuntime = Awaited<ReturnType<typeof startGatewayCoreRuntime>>;

type GatewayRequestContextRuntime = Pick<
  GatewayRequestContext,
  | "deps"
  | "mentionInbox"
  | "execApprovalManager"
  | "questionManager"
  | "forwardPluginApprovalRequest"
  | "forwardExecApprovalRequest"
  | "forwardSystemAgentApprovalRequest"
  | "forwardSystemAgentApprovalResolved"
  | "execApprovalIosPushDelivery"
  | "approvalWebPushDelivery"
  | "approvalChannelDelivery"
  | "pluginApprovalIosPushDelivery"
  | "pluginApprovalManager"
  | "placementStandingGrants"
  | "systemAgentApprovalManager"
  | "loadGatewayModelCatalog"
  | "loadGatewayModelCatalogSnapshot"
  | "readPreparedGatewayModelCatalog"
  | "readPreparedGatewayModelCatalogBatch"
  | "getRuntimeSnapshot"
  | "broadcast"
  | "publishPresence"
  | "broadcastToConnIds"
  | "captureChatHistoryEventSeq"
  | "nodeSendToSession"
  | "nodeSendToAllSubscribed"
  | "nodeSubscribe"
  | "nodeUnsubscribe"
  | "nodeUnsubscribeAll"
  | "nodeRegistry"
  | "workerEnvironmentService"
  | "hostDesktopService"
  | "openclawIdService"
  | "gatewayComputerService"
  | "githubPublicationService"
  | "validateAgentRuntimeApprovalAuthority"
  | "terminalSessions"
  | "agentRunSeq"
  | "chatRunState"
  | "addChatRun"
  | "removeChatRun"
  | "subscribeSessionMessageEvents"
  | "unsubscribeSessionMessageEvents"
  | "dedupe"
  | "wizardSessions"
  | "systemAgentSessions"
  | "findRunningWizard"
  | "purgeWizardSession"
  | "startChannel"
  | "stopChannel"
  | "markChannelLoggedOut"
  | "wizardRunner"
  | "channelWizardRunner"
  | "broadcastVoiceWakeChanged"
  | "broadcastVoiceWakeRoutingChanged"
  | "unavailableGatewayMethods"
> &
  Pick<
    GatewayCoreRuntime,
    | "scheduler"
    | "getSessionRowProjection"
    | "forgetConnectionAncestors"
    | "refreshGatewayHealthSnapshotWithRuntime"
    | "hasTalkNodeConnected"
    | "sharedGatewaySessionGenerationState"
    | "resolveSharedGatewaySessionGenerationForRuntimeSnapshot"
    | "workerPlacementControlAvailable"
    | "getAttachedGatewayMethodRegistry"
    | "getReadiness"
  > & {
    sessionObserver: NonNullable<GatewayRequestContext["sessionObserver"]>;
    sessionActivitySummaries?: GatewayRequestContext["sessionActivitySummaries"];
    channelAdmissionAudit?: GatewayRequestContext["channelAdmissionAudit"];
    sessionCompanion: NonNullable<GatewayRequestContext["sessionCompanion"]>;
    isConnectionActive: NonNullable<GatewayRequestContext["isConnectionActive"]>;
    clients: GatewayClientRegistry;
    gatewayTls: Pick<GatewayCoreRuntime["gatewayTls"], "enabled" | "fingerprintSha256">;
    nodeDesktopService?: GatewayCoreRuntime["nodeDesktopService"];
    cancelRunBoundApprovals?: GatewayCoreRuntime["cancelRunBoundApprovals"];
    connectionWork: Pick<GatewayCoreRuntime["connectionWork"], "track">;
    runtimeState: Pick<
      GatewayCoreRuntime["runtimeState"],
      "cronState" | "controlUiSessionPullRequests" | "sessionViewerPresence"
    > & {
      configReloader: Pick<
        GatewayCoreRuntime["runtimeState"]["configReloader"],
        "getCommittedRuntimeConfig" | "isConfigReloadSettled" | "getDeferredChannelReloads"
      >;
    };
    lifecycle: Pick<GatewayCoreRuntime["lifecycle"], "closePreludeStarted">;
    transportBridge: Pick<
      GatewayCoreRuntime["transportBridge"],
      "getPortalService" | "getMcpAppSandboxPort" | "ensureSandboxHostPort"
    >;
    terminalLaunchPolicy: Pick<GatewayCoreRuntime["terminalLaunchPolicy"], "resolve" | "isEnabled">;
    approvalSessionEvents: { replay: GatewayRequestContext["listSessionPendingApprovals"] };
    watchNodeHttpRuntime: Pick<
      GatewayCoreRuntime["watchNodeHttpRuntime"],
      "invalidateSessionsForDevice" | "disconnectSessionsForDevice"
    >;
    sessionEventSubscribers: Pick<
      GatewayCoreRuntime["sessionEventSubscribers"],
      "subscribe" | "unsubscribe" | "getAll"
    >;
    sessionMessageSubscribers: Pick<
      GatewayCoreRuntime["sessionMessageSubscribers"],
      "get" | "unsubscribeAll"
    >;
    toolEventRecipients: Pick<
      GatewayCoreRuntime["toolEventRecipients"],
      "add" | "removeConnection"
    >;
    readinessEventLoopHealth: Pick<GatewayCoreRuntime["readinessEventLoopHealth"], "snapshot">;
    kernel: Pick<
      GatewayCoreRuntime["kernel"],
      "applyPluginLifecycleChange" | "getConfigReloaderHotReloadStatus"
    > & {
      pluginRuntimeGeneration: Pick<
        GatewayCoreRuntime["kernel"]["pluginRuntimeGeneration"],
        "getReloadStatus"
      >;
    };
    workerEnvironmentStartup:
      | Pick<NonNullable<GatewayCoreRuntime["workerEnvironmentStartup"]>, "placementStore">
      | undefined;
    workerPlacementRuntime:
      | {
          diskSpace: GatewayRequestContext["workerPlacementDiskSpaceReader"];
          runnerAvailability: GatewayRequestContext["workerPlacementRunnerAvailabilityReader"];
          runtimeInstall?: GatewayRequestContext["workerPlacementRuntimeInstallReader"];
          repositoryWorkspaceMutationService: GatewayRequestContext["workerRepositoryWorkspaceMutationService"];
        }
      | undefined;
  };

type GatewayRequestContextParams = {
  runtime: GatewayRequestContextRuntime;
  configRevisionProjector: GatewayRequestContext["configRevisionProjector"];
  chatMetadataLifecycle: {
    read: GatewayRequestContext["readChatMetadata"];
    readModelsList?: GatewayRequestContext["readPreparedModelsList"];
    readStartup: GatewayRequestContext["readChatStartupProjection"];
  };
  log: GatewayRequestContext["logGateway"];
  logHealth: GatewayRequestContext["logHealth"];
};

const EXEC_APPROVAL_CLIENT_IDS: ReadonlySet<GatewayClientId> = new Set([
  GATEWAY_CLIENT_IDS.MACOS_APP,
  GATEWAY_CLIENT_IDS.IOS_APP,
  GATEWAY_CLIENT_IDS.ANDROID_APP,
]);

function canDeliverApprovals(
  gatewayClient: GatewayClient,
  approvalKind: "exec" | "plugin" | "system-agent",
  record?: Pick<ExecApprovalRecord, "participation">,
): boolean {
  if (gatewayClient.invalidated) {
    return false;
  }
  const scopes = gatewayClient.connect.scopes ?? [];
  const hasApprovalScope =
    (approvalKind === "exec"
      ? canResolveParticipationExecApproval(record, gatewayClient)
      : undefined) ??
    (scopes.includes("operator.admin") || scopes.includes("operator.approvals"));
  if (!hasApprovalScope) {
    return false;
  }
  // Scope grants approval access; it does not prove the client renders this approval kind.
  // Stable ids preserve shipped clients while explicit caps describe newer non-UI bridges.
  return (
    gatewayClient.internal?.approvalRuntime === true ||
    gatewayClient.connect.client.id === GATEWAY_CLIENT_IDS.CONTROL_UI ||
    hasGatewayClientCap(gatewayClient.connect.caps, GATEWAY_CLIENT_CAPS.APPROVALS) ||
    (approvalKind === "exec" &&
      (EXEC_APPROVAL_CLIENT_IDS.has(gatewayClient.connect.client.id) ||
        hasGatewayClientCap(gatewayClient.connect.caps, GATEWAY_CLIENT_CAPS.EXEC_APPROVALS))) ||
    (approvalKind === "plugin" &&
      (gatewayClient.connect.client.id === GATEWAY_CLIENT_IDS.TUI ||
        hasGatewayClientCap(gatewayClient.connect.caps, GATEWAY_CLIENT_CAPS.PLUGIN_APPROVALS)))
  );
}

export function createGatewayRequestContext(
  params: GatewayRequestContextParams,
): GatewayRequestContext {
  const { runtime } = params;
  const agentDatabaseStartup = getAgentDatabaseStartupAdmission();
  const {
    connectionWork,
    runtimeState,
    lifecycle,
    cancelRunBoundApprovals,
    clients,
    broadcast,
    nodeRegistry,
    sharedGatewaySessionGenerationState,
    resolveSharedGatewaySessionGenerationForRuntimeSnapshot,
    sessionEventSubscribers,
    sessionMessageSubscribers,
    sessionObserver,
    sessionActivitySummaries,
  } = runtime;
  const { getPortalService } = runtime.transportBridge;
  const workerSessionPlacementService = runtime.workerEnvironmentStartup?.placementStore;
  const workerPlacementDiskSpaceReader = runtime.workerPlacementRuntime?.diskSpace;
  const workerPlacementRunnerAvailabilityReader =
    runtime.workerPlacementRuntime?.runnerAvailability;
  const workerPlacementRuntimeInstallReader = runtime.workerPlacementRuntime?.runtimeInstall;
  const workerRepositoryWorkspaceMutationService =
    runtime.workerPlacementRuntime?.repositoryWorkspaceMutationService;
  const {
    invalidateSessionsForDevice: invalidateDeviceTransports,
    disconnectSessionsForDevice: disconnectDeviceTransports,
  } = runtime.watchNodeHttpRuntime;
  const scopeUpgradeCoordinator = new ScopeUpgradeCoordinator(runtime.scheduler);
  const getClientConnIds: NonNullable<GatewayRequestContext["getClientConnIds"]> = (filter) => {
    const connIds = new Set<string>();
    for (const gatewayClient of clients) {
      if (
        gatewayClient.connId &&
        !gatewayClient.invalidated &&
        (!filter || filter(gatewayClient))
      ) {
        connIds.add(gatewayClient.connId);
      }
    }
    return connIds;
  };
  function* deviceClients(deviceId: string, role?: string) {
    for (const client of clients) {
      if (client.connect.device?.id === deviceId && (!role || client.connect.role === role)) {
        yield client;
      }
    }
  }
  const context: GatewayRequestContext = {
    // The close sequence drains received connection work (closing the scope)
    // before plugin-service cleanup runs. Dispatches issued from the close's
    // own shutdown-cleanup chain are not "received" work: they track into the
    // caller's scope (the close's cleanup work), never the drained connection
    // scope, so owner-bound cleanup RPCs stay admissible through the drain.
    trackExecution: (run) =>
      isInsideGatewayShutdownCleanupChain() ? trackAsyncWork(run) : connectionWork.track(run),
    deps: runtime.deps,
    configRevisionProjector: params.configRevisionProjector,
    // Keep cron reads live so config hot reload can swap cron/store state without rebuilding
    // every handler closure that already holds this request context.
    get cron() {
      return runtimeState.cronState.cron;
    },
    get cronStorePath() {
      return runtimeState.cronState.storePath;
    },
    getRuntimeConfig,
    ...(agentDatabaseStartup
      ? {
          agentDatabaseStartup: agentDatabaseStartup.observation,
        }
      : {}),
    resolveSessionRequestTargets: (request) =>
      resolveSessionRequestTargets({ ...request, context }),
    getCommittedRuntimeConfig: () =>
      runtimeState.configReloader.getCommittedRuntimeConfig?.() ?? getRuntimeConfig(),
    isConfigReloadSettled: () =>
      !lifecycle.closePreludeStarted && runtimeState.configReloader.isConfigReloadSettled(),
    getDeferredChannelReloads: () =>
      lifecycle.closePreludeStarted
        ? []
        : (runtimeState.configReloader.getDeferredChannelReloads?.() ?? []),
    getGatewayMethodRegistry: runtime.getAttachedGatewayMethodRegistry,
    get gatewayTlsFingerprint() {
      return runtime.gatewayTls.enabled ? runtime.gatewayTls.fingerprintSha256 : undefined;
    },
    controlUiSessionPullRequests: runtimeState.controlUiSessionPullRequests,
    sessionViewerPresence: runtimeState.sessionViewerPresence,
    sessionCompanion: runtime.sessionCompanion,
    sessionObserver,
    sessionActivitySummaries,
    channelAdmissionAudit: runtime.channelAdmissionAudit,
    mentionInbox: runtime.mentionInbox,
    applyPluginLifecycleChange: runtime.kernel.applyPluginLifecycleChange,
    getMcpAppSandboxPort: runtime.transportBridge.getMcpAppSandboxPort,
    ensureSandboxHostPort: runtime.transportBridge.ensureSandboxHostPort,
    get portalService() {
      return getPortalService?.();
    },
    resolveTerminalLaunchPolicy: runtime.terminalLaunchPolicy.resolve,
    isTerminalEnabled: runtime.terminalLaunchPolicy.isEnabled,
    execApprovalManager: runtime.execApprovalManager,
    questionManager: runtime.questionManager,
    scopeUpgradeCoordinator,
    cancelRunBoundApprovals: cancelRunBoundApprovals
      ? (runId) => cancelRunBoundApprovals(runId, context)
      : undefined,
    forwardPluginApprovalRequest: runtime.forwardPluginApprovalRequest,
    forwardExecApprovalRequest: runtime.forwardExecApprovalRequest,
    forwardSystemAgentApprovalRequest: runtime.forwardSystemAgentApprovalRequest,
    forwardSystemAgentApprovalResolved: runtime.forwardSystemAgentApprovalResolved,
    execApprovalIosPushDelivery: runtime.execApprovalIosPushDelivery,
    approvalWebPushDelivery: runtime.approvalWebPushDelivery,
    approvalChannelDelivery: runtime.approvalChannelDelivery,
    pluginApprovalIosPushDelivery: runtime.pluginApprovalIosPushDelivery,
    pluginApprovalManager: runtime.pluginApprovalManager,
    placementStandingGrants: runtime.placementStandingGrants,
    systemAgentApprovalManager: runtime.systemAgentApprovalManager,
    listSessionPendingApprovals: runtime.approvalSessionEvents.replay,
    loadGatewayModelCatalog: runtime.loadGatewayModelCatalog,
    loadGatewayModelCatalogSnapshot: runtime.loadGatewayModelCatalogSnapshot,
    ...(runtime.readPreparedGatewayModelCatalog
      ? { readPreparedGatewayModelCatalog: runtime.readPreparedGatewayModelCatalog }
      : {}),
    ...(runtime.readPreparedGatewayModelCatalogBatch
      ? { readPreparedGatewayModelCatalogBatch: runtime.readPreparedGatewayModelCatalogBatch }
      : {}),
    readChatMetadata: params.chatMetadataLifecycle.read,
    readPreparedModelsList: params.chatMetadataLifecycle.readModelsList,
    ...(params.chatMetadataLifecycle.readStartup
      ? { readChatStartupProjection: params.chatMetadataLifecycle.readStartup }
      : {}),
    getHealthCache,
    getReadiness: runtime.getReadiness,
    refreshHealthSnapshot: runtime.refreshGatewayHealthSnapshotWithRuntime,
    logHealth: params.logHealth,
    logGateway: params.log,
    broadcast,
    publishPresence: runtime.publishPresence,
    captureChatHistoryEventSeq: runtime.captureChatHistoryEventSeq,
    getPresenceSnapshot: () => snapshotClientPresence(clients),
    broadcastToConnIds: (event, payload, connIds, opts) => {
      const id =
        (event === "exec.approval.requested" || event === "exec.approval.resolved") &&
        payload &&
        typeof payload === "object" &&
        "id" in payload &&
        typeof payload.id === "string"
          ? payload.id
          : undefined;
      const participationApprovalRecipient = id
        ? participationExecApprovalRecipient(runtime.execApprovalManager, id)
        : undefined;
      runtime.broadcastToConnIds(
        event,
        payload,
        connIds,
        participationApprovalRecipient ? { ...opts, participationApprovalRecipient } : opts,
      );
    },
    nodeSendToSession: runtime.nodeSendToSession,
    nodeSendToAllSubscribed: runtime.nodeSendToAllSubscribed,
    nodeSubscribe: runtime.nodeSubscribe,
    nodeUnsubscribe: runtime.nodeUnsubscribe,
    nodeUnsubscribeAll: runtime.nodeUnsubscribeAll,
    hasConnectedTalkNode: runtime.hasTalkNodeConnected,
    isConnectionActive: runtime.isConnectionActive,
    recordClientActivity: (client) => {
      if (recordClientPresenceActivity(clients, client)) {
        runtime.publishPresence();
      }
    },
    hasExecApprovalClients: (excludeConnId?: string) => {
      for (const gatewayClient of clients) {
        if (excludeConnId && gatewayClient.connId === excludeConnId) {
          continue;
        }
        if (canDeliverApprovals(gatewayClient, "exec")) {
          return true;
        }
      }
      return false;
    },
    getApprovalClientConnIds: (opts = {}) =>
      getClientConnIds(
        (gatewayClient) =>
          (!opts.excludeConnId || gatewayClient.connId !== opts.excludeConnId) &&
          (!opts.record?.participation ||
            runtime.execApprovalManager?.getLiveSnapshot(opts.record.id) === opts.record) &&
          canDeliverApprovals(gatewayClient, opts.approvalKind ?? "exec", opts.record) &&
          (!opts.record ||
            (((opts.approvalKind ?? "exec") === "exec"
              ? canResolveParticipationExecApproval(opts.record, gatewayClient)
              : undefined) ??
              canAccessInvitedApprovalSession({
                ...readApprovalRequestSource(opts.record),
                client: gatewayClient,
                cfg: getRuntimeConfig(),
                prepared: prepareProjectedApprovalSessionAccess({
                  cfg: getRuntimeConfig(),
                  client: gatewayClient,
                  projection: runtime.getSessionRowProjection(),
                }),
              }))) &&
          (!opts.filter || opts.filter(gatewayClient, opts.record)),
      ),
    getClientConnIds,
    hasConnectedClientsForDevice: (deviceId: string) => {
      for (const gatewayClient of clients) {
        if (gatewayClient.connect.device?.id === deviceId && !gatewayClient.invalidated) {
          return true;
        }
      }
      return false;
    },
    refreshConnectedUserProfile: (profile) => {
      let presenceChanged = false;
      // Prepare every recipient before any presence or session refresh can fan out.
      // A merge may change peers other than the profile edited by the current RPC.
      for (const gatewayClient of clients) {
        prepareGatewayRecipientProfile(gatewayClient);
      }
      for (const gatewayClient of clients) {
        if (
          gatewayClient.invalidated ||
          gatewayClient.socket.readyState !== WEBSOCKET_OPEN_READY_STATE
        ) {
          continue;
        }
        const authenticatedUserProfile = gatewayClient.authenticatedUserProfile;
        if (!authenticatedUserProfile) {
          continue;
        }
        const canonicalProfileId = gatewayClient.preparedRecipientProfileId;
        try {
          const currentProfile = profile
            ? authenticatedUserProfile.profileId === profile.id || canonicalProfileId === profile.id
              ? profile
              : undefined
            : canonicalProfileId
              ? getResidentUserProfileDisplay(canonicalProfileId)
              : undefined;
          // Global invalidation must not renew unchanged presence rows. Explicit
          // callbacks can arrive after their caller has attached the new profile.
          if (
            !currentProfile ||
            (profile === undefined &&
              authenticatedUserProfile.profileId === currentProfile.id &&
              authenticatedUserProfile.displayName === currentProfile.displayName &&
              authenticatedUserProfile.avatarRevision === currentProfile.avatarRevision &&
              authenticatedUserProfile.hasAvatar === currentProfile.hasAvatar)
          ) {
            continue;
          }
          Object.assign(authenticatedUserProfile, {
            profileId: currentProfile.id,
            displayName: currentProfile.displayName,
            avatarRevision: currentProfile.avatarRevision,
            hasAvatar: currentProfile.hasAvatar,
            updatedAt: profile?.updatedAt ?? authenticatedUserProfile.updatedAt,
          });
          presenceChanged = refreshClientPresence(clients, gatewayClient) || presenceChanged;
        } catch {
          gatewayClient.preparedRecipientProfileId = undefined;
        }
      }
      if (presenceChanged) {
        runtime.publishPresence();
      }
      disconnectDisallowedGatewayPolicyClients(
        clients.authorityClients,
        context.getCommittedRuntimeConfig?.() ?? getRuntimeConfig(),
      );
    },
    invalidateClientsForDevice: (deviceId: string, opts?: { role?: string; reason?: string }) => {
      const reason = opts?.reason ?? "device-invalidated";
      invalidateGatewayDeviceRevocation(context, deviceId, opts?.role);
      for (const gatewayClient of deviceClients(deviceId, opts?.role)) {
        // Retire node-owned projections and pending invokes synchronously; socket
        // close remains separate so already-buffered requests fail authorization.
        if (gatewayClient.connId) {
          nodeRegistry.invalidateConnectionForPairingChange(gatewayClient.connId, reason);
        }
        gatewayClient.invalidated = true;
        gatewayClient.invalidatedReason = reason;
      }
      invalidateDeviceTransports?.(deviceId, opts);
    },
    disconnectClientsForDevice: (deviceId: string, opts?: { role?: string }) => {
      invalidateGatewayDeviceRevocation(context, deviceId, opts?.role);
      for (const gatewayClient of deviceClients(deviceId, opts?.role)) {
        invalidateGatewayPolicyClient(gatewayClient, {
          reason: "device-removed",
          code: 4001,
          message: "device removed",
        });
      }
      disconnectDeviceTransports?.(deviceId, opts);
    },
    disconnectClientsForUserProfile: (profileId: string, opts?: { roleOnly?: boolean }) => {
      for (const gatewayClient of clients.authorityClients) {
        if (gatewayClient.authenticatedUserProfile?.profileId !== profileId) {
          continue;
        }
        if (opts?.roleOnly && currentOwnerDevicePrincipal(gatewayClient)) {
          continue;
        }
        invalidateGatewayPolicyClient(gatewayClient, {
          reason: "operator-role-changed",
          code: 4001,
          message: "operator role changed",
        });
      }
    },
    sharedGatewaySessionGenerationState,
    disconnectClientsUsingSharedGatewayAuth: () => {
      disconnectStaleSharedGatewayAuthClients({
        clients,
        expectedGeneration: null,
        state: sharedGatewaySessionGenerationState,
      });
    },
    enforceSharedGatewayAuthGenerationForConfigWrite: (nextConfig, previousConfig) => {
      enforceSharedGatewaySessionGenerationForConfigWrite({
        state: sharedGatewaySessionGenerationState,
        nextConfig,
        resolveRuntimeSnapshotGeneration: resolveSharedGatewaySessionGenerationForRuntimeSnapshot,
        clients,
        transition: { previous: previousConfig, next: getRuntimeConfig() },
      });
      publishOperatorRoleConfigChange(context);
    },
    nodeRegistry,
    ...(runtime.nodeDesktopService
      ? { [NODE_DESKTOP_SERVICE_CONTEXT]: runtime.nodeDesktopService }
      : {}),
    ...(runtime.workerEnvironmentService
      ? { workerEnvironmentService: runtime.workerEnvironmentService }
      : {}),
    ...(runtime.hostDesktopService ? { hostDesktopService: runtime.hostDesktopService } : {}),
    ...(runtime.openclawIdService ? { openclawIdService: runtime.openclawIdService } : {}),
    ...(runtime.gatewayComputerService
      ? { gatewayComputerService: runtime.gatewayComputerService }
      : {}),
    ...(workerSessionPlacementService ? { workerSessionPlacementService } : {}),
    ...(workerPlacementDiskSpaceReader ? { workerPlacementDiskSpaceReader } : {}),
    ...(workerPlacementRunnerAvailabilityReader ? { workerPlacementRunnerAvailabilityReader } : {}),
    ...(workerPlacementRuntimeInstallReader ? { workerPlacementRuntimeInstallReader } : {}),
    ...(workerRepositoryWorkspaceMutationService
      ? { workerRepositoryWorkspaceMutationService }
      : {}),
    validateAgentRuntimeApprovalAuthority: runtime.validateAgentRuntimeApprovalAuthority,
    ...(runtime.workerPlacementControlAvailable
      ? { workerPlacementDispatchService: runtime.workerPlacementControlAvailable }
      : {}),
    ...(runtime.githubPublicationService
      ? { githubPublicationService: runtime.githubPublicationService }
      : {}),
    terminalSessions: runtime.terminalSessions,
    agentRunSeq: runtime.agentRunSeq,
    chatRunState: runtime.chatRunState,
    addChatRun: runtime.addChatRun,
    removeChatRun: runtime.removeChatRun,
    subscribeSessionEvents: sessionEventSubscribers.subscribe,
    unsubscribeSessionEvents: sessionEventSubscribers.unsubscribe,
    forgetConnectionAncestors: runtime.forgetConnectionAncestors,
    subscribeSessionMessageEvents: runtime.subscribeSessionMessageEvents,
    unsubscribeSessionMessageEvents: runtime.unsubscribeSessionMessageEvents,
    unsubscribeAllSessionEvents: (connId) => {
      sessionEventSubscribers.unsubscribe(connId);
      sessionMessageSubscribers.unsubscribeAll(connId);
      runtime.toolEventRecipients.removeConnection(connId);
      sessionObserver.removeConnection(connId);
      // PR replace-sets share this websocket cleanup boundary with session events.
      runtimeState.controlUiSessionPullRequests?.unsubscribe(connId);
      runtimeState.sessionViewerPresence?.unsubscribe(connId);
    },
    getSessionEventSubscriberConnIds: sessionEventSubscribers.getAll,
    getSessionMessageSubscriberConnIds: sessionMessageSubscribers.get,
    registerToolEventRecipient: runtime.toolEventRecipients.add,
    dedupe: runtime.dedupe,
    wizardSessions: runtime.wizardSessions,
    systemAgentSessions: runtime.systemAgentSessions,
    findRunningWizard: runtime.findRunningWizard,
    purgeWizardSession: runtime.purgeWizardSession,
    getRuntimeSnapshot: runtime.getRuntimeSnapshot,
    getEventLoopHealth: runtime.readinessEventLoopHealth.snapshot,
    getConfigReloaderHotReloadStatus: runtime.kernel.getConfigReloaderHotReloadStatus,
    getPluginReloadStatus: runtime.kernel.pluginRuntimeGeneration.getReloadStatus,
    startChannel: runtime.startChannel,
    stopChannel: runtime.stopChannel,
    markChannelLoggedOut: runtime.markChannelLoggedOut,
    wizardRunner: runtime.wizardRunner,
    channelWizardRunner: runtime.channelWizardRunner,
    broadcastVoiceWakeChanged: runtime.broadcastVoiceWakeChanged,
    broadcastVoiceWakeRoutingChanged: runtime.broadcastVoiceWakeRoutingChanged,
    unavailableGatewayMethods: runtime.unavailableGatewayMethods,
  };
  return bindSessionRowProjection(context, runtime.getSessionRowProjection);
}
