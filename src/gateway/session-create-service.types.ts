import type { Result } from "@openclaw/normalization-core/result";
import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import type { ErrorShape, SessionVisibility } from "../../packages/gateway-protocol/src/index.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import type { ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import type { ModelRef } from "../agents/model-selection.js";
import type {
  InternalSessionEntry,
  SessionEntry,
  SessionToolOverrides,
} from "../config/sessions.js";
import type { SessionEntryCreateWithTranscriptOptions } from "../config/sessions/session-accessor.types.js";
import type { SessionCreationOperation } from "../config/sessions/session-creation-operation.js";
import type {
  SessionCreatedActor,
  SessionCreatedVia,
} from "../config/sessions/session-entry-provenance.js";
import type { SessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import type { SessionTranscriptAssistantMessage } from "../config/sessions/transcript.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type {
  AgentRuntimeSessionSpawnContext,
  AgentRuntimeSpawnModelAutoSelection,
} from "./agent-runtime-session-spawn-context.js";
import type {
  ModelAccountConnectAction,
  UserModelAccountSelection,
} from "./model-account-authority.js";
import type { operatorSessionCap } from "./operator-role-policy.js";
import type {
  GatewayOperatorRoleActor,
  SessionMutationAuthorization,
} from "./server-methods/shared-types.js";
import type { SessionCreatePhase } from "./session-create-diagnostics.js";
import type { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";
import type { SessionWorkerPlacementContext } from "./session-worker-placement-context.js";

type TrustedCatalogSessionTarget = {
  model: string;
  agentRuntime: string;
  pluginOwnerId: string;
};

export type GatewaySessionTitleModelSelection = Pick<
  InternalSessionEntry,
  | "agentRuntimeOverride"
  | "agentRuntimeOverrideSource"
  | "authProfileOverride"
  | "modelOverride"
  | "providerOverride"
>;

export type PreparedGatewaySessionLifecycle = {
  projectId?: string;
  spawnedCwd?: string;
  sessionRoot?: string;
  worktree?: NonNullable<InternalSessionEntry["worktree"]>;
  repositoryWorkspaceId?: string;
  pendingWorktree?: InternalSessionEntry["pendingWorktree"];
  worktreeSetupSource?: string;
  withCommit?: <T>(
    run: (assertSourceCurrent: SessionSourceAssertion, signal?: AbortSignal) => Promise<T>,
  ) => Promise<T>;
  rollback?: () => Promise<void>;
};

export type PrepareGatewaySessionLifecycle = (target: {
  agentId: string;
  entry?: InternalSessionEntry;
  key: string;
  storePath: string;
  titleModelSelection?: GatewaySessionTitleModelSelection | null;
  projectId?: string;
  sandboxRequired?: boolean;
}) => Promise<Result<PreparedGatewaySessionLifecycle, ErrorShape>>;

export type CreatedGatewaySession = {
  key: string;
  agentId: string;
  entry: SessionEntry;
  storePath: string;
  isNew: boolean;
};

type TrustedInitialSessionEntry = {
  agentHarnessId?: NonNullable<SessionEntry["agentHarnessId"]>;
  color?: string;
  pluginOwnerId?: string;
  providerOverride?: string;
  modelOverride?: string;
  modelOverrideRouteResolution?: "resolved";
  cliSessionBindings?: SessionEntry["cliSessionBindings"];
  initializationPending?: true;
  modelSelectionLocked?: true;
  pluginExtensions?: SessionEntry["pluginExtensions"];
};

export type GatewaySessionCommitResult =
  | {
      ok: true;
      key: string;
      agentId: string;
      entry: SessionEntry;
      resolved: { modelProvider?: string; model?: string };
      resetExisting: boolean;
    }
  | { ok: false; error: ErrorShape; initializationNotCommitted?: true };

export type CreateGatewaySessionResult =
  | (Extract<GatewaySessionCommitResult, { ok: true }> & {
      postCommit: { status: "completed" } | { status: "failed"; error: unknown };
    })
  | (Extract<GatewaySessionCommitResult, { ok: false }> & {
      initializationRolledBack?: true;
    });

export type CreateGatewaySessionParams = {
  requestedTarget?: Awaited<ReturnType<typeof loadGatewaySessionEntryReadOnlyInWorker>>;
  creationOperation?: SessionCreationOperation;
  interruptSignal?: AbortSignal;
  onPhase?: (phase: SessionCreatePhase) => void;
  cfg: OpenClawConfig;
  operatorAuthority?: Promise<
    | {
        authority: import("../agents/admitted-run-context.js").AdmittedRunOperatorAuthority;
      }
    | undefined
  >;
  getCurrentConfig?: () => OpenClawConfig;
  key?: string;
  agentId?: string;
  label?: string;
  displayName?: string;
  firstRunWelcome?: NonNullable<InternalSessionEntry["pendingFirstRunWelcome"]>;
  category?: string;
  model?: string;
  agentRuntime?: string;
  personalModelSelection?: UserModelAccountSelection;
  personalAccountDefaults?: ModelAccountConnectAction;
  contextWindow?: string;
  thinkingLevel?: string;
  cyberAccessProgram?: SessionEntry["cyberAccessProgram"] | null;
  fastMode?: FastMode;
  projectId?: string;
  pendingProjectGitUrl?: string;
  pendingWorktree?: InternalSessionEntry["pendingWorktree"];
  incognito?: boolean;
  visibility?: SessionVisibility;
  defaultVisibility?: SessionVisibility;
  catalogTarget?: TrustedCatalogSessionTarget;
  parentSessionKey?: string;
  spawnDepth?: number;
  spawnToolPolicy?: AgentRuntimeSessionSpawnContext["inheritedToolPolicy"] & {
    completionOwnerSessionKey?: string;
  };
  deviceFolder?: SessionEntry["deviceFolder"];
  spawnedCwd?: string;
  sessionRoot?: string;
  defaultSessionRoot?: string;
  permissionMode?: SessionEntry["permissionMode"];
  applyAgentPermissionDefault?: boolean;
  recordFullAccessConsent?: boolean;
  toolOverrides?: SessionToolOverrides;
  communication?: SessionEntry["communication"];
  prepareLifecycle?: PrepareGatewaySessionLifecycle;
  markEffects?: () => void;
  onLifecycleCleanupError?: (error: unknown) => void;
  execNode?: string;
  execCwd?: string;
  clearExecBinding?: boolean;
  clearSpawnedCwd?: boolean;
  worktree?: boolean;
  fork?: boolean;
  forkFrom?: "last-completed";
  activeParentFork?: { requesterSessionKey: string; assertCurrent?: () => void };
  preparedModelSelection?: { ref: ModelRef; assertCurrent?: () => void };
  preparedPermissionSelection?: {
    mode: NonNullable<SessionEntry["permissionMode"]>;
    assertCurrent?: () => void;
  };
  succeedsParent?: boolean;
  sidebarRoot?: boolean;
  nestUnderParent?: true;
  emitCommandHooks?: boolean;
  resetMainWhenUnspecified?: boolean;
  commandSource: string;
  loadGatewayModelCatalogSnapshot?: () => Promise<ModelCatalogSnapshot>;
  waitForModelCatalog?: <T>(operation: () => Promise<T>) => Promise<T>;
  initialEntry?: TrustedInitialSessionEntry;
  initialCatalogContinuation?: { id: string; catalogId: string; hostId: string; threadId: string };
  initialAssistantMessage?: { message: SessionTranscriptAssistantMessage; idempotencyKey?: string };
  atomicInitialization?: true;
  deferInitialization?: true;
  templateInitialization?: SessionEntry["templateInitialization"];
  allowExistingModelSelection?: boolean;
  requestingOperatorScopes?: readonly string[];
  callerCanConsentToNativeRuntime?: boolean;
  requestingOperatorProfileId?: string;
  operatorRoleActor?: GatewayOperatorRoleActor;
  creation?: {
    via: SessionCreatedVia;
    surface?: SessionEntry["createdSurface"];
    createdIndependently?: true;
    actor?: SessionCreatedActor;
    requesterSessionKey?: string;
    requesterProfileId?: string;
    gitContributorProfileId?: string;
    requesterSenderIsOwner?: boolean;
    startedByAutomation?: true;
    scopeLimit?: readonly string[];
    unclaimedLabel?: true;
    sandbox?: "required";
    openclawIdPrincipal?: import("./openclaw-id/tunnel-principal.js").OpenClawIdTunnelPrincipal;
    skillLibrarySelections?: import("../../packages/gateway-protocol/src/schema/skill-library.js").SkillLibrarySelection[];
    spawnModelAutoSelection?: AgentRuntimeSpawnModelAutoSelection;
  };
  childSessionPublication?: import("../channels/message-access/child-session-publication.js").ChildSessionPublication;
  authorizedAgentHarnessId?: string;
  authorizedPluginId?: string;
  armSessionDiffBaselineCapture?: boolean;
  beforeCreateCommit?: (
    entry: Pick<SessionEntry, "sessionId" | "lifecycleRevision">,
    isNew: boolean,
  ) => Promise<void>;
  afterCreate?: (created: CreatedGatewaySession) => Promise<void>;
  onCreatedSessionCommitted?: (created: CreatedGatewaySession) => void;
  afterSessionCommitted?: SessionEntryCreateWithTranscriptOptions["afterCommitted"];
  bindSharingCreation?: SessionEntryCreateWithTranscriptOptions["bindCreation"];
  followSharingRegistration?: SessionMutationAuthorization["followRegistration"];
  readSessionSharing?: SessionMutationAuthorization["readTargetSharing"];
  getCurrentSessionAccessCap?: () => ReturnType<typeof operatorSessionCap>;
  commitGuard?: SessionSourceAssertion;
};

export type GatewaySessionResetParams = {
  creationOperation?: SessionCreationOperation;
  key: string;
  requestId?: string;
  agentId?: string;
  spawnedCwd?: string;
  sessionRoot?: string;
  permissionMode?: SessionEntry["permissionMode"];
  recordFullAccessConsent?: boolean;
  fastModeSelection?: { value: FastMode; allowExistingChange: boolean };
  prepareLifecycle?: PrepareGatewaySessionLifecycle;
  onLifecycleCleanupError?: (error: unknown) => void;
  execNode?: string;
  execCwd?: string;
  clearExecBinding?: boolean;
  clearSpawnedCwd?: boolean;
  reason: "new" | "reset";
  commandSource: string;
  creation?: {
    via: SessionCreatedVia;
    actor?: SessionCreatedActor;
    openclawIdPrincipal?: import("./openclaw-id/tunnel-principal.js").OpenClawIdTunnelPrincipal;
  };
  requestingOperatorScopes?: readonly string[];
  requestingOperatorProfileId?: string;
  readSessionSharing?: SessionMutationAuthorization["readTargetSharing"];
  getCurrentSessionAccessCap?: () => ReturnType<typeof operatorSessionCap>;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  operatorRoleActor?: GatewayOperatorRoleActor;
  authorizedPluginId?: string;
  armSessionDiffBaselineCapture?: boolean;
  workerPlacementContext?: SessionWorkerPlacementContext;
  assertCurrent?: () => void;
  assertAuthorizedInstance?: () => void;
  expectedSessionId?: string;
  onCommitted?: (commit: { key: string; sessionId: string }) => void;
};
