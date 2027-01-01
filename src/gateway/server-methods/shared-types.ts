import type { GatewayClientCap } from "../../../packages/gateway-protocol/src/client-info.js";
import type {
  SessionApprovalReplay,
  SystemAgentChatQuestion,
  SystemAgentWizardCancel,
  WizardAnswer,
} from "../../../packages/gateway-protocol/src/index.js";
import type {
  ConnectParams,
  RequestFrame,
} from "../../../packages/gateway-protocol/src/schema/frames.js";
import type { AdmittedRunInvocationAuthority } from "../../agents/admitted-run-operator-authority.types.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import type { CliDeps } from "../../cli/deps.types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { AgentRunDelegatedAuthority } from "../../infra/agent-run-authority.types.js";
import type { DiffReadTiming } from "../../infra/diff-read-timing.js";
import type { ExecApprovalRequest, ExecApprovalResolved } from "../../infra/exec-approvals.js";
import type {
  PluginApprovalRequest,
  PluginApprovalRequestPayload,
} from "../../infra/plugin-approvals.js";
import type { UsageCostRefreshRequest } from "../../infra/session-cost-usage-refresh.types.js";
import type {
  SystemAgentApprovalRequest,
  SystemAgentApprovalRequestPayload,
  SystemAgentApprovalResolved,
} from "../../infra/system-agent-approvals.js";
import type { SubsystemLogger } from "../../logging/subsystem.js";
import type { PluginRuntimeCore } from "../../plugins/runtime/types-core.js";
import type { SystemAgentOperatorProposal } from "../../system-agent/operation-types.js";
import type { WizardSession } from "../../wizard/session.js";
import type { AgentRuntimeApprovalAuthorityValidator } from "../agent-runtime-approval-authority.js";
import type { InternalAgentTurnFacadeFactory } from "../agent-turn/internal-facade.types.js";
import type {
  GatewayDeferredChannelReload,
  GatewayHotReloadStatus,
} from "../config-reload-status.types.js";
import type { GatewayConfigRevisionProjector } from "../config-revision-token.js";
import type { ScopeUpgradeCoordinator } from "../device-scope-upgrade.js";
import type { ExecApprovalManager, ExecApprovalRecord } from "../exec-approval-manager.js";
import type { HealthSummary, ReadinessChecker } from "../health/types.js";
import type { LiveTextProjectionText } from "../live-text-continuity.js";
import type { MentionInbox } from "../mention-inbox.contracts.js";
import type { GatewayMethodRegistryView } from "../methods/descriptor.js";
import type { NodeRegistry } from "../node-registry.js";
import type { PlacementStandingGrantRuntime } from "../operator-approval-placement-grants.js";
import type { GatewayOperatorRoleActor } from "../operator-role-actor.js";
import type { GatewayPortalService } from "../portals/portal-service.js";
import type { QuestionManager } from "../question-manager.js";
import type {
  ChannelAccountStartOutcome,
  ChannelRuntimeSnapshot,
  ChannelRuntimeSnapshotOptions,
  StartChannelOptions,
} from "../server-channel-runtime.types.js";
import type {
  ChatRunEntry,
  ChatRunRegistration,
  ChatRunState,
  SessionMessageSubscriberRegistry,
} from "../server-chat-state.js";
import type { GatewayCronServiceContract } from "../server-cron-contract.js";
import type {
  GatewayApprovalEventPublisher,
  GatewayLifecycleRuntime,
} from "../server-instance-runtime.types.js";
import type {
  GatewayModelCatalogSnapshot,
  PreparedGatewayModelCatalog,
  PreparedGatewayModelCatalogReadResult,
} from "../server-model-catalog.types.js";
import type { GatewayPluginReloadStatus } from "../server-plugin-reload-status.types.js";
import type { DedupeEntry } from "../server-shared.js";
import type { GatewayEventLoopHealth } from "../server/event-loop-health.js";
import type { ConnectionSessionRows } from "../session-ancestor-references.js";
import type { SessionMutationTarget } from "../session-mutation-authorization-error.js";
import type { SessionObserverService } from "../session-observer-contract.js";
import type { TerminalLaunchResolution } from "../terminal/launch.js";
import type { TerminalSessionManager } from "../terminal/session-manager.js";
import type {
  WorkerPlacementDiskSpaceReader,
  WorkerPlacementRunnerAvailabilityReader,
  WorkerPlacementRuntimeInstallReader,
  WorkerSessionPlacementReader,
} from "../worker-environments/placement-projector.js";
import type {
  WorkerSessionPlacementRetirementService,
  WorkerSessionPlacementStore,
} from "../worker-environments/placement-store.js";
import type {
  WorkerEnvironmentServiceContract,
  WorkerPlacementDispatchContract,
} from "../worker-environments/service-contract.js";
import type { ChatMetadataReadParams, ChatMetadataResult } from "./chat-metadata-contract.js";
import type {
  ChatStartupProjectionReadParams,
  ChatStartupProjectionResult,
} from "./chat-startup-projection-contract.js";
import type { GatewayClient } from "./client-types.js";
import type { RespondFn } from "./response-types.js";

export type {
  GatewayAgentRunTaskOwner,
  GatewayClient,
  GatewayNodeInvokeStream,
  TrustedAgentToolCaller,
} from "./client-types.js";

export type { GatewayOperatorRoleActor };

export type { RespondFn } from "./response-types.js";

export type PreparedSessionApprovalReplay = {
  replay: SessionApprovalReplay;
  isCurrent: () => boolean;
  release: () => void;
};

type SystemAgentHistoryTurn = {
  role: "user" | "assistant";
  text: string;
};

type SystemAgentReply = {
  text: string;
  action: "none" | "exit" | "open-tui" | "open-setup";
  sensitive?: boolean;
  question?: SystemAgentChatQuestion;
};

export type GatewaySystemAgentSession = {
  workerSession?: import("../../system-agent/worker-session.js").SystemAgentWorkerSession;
  engine: {
    handle: (
      message: string,
      options?: import("../../system-agent/chat-engine.js").SystemAgentChatTurnOptions,
    ) => Promise<SystemAgentReply>;
    answerWizard: (answer: WizardAnswer) => Promise<SystemAgentReply>;
    cancelWizard: (cancel: SystemAgentWizardCancel) => Promise<SystemAgentReply>;
    decorateRejoinReply: (reply: { text: string; action: "none" }) => SystemAgentReply & {
      wizardInputPending?: boolean;
      step?: import("../../wizard/session.js").WizardStep;
    };
    noteAssistantMessage: (text: string) => void;
    seedHistory: (turns: readonly SystemAgentHistoryTurn[]) => void;
    historyLength: () => number;
    historySince: (index: number) => SystemAgentHistoryTurn[];
    getPendingOperatorProposal: () => SystemAgentOperatorProposal | null;
    resolveOperatorApproval: (
      decision: "allow-once" | "allow-always" | "deny" | null,
      proposalHash: string,
      beforePersistentApply?: () => void,
      terminalStatus?: "expired" | "cancelled",
    ) => Promise<{
      text: string;
      action: "none" | "exit" | "open-tui" | "open-setup";
      applied?: boolean;
    } | null>;
    dispose: () => Promise<void>;
  };
  welcome: string;
  optionalWelcome?: boolean;
  newAgentWelcome?: string;
  welcomeQuestion?: SystemAgentChatQuestion;
  welcomeAuditSequence?: number;
  lastUsedAt: number;
  ownerKey: string;
  pendingApproval?: {
    id: string;
    proposalHash: string;
    completion: Promise<
      NonNullable<
        Awaited<ReturnType<GatewaySystemAgentSession["engine"]["resolveOperatorApproval"]>>
      >
    >;
  };
};

type GatewayKernelContext = {
  deps: CliDeps;
  dispatchHookAgentTurn?: (
    pluginId: string,
    params: Parameters<PluginRuntimeCore["hooks"]["dispatchHookAgentTurn"]>[0],
  ) => ReturnType<PluginRuntimeCore["hooks"]["dispatchHookAgentTurn"]>;
  configRevisionProjector: GatewayConfigRevisionProjector;
  cron: GatewayCronServiceContract;
  cronStorePath: string;
  getRuntimeConfig: () => OpenClawConfig;
  requestUsageBackfill?: (request: UsageCostRefreshRequest) => void;
  isSessionOrchestrator?: (agentId: string) => boolean;
  startupRequiredAgentId?: string;
  agentDatabaseStartup?: import("../../state/agent-database-preparation-context.js").AgentDatabasePreparation;
  restartResumeWindows?: import("../../infra/gateway-boot-lifecycle.js").GatewayRestartResumeWindows;
  restartLoopBreakerTripped?: boolean;
  channelAdmissionAudit?: import("../../channels/message-access/admission-evidence.js").ChannelAdmissionAudit;
  getCommittedRuntimeConfig?: () => OpenClawConfig;
  getAcceptedConfigSource?: () => OpenClawConfig;
  sessionRowProjectionOwner?: object;
  ensureSessionRowProjection?: () => Promise<void>;
  isConfigReloadSettled: () => boolean;
  gatewayTlsFingerprint?: string;
  getTlsRenewalValidFrom?: () => string | undefined;
  sessionCompanion?: import("../session-companion.js").SessionCompanionService;
  sessionObserver?: SessionObserverService;
  sessionActivitySummaries?: import("../session-activity-summaries.js").SessionActivitySummaryService;
  mentionInbox?: MentionInbox;
  resolveTerminalLaunchPolicy: (agentId?: string) => TerminalLaunchResolution;
  isTerminalEnabled: () => boolean;
  execApprovalManager?: ExecApprovalManager;
  questionManager?: QuestionManager;
  scopeUpgradeCoordinator?: ScopeUpgradeCoordinator;
  cancelRunBoundApprovals?: (target: string | AgentRunDelegatedAuthority) => Promise<number>;
  pluginApprovalManager?: ExecApprovalManager<PluginApprovalRequestPayload>;
  placementStandingGrants?: PlacementStandingGrantRuntime;
  systemAgentApprovalManager?: ExecApprovalManager<SystemAgentApprovalRequestPayload>;
  forwardPluginApprovalRequest?: (request: PluginApprovalRequest) => Promise<boolean>;
  forwardExecApprovalRequest?: (request: ExecApprovalRequest) => Promise<boolean>;
  forwardSystemAgentApprovalRequest?: (request: SystemAgentApprovalRequest) => Promise<boolean>;
  forwardSystemAgentApprovalResolved?: (resolved: SystemAgentApprovalResolved) => Promise<void>;
  execApprovalIosPushDelivery?: {
    handleRequested?: (record: ExecApprovalRecord) => Promise<boolean>;
    handleResolved?: (resolved: ExecApprovalResolved) => Promise<void>;
    handleExpired?: (request: ExecApprovalRequest) => Promise<void>;
  };
  approvalWebPushDelivery?: {
    handleRequested: <TPayload>(record: ExecApprovalRecord<TPayload>) => boolean | Promise<boolean>;
    handleResolved: (resolved: { id: string }) => Promise<void>;
    handleExpired: (request: { id: string }) => Promise<void>;
  };
  approvalChannelDelivery?: {
    handleApprovalRequested: <TPayload>(
      record: ExecApprovalRecord<TPayload>,
      kind: "exec" | "plugin",
    ) => Promise<boolean>;
  };
  pluginApprovalIosPushDelivery?: {
    handleRequested?: (
      record: ExecApprovalRecord<PluginApprovalRequestPayload>,
    ) => Promise<boolean>;
    handleExpired?: (request: PluginApprovalRequest) => Promise<void>;
  };
  listSessionPendingApprovals?: (
    sessionKey: string,
    client: GatewayClient | null,
  ) => Promise<PreparedSessionApprovalReplay>;
  loadGatewayModelCatalog: (params?: {
    agentId?: string;
    agentDir?: string;
    readOnly?: boolean;
    workspaceDir?: string;
  }) => Promise<ModelCatalogEntry[]>;
  loadGatewayModelCatalogSnapshot: (params?: {
    agentId?: string;
    agentDir?: string;
    readOnly?: boolean;
    workspaceDir?: string;
  }) => Promise<GatewayModelCatalogSnapshot>;
  readPreparedGatewayModelCatalog?: (params?: {
    agentId?: string;
    agentDir?: string;
    workspaceDir?: string;
    includeSessionRowPolicy?: boolean;
  }) => Promise<PreparedGatewayModelCatalog | undefined>;
  readPreparedGatewayModelCatalogBatch?: (
    agentIds: readonly string[],
    options?: { includeSessionRowPolicy?: boolean },
  ) => Promise<PreparedGatewayModelCatalogReadResult[]>;
  readChatMetadata: (params: ChatMetadataReadParams) => Promise<ChatMetadataResult>;
  readPreparedModelsList?: (
    params: import("./models-list-context.js").PreparedModelsListRequest,
    options?: { retainedOnly?: boolean },
  ) => Promise<
    | import("../../../packages/gateway-protocol/src/schema/model-catalog.js").ModelsListResult
    | undefined
  >;
  readChatStartupProjection?: (
    params: ChatStartupProjectionReadParams,
  ) => Promise<ChatStartupProjectionResult | undefined>;
  getHealthCache: () => HealthSummary | null;
  getReadiness?: ReadinessChecker;
  logHealth: { error: (message: string) => void };
  logGateway: SubsystemLogger;
  publishPresence: () => void;
  getPresenceSnapshot: () => import("../../../packages/gateway-protocol/src/schema/snapshot.js").PresenceEntry[];
  approvalEvents?: GatewayApprovalEventPublisher;
  lifecycleRuntime?: GatewayLifecycleRuntime;
  sharedGatewaySessionGenerationState?: import("../server-shared-auth-generation.js").SharedGatewaySessionGenerationState;
  createAgentTurnFacade?: InternalAgentTurnFacadeFactory;
  resolveSessionRequestTargets?: (request: {
    method: string;
    requestParams: unknown;
    connId?: string;
  }) => SessionMutationTarget[] | undefined;
  enforceSharedGatewayAuthGenerationForConfigWrite?: (
    nextConfig: OpenClawConfig,
    previousConfig: OpenClawConfig,
  ) => void;
  nodeRegistry: NodeRegistry;
  agentRunSeq: Map<string, number>;
  chatRunState: ChatRunState;
  addChatRun: (sessionId: string, entry: ChatRunRegistration) => void;
  removeChatRun: (
    sessionId: string,
    clientRunId: string,
    sessionKey?: string,
  ) => ChatRunEntry | undefined;
  dedupe: Map<string, DedupeEntry>;
  wizardSessions: Map<string, WizardSession>;
  systemAgentSessions: Map<string, GatewaySystemAgentSession>;
  findRunningWizard: () => string | null;
  purgeWizardSession: (id: string) => void;
  wizardRunner: import("./wizard.js").SetupWizardRunner;
  channelWizardRunner: import("./wizard.js").ChannelSetupWizardRunner;
  unavailableGatewayMethods?: ReadonlySet<string>;
};

type GatewayTransportContext = {
  portalService?: GatewayPortalService;
  getMcpAppSandboxPort?: () => number | undefined;
  ensureSandboxHostPort?: () => Promise<number>;
  broadcast: GatewayBroadcastFn;
  broadcastToConnIds: GatewayBroadcastToConnIdsFn;
  captureChatHistoryEventSeq?: (
    client: GatewayClient | null,
    group?: AbortSignal,
  ) => number | undefined;
  getClientConnIds?: (filter?: (client: GatewayClient) => boolean) => ReadonlySet<string>;
  nodeSendToSession: (
    sessionKey: string,
    event: string,
    payload: unknown,
    opts?: GatewayBroadcastOpts,
  ) => void;
  nodeSendToAllSubscribed: (event: string, payload: unknown) => void;
  nodeSubscribe: (nodeId: string, sessionKey: string, connId?: string) => boolean;
  nodeUnsubscribe: (nodeId: string, sessionKey: string, connId?: string) => void;
  nodeUnsubscribeAll: (nodeId: string) => void;
  hasConnectedTalkNode: () => Promise<boolean>;
  isConnectionActive?: (connId: string, expectedClient?: GatewayClient) => boolean;
  recordClientActivity?: (client: GatewayClient | null) => void;
  hasExecApprovalClients?: (excludeConnId?: string) => boolean;
  getApprovalClientConnIds?: <TPayload>(params?: {
    approvalKind?: "exec" | "plugin" | "system-agent";
    excludeConnId?: string;
    filter?: (client: GatewayClient, record?: ExecApprovalRecord<TPayload>) => boolean;
    record?: ExecApprovalRecord<TPayload>;
  }) => ReadonlySet<string>;
  disconnectClientsForDevice?: (deviceId: string, opts?: { role?: string }) => void;
  disconnectClientsForUserProfile?: (profileId: string, opts?: { roleOnly?: boolean }) => void;
  invalidateClientsForDevice?: (
    deviceId: string,
    opts?: { role?: string; reason?: string },
  ) => void;
  hasConnectedClientsForDevice?: (deviceId: string) => boolean;
  refreshConnectedUserProfile?: (profile?: {
    id: string;
    displayName: string | null;
    avatarRevision: string;
    hasAvatar: boolean;
    updatedAt: number;
  }) => void;
  disconnectClientsUsingSharedGatewayAuth?: () => void;
  terminalSessions?: TerminalSessionManager;
  gatewayLocalTerminalBlockReason?: string;
  subscribeSessionEvents: (connId: string) => void;
  unsubscribeSessionEvents: (connId: string) => void;
  forgetConnectionAncestors: (connId: string) => void;
  subscribeSessionMessageEvents: SessionMessageSubscriberRegistry["subscribe"];
  unsubscribeSessionMessageEvents: SessionMessageSubscriberRegistry["unsubscribe"];
  unsubscribeAllSessionEvents: (connId: string) => void;
  getSessionEventSubscriberConnIds: () => ReadonlySet<string>;
  getSessionMessageSubscriberConnIds?: (sessionKey: string) => ReadonlySet<string>;
  registerToolEventRecipient: (runId: string, connId: string) => void;
};

type GatewayResidentBridgeContext = {
  getGatewayMethodRegistry?: () => import("../methods/registry.js").GatewayMethodRegistry;
  controlUiSessionPullRequests?: ReturnType<
    typeof import("../control-ui-session-pr-subscriptions.js").createControlUiSessionPullRequestSubscriptions
  >;
  sessionViewerPresence?: ReturnType<
    typeof import("../session-viewer-presence.js").createSessionViewerPresenceDeclarations
  >;
  applyPluginLifecycleChange?: import("../../plugins/lifecycle.js").PluginLifecycleRuntimeApply;
  refreshHealthSnapshot: (opts?: {
    probe?: boolean;
    includeSensitive?: boolean;
  }) => Promise<HealthSummary>;
  workerEnvironmentService?: WorkerEnvironmentServiceContract;
  hostDesktopService?: import("../desktop/host-source.js").HostDesktopService;
  openclawIdService?: import("../openclaw-id/service.js").OpenClawIdService;
  gatewayComputerService?: import("../desktop/computer-service.js").GatewayComputerService;
  workerSessionPlacementService?: WorkerSessionPlacementReader &
    Partial<WorkerSessionPlacementRetirementService> &
    Partial<
      Pick<WorkerSessionPlacementStore, "withWorkspaceExclusion" | "withLocalWorkspaceReservation">
    >;
  workerPlacementDiskSpaceReader?: WorkerPlacementDiskSpaceReader;
  workerPlacementRunnerAvailabilityReader?: WorkerPlacementRunnerAvailabilityReader;
  workerPlacementRuntimeInstallReader?: WorkerPlacementRuntimeInstallReader;
  validateAgentRuntimeApprovalAuthority?: AgentRuntimeApprovalAuthorityValidator;
  workerPlacementDispatchService?: WorkerPlacementDispatchContract;
  workerRepositoryWorkspaceMutationService?: ReturnType<
    typeof import("../worker-environments/repository-workspace-mutation.js").createRepositoryWorkspaceMutationService
  >;
  githubPublicationService?: import("../github-publication.js").GitHubPublicationCoordinator;
  githubOAuthService?: ReturnType<
    typeof import("../github-oauth-lifecycle.js").createGitHubOAuthLifecycle
  >;
  modelAccountConnectService?: ReturnType<
    typeof import("../model-account-connect.js").createModelAccountConnectService
  >;
  getRuntimeSnapshot: (options?: ChannelRuntimeSnapshotOptions) => ChannelRuntimeSnapshot;
  getEventLoopHealth?: () => GatewayEventLoopHealth | undefined;
  getConfigReloaderHotReloadStatus?: () => GatewayHotReloadStatus | undefined;
  getPluginReloadStatus?: () => GatewayPluginReloadStatus | undefined;
  getDeferredChannelReloads?: () => readonly GatewayDeferredChannelReload[];
  startChannel: (
    channel: import("../../channels/plugins/types.public.js").ChannelId,
    accountId?: string,
    opts?: StartChannelOptions,
  ) => Promise<ReadonlyMap<string, ChannelAccountStartOutcome>>;
  stopChannel: (
    channel: import("../../channels/plugins/types.public.js").ChannelId,
    accountId?: string,
  ) => Promise<void>;
  markChannelLoggedOut: (
    channelId: import("../../channels/plugins/types.public.js").ChannelId,
    cleared: boolean,
    accountId?: string,
  ) => void;
  broadcastVoiceWakeChanged: (triggers: string[]) => void;
  broadcastVoiceWakeRoutingChanged: (
    config: import("../../infra/voicewake-routing.js").VoiceWakeRoutingConfig,
  ) => void;
};

export type GatewayContextResolver = () => GatewayRequestContext | undefined;
export type GatewayRequestContext = GatewayKernelContext &
  GatewayTransportContext &
  GatewayResidentBridgeContext & {
    trackExecution: typeof import("../../shared/async-work-scope.js").trackAsyncWork;
    localEmbedded?: true;
    oneShotCliSessionKey?: string;
    loadReplyDispatchRuntime?: (params: {
      agentId: string;
      abortSignal?: AbortSignal;
      onRuntimeLease: (
        lease: import("../../agents/prepared-model-runtime.types.js").PreparedModelRuntimeLease,
      ) => void;
    }) => Promise<
      | import("../../agents/prepared-model-runtime.types.js").PreparedReplyDispatchRuntime
      | undefined
    >;
    resolveGatewayContext?: GatewayContextResolver;
    hostLifecycle?: import("../server-public.js").GatewayHostLifecycle;
    requestEntryLifetime?: Pick<
      import("../server-request-entry.js").GatewayRequestEntryLifetime,
      "enter" | "signal" | "retainedSignal"
    >;
  };

export type GatewayRequestOptions = {
  expectedSessionMutationTarget?: import("../session-sharing-authorization.js").ExpectedSessionMutationTarget;
  acceptsSerializedJson?: boolean;
  acceptsDeflatedSegments?: boolean;
  req: RequestFrame;
  client: GatewayClient | null;
  isWebchatConnect: (params: ConnectParams | null | undefined) => boolean;
  respond: RespondFn;
  context: GatewayRequestContext;
  methodRegistry?: GatewayMethodRegistryView;
  expectedProfileBinding?: import("../expected-profile.js").ExpectedProfileBinding;
  prepareDispatchCurrent?: () => Promise<void>;
  onSessionQueueClearApplied?: () => void;
  onSessionLabelCommitted?: () => void;
  onSessionMessageSubscriptionApplied?: () => void;
  takeSessionInterventionDecision?: () => (() => void) | undefined;
  /**
   * In-process Gateway lifetime guard composed into durable session mutations.
   * @deprecated For approval persistence use api.runtime.gateway.request with host-bound authority;
   * opaque approval commit callbacks are removed after an announced ordinary stable release window.
   */
  sessionMutationCommitGuard?: () => void;
  signal?: AbortSignal;
  hasCurrentClientAuthority?: () => boolean;
};

export type SessionMutationAuthorization = {
  hasInvitedSessionWriter?: true;
  readTargetSharing?: (target: {
    sessionKey: string;
    agentId?: string;
  }) => import("../session-sharing-read.js").PreparedMutationSharing;
  participationCeiling?: import("../../agents/participation-ceiling.js").ParticipationCeiling;
  release?: () => void;
  retain?: () => () => void;
  retainForRun?: () => AdmittedRunInvocationAuthority & { release: () => void };
  takeRelease?: () => () => void;
  bindCreation?: (
    target: { sessionKey?: string; key?: string; agentId?: string },
    operation: import("../../config/sessions/session-accessor.sqlite-entry-cache.types.js").SessionEntryCreationOperation,
  ) => void;
  followRegistration?: (
    target: { sessionKey: string; agentId: string },
    change: import("../../state/openclaw-agent-db-contract.js").AgentDatabaseRegistryChange,
  ) => void;
  withCurrent?: <T>(consume: () => T) => Promise<T>;
  withPreparedCurrent?: <T>(
    facts: {
      agentId: string;
      storePath: string;
      sessionKey: string;
      entry: import("../../config/sessions/types.js").SessionEntry | undefined;
      readSource?: import("../../config/sessions/session-entry-read-source.types.js").CapturedSessionEntryReadSource;
      members: readonly import("../../config/sessions/session-membership-facts.types.js").SessionMember[];
    },
    consume: () => T,
    assertSourceCurrent: () => void,
  ) => T;
  talkSessionTarget?: import("../talk/session-target.types.js").PreparedTalkSessionTarget;
  dictationRecoveryTarget?: Readonly<{ identity: string; assertCurrent: () => void }>;
  admittedTarget?: Readonly<{ agentId: string; sessionKey: string; sessionId: string }>;
  assertCurrent: () => void;
  prepareWorkerGrant?: (
    target?: Omit<
      import("../../config/sessions/session-source-authority.js").SessionSourceTransactionGrant,
      "assertCurrent"
    >,
  ) => Promise<{
    assertCurrent: () => void;
    assertLifetimeCurrent: () => void;
    release: () => void | Promise<void>;
    transaction?: import("../../config/sessions/session-source-authority.js").SessionSourceTransactionGrant;
  }>;
  assertAdmittedInputCurrent?: () => void;
  assertAdmittedSourceCurrent?: () => void;
  admittedInputAuthority?: import("../../config/sessions/session-pending-input-authority.js").SessionPendingInputAuthority;
  recordCreatedSession?: (target: {
    entry?: import("../../config/sessions/types.js").SessionEntry;
    agentId: string;
    sessionKey: string;
    storePath: string;
    sessionId: string;
    lifecycleRevision?: string;
    readSource?: import("../../config/sessions/session-entry-read-source.types.js").CapturedSessionEntryReadSource;
  }) => void;
  assertTargetCurrent: (target: {
    sessionKey: string;
    agentId?: string;
    ensuredSessionId?: string;
  }) => void;
};

export type GatewayRequestHandlerOptions = Omit<
  GatewayRequestOptions,
  "methodRegistry" | "expectedProfileBinding" | "prepareDispatchCurrent"
> & {
  params: Record<string, unknown>;
  assertHandlerCurrent?: () => void;
  sessionMutationAuthorization?: SessionMutationAuthorization;
  copySessionCatalogToGateway?: (source: {
    provider: import("../../plugins/session-catalog.js").SessionCatalogProvider;
    request: import("../../../packages/gateway-protocol/src/index.js").SessionsCatalogContinueParams;
    assertCurrent: () => void;
    resolveOnly?: true;
  }) => Promise<void>;
  /** Commit resolved for this opening turn, never a pin loaded from an earlier attempt. */
  resolvedWorktreeBase?: string;
  sessionCreationOperation?: import("../../config/sessions/session-creation-operation.js").SessionCreationOperation;
  markSessionCreateEffects?: () => void;
  withSessionTurnAuthority?: <T>(
    target: { sessionKey: string; agentId?: string; sessionId: string },
    consume: (entry: import("../../config/sessions/types.js").InternalSessionEntry) => T,
  ) => Promise<T>;
  diffTiming?: DiffReadTiming;
  markSessionSubscribePhase?: (
    phase: import("../slow-request-diagnostics.js").SessionSubscribePhase,
  ) => void;
  sessionAccessAuthority?: import("../session-access-authority.js").GatewaySessionAccessAuthority;
};

export type GatewayRequestHandler = ((
  opts: GatewayRequestHandlerOptions,
) => Promise<void> | void) & {
  prepareRead?: import("./prepared-read.js").GatewayReadPreparation;
  onReadError?: import("./prepared-read.js").GatewayReadErrorHandler;
};

export type GatewayRequestHandlers = Record<string, GatewayRequestHandler>;

export type SessionEventProjection = (
  | { payload: unknown; serializePayload?: never }
  | { payload?: never; serializePayload: () => readonly Buffer[] }
) & {
  serializeSession?: () => Buffer;
  serializeMessage?: () => Buffer;
  delivered?: (client: GatewayClient) => void;
};

type SessionEventProjectionScope = {
  sessionKeys: readonly string[];
  agentId?: string;
  singleRecipient?: boolean;
};

type SessionEventProjectionContext = {
  isCurrentProjection: (owner: object) => boolean;
  resolveAgentScope: (
    key: string,
    agentId?: string,
  ) => readonly [string | undefined, string | undefined, string | undefined] | null;
  forgetAncestors: (key?: string) => void;
  references: (client: GatewayClient) => ConnectionSessionRows;
  createRunProjector: () => VisibleActiveSessionRunProjector;
};

export type PrepareSessionEventProjection = (
  event: string,
  payload: unknown,
  scope: SessionEventProjectionScope,
  context: SessionEventProjectionContext,
) => ((client: GatewayClient) => SessionEventProjection | undefined) | undefined;

type GatewayBroadcastStateVersion = {
  presence?: number;
  health?: number;
};

export type NotificationReplyOrigin = Readonly<{
  channel: string;
  accountId?: string;
  to?: string;
  threadId?: string;
}>;

export type NotificationRunFacts = Readonly<{
  iosCompletion?: NonNullable<
    import("../../infra/agent-run-registry.types.js").AgentRunContext["iosCompletion"]
  > & { sessionId: string; sessionKey: string; agentId?: string };
  automation: boolean;
  replied?: true;
  hiddenHelper?: boolean;
  replyOrigin?: NotificationReplyOrigin;
}>;

export type CronNotificationFacts = Readonly<{
  runNotStarted?: true;
  suppressed?: true;
  hasOutput?: true;
  jobDeleted?: true;
  effectiveAgentId?: string;
  replyOrigins?: readonly NotificationReplyOrigin[];
}>;

export type GatewayBroadcastOpts = {
  agentId?: string;
  dropIfSlow?: boolean;
  excludeClientCapability?: GatewayClientCap;
  excludeConnIds?: ReadonlySet<string>;
  sessionKeys?: readonly string[];
  sessionEventSubscriptionKeys?: readonly string[];
  prepareSessionProjection?: PrepareSessionEventProjection;
  sessionSubscriptionVerified?: boolean;
  questionRecipient?: (client: GatewayClient) => boolean;
  questionPending?: () => boolean;
  ordinaryQuestionNotice?: true;
  questionRequesterSessionKey?: (client: GatewayClient) => string | null | undefined;
  participationApprovalRecipient?: (client: GatewayClient) => boolean;
  stateVersion?: GatewayBroadcastStateVersion;
  notificationRun?: NotificationRunFacts;
  cronNotification?: CronNotificationFacts;
  liveText?: {
    group: AbortSignal;
    sourceEpoch?: object;
    settle?: true;
    isCurrent?: () => boolean;
    coalesce?: { key: string; merge: (previous: unknown, next: unknown) => unknown };
    projection?: {
      key: string;
      delta: (payload: unknown) => unknown;
      snapshotBytes?: (payload: unknown, deltaPayloadBytes: number) => number;
      version?: unknown;
      snapshot?: boolean;
      text?: LiveTextProjectionText;
    };
  };
};

export type GatewayBroadcastFn = (
  event: string,
  payload: unknown,
  opts?: GatewayBroadcastOpts,
) => void;

export type GatewayBroadcastToConnIdsFn = (
  event: string,
  payload: unknown,
  connIds: ReadonlySet<string>,
  opts?: GatewayBroadcastOpts,
) => void;

export type GatewayBufferedAmountFn = (connId: string) => number | undefined;

export type GatewayPluginEventScope = "operator.read" | "operator.write" | "operator.admin";

export type GatewayPluginEventBroadcastFn = (
  event: string,
  payload: unknown,
  scope: GatewayPluginEventScope,
) => void;

export type SessionRuntimeScope = {
  storePath: string;
  physicalPaths?: (locator: string, agentId?: string) => readonly string[];
  resolveGatewayContext?: GatewayContextResolver;
};

export type VisibleActiveSessionRunState = {
  active: boolean;
  runIds?: string[];
  status?: "queued";
};

export type VisibleActiveSessionRunSelection = Omit<SessionRuntimeScope, "storePath"> & {
  storePath?: string;
  requestedKey: string;
  canonicalKey: string;
  sessionId?: string;
  agentId?: string;
  defaultAgentId?: string;
};

export type VisibleActiveSessionRunProjector = {
  (params: Omit<VisibleActiveSessionRunSelection, "physicalPaths">): VisibleActiveSessionRunState;
  candidateSessionIdsOrKeys?: () => ReadonlySet<string>;
};
