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
  /** Project whose source the worktree came from, so the child's own children can inherit it. */
  projectId?: string;
  spawnedCwd?: string;
  sessionRoot?: string;
  worktree?: NonNullable<InternalSessionEntry["worktree"]>;
  repositoryWorkspaceId?: string;
  pendingWorktree?: InternalSessionEntry["pendingWorktree"];
  /** Reacquire source custody only around the final persistence operation. */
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
  /** Inherited or existing policy, resolved while the creation owner holds lifecycle custody. */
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
  creationOperation?: SessionCreationOperation;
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
  /** Creation-only title seed; never renames an existing session. */
  displayName?: string;
  category?: string;
  model?: string;
  agentRuntime?: string;
  personalModelSelection?: UserModelAccountSelection;
  /** Direct human authority for defaults on a genuinely new row; never sourced from provenance. */
  personalAccountDefaults?: ModelAccountConnectAction;
  contextWindow?: string;
  thinkingLevel?: string;
  cyberAccessProgram?: SessionEntry["cyberAccessProgram"] | null;
  fastMode?: FastMode;
  /** Registry identity for a new session or a successfully recovered pending worktree. */
  projectId?: string;
  pendingProjectGitUrl?: string;
  pendingWorktree?: InternalSessionEntry["pendingWorktree"];
  incognito?: boolean;
  visibility?: SessionVisibility;
  access?: SessionEntry["access"];
  /** Trusted creation default; existing keyed sessions retain their current visibility. */
  defaultVisibility?: SessionVisibility;
  /** Trusted catalog-owned model/runtime pair, persisted and locked together. */
  catalogTarget?: TrustedCatalogSessionTarget;
  parentSessionKey?: string;
  /**
   * Spawn-lineage depth declared by spawn-owned creations (visible subagent
   * sessions). Requires parentSessionKey. Omitted creations persist depth 0 so
   * operator sessions and forks stay spawn-capable roots.
   */
  spawnDepth?: number;
  /** Trusted effective policy captured by an in-process visible spawn. */
  spawnToolPolicy?: AgentRuntimeSessionSpawnContext["inheritedToolPolicy"] & {
    completionOwnerSessionKey?: string;
  };
  deviceFolder?: SessionEntry["deviceFolder"];
  spawnedCwd?: string;
  sessionRoot?: string;
  /** Canonical agent default prepared by the RPC adapter, used only without a selected root. */
  defaultSessionRoot?: string;
  permissionMode?: SessionEntry["permissionMode"];
  /** Direct profiled operator creation only; never inherited by autonomous callers. */
  applyAgentPermissionDefault?: boolean;
  /** Authenticated operator explicitly selected this requested mode; never a wire field. */
  recordFullAccessConsent?: boolean;
  /** Host-attested direct Control UI profile, never accepted from public params. */
  attendedControlUiProfile?: boolean;
  toolOverrides?: SessionToolOverrides;
  communication?: SessionEntry["communication"];
  /** Prepares session-owned resources while the target lifecycle fence is held. */
  prepareLifecycle?: PrepareGatewaySessionLifecycle;
  onLifecycleCleanupError?: (error: unknown) => void;
  /** Bind session exec to host=node with this node id; caller scope-checks. */
  execNode?: string;
  /** Working directory interpreted only by execNode. */
  execCwd?: string;
  /** Clear a prior node binding when a new Gateway-host session replaces it. */
  clearExecBinding?: boolean;
  clearSpawnedCwd?: boolean;
  /** Explicit worktree creation keeps the active-parent refusal. */
  worktree?: boolean;
  fork?: boolean;
  forkFrom?: "last-completed";
  /** Trusted requester for an agent's current-transcript fork; never a wire parameter. */
  activeParentFork?: { requesterSessionKey: string; assertCurrent?: () => void };
  /** Trusted spawn-owned selection; public model inputs remain raw. */
  preparedModelSelection?: { ref: ModelRef; assertCurrent?: () => void };
  /** Effective host-prepared spawn mode, retaining any caller assertion until commit. */
  preparedPermissionSelection?: {
    mode: NonNullable<SessionEntry["permissionMode"]>;
    assertCurrent?: () => void;
  };
  /**
   * Controls whether a distinct child terminates its parent. Omission preserves
   * the legacy rollover; callers use `false` for a parallel child.
   */
  succeedsParent?: boolean;
  emitCommandHooks?: boolean;
  resetMainWhenUnspecified?: boolean;
  commandSource: string;
  loadGatewayModelCatalogSnapshot?: () => Promise<ModelCatalogSnapshot>;
  /** Request-owned deadline and cancellation; shared discovery may outlive this wait. */
  waitForModelCatalog?: <T>(operation: () => Promise<T>) => Promise<T>;
  /** Trusted in-process initializer; never populated from public Gateway params. */
  initialEntry?: TrustedInitialSessionEntry;
  /** Host-verified catalog handoff origin for a new ordinary conversation; never a wire input. */
  initialCatalogContinuation?: { id: string; catalogId: string; hostId: string; threadId: string };
  /** Trusted prepared assistant reply committed with a new ordinary session, never a wire input. */
  initialAssistantMessage?: { message: SessionTranscriptAssistantMessage; idempotencyKey?: string };
  /** Keep a new ordinary session unusable until afterCreate succeeds, or roll it back. */
  atomicInitialization?: true;
  /** Trusted ordinary creation owner retains this pending row for later exact-incarnation completion. */
  deferInitialization?: true;
  /** Internal ordinary Template admission; never accepted from sessions.create params. */
  templateInitialization?: SessionEntry["templateInitialization"];
  /** Public callers need admin before reconfiguring an adopted keyed session. */
  allowExistingModelSelection?: boolean;
  /** Admitted operator scopes; omitted only by trusted in-process callers. */
  requestingOperatorScopes?: readonly string[];
  callerCanConsentToNativeRuntime?: boolean;
  /** Authenticated durable operator identity; absent for trusted in-process callers. */
  requestingOperatorProfileId?: string;
  /** Trusted host actor; only system-owned callers may omit operator identity. */
  operatorRoleActor?: GatewayOperatorRoleActor;
  /** Trusted in-process creation provenance; never populated from public Gateway params. */
  creation?: {
    via: SessionCreatedVia;
    surface?: SessionEntry["createdSurface"];
    createdIndependently?: true;
    actor?: SessionCreatedActor;
    /** Host-verified human requester for matching spawn-owner inheritance. */
    requesterProfileId?: string;
    /** Host-verified request credit, independent of operator role and ownership. */
    gitContributorProfileId?: string;
    /** Trusted owner status of the spawning invocation, never synthetic child launch authority. */
    requesterSenderIsOwner?: boolean;
    /** Spawn label titles the child task and is stored without the agent-wide unique claim. */
    unclaimedLabel?: true;
    sandbox?: "required";
    openclawIdPrincipal?: import("./openclaw-id/tunnel-principal.js").OpenClawIdTunnelPrincipal;
    skillLibrarySelections?: import("../../packages/gateway-protocol/src/schema/skill-library.js").SkillLibrarySelection[];
    /** Trusted config-resolved spawn model provenance for the `model` field. */
    spawnModelAutoSelection?: AgentRuntimeSpawnModelAutoSelection;
  };
  /** Creation-only publication, committed with the exact new row before its initial turn. */
  childSessionPublication?: import("../channels/message-access/child-session-publication.js").ChildSessionPublication;
  /** Exact harness namespace authorized by the scoped plugin runtime. */
  authorizedAgentHarnessId?: string;
  /** Exact plugin namespace authorized by the scoped plugin runtime. */
  authorizedPluginId?: string;
  /** Arms local checkout attribution in the authoritative create/reset commit. */
  armSessionDiffBaselineCapture?: boolean;
  beforeCreateCommit?: (
    entry: Pick<SessionEntry, "sessionId" | "lifecycleRevision">,
    isNew: boolean,
  ) => Promise<void>;
  afterCreate?: (created: CreatedGatewaySession) => Promise<void>;
  /** Non-throwing notification of the exact newly committed row, before initial-turn work. */
  onCreatedSessionCommitted?: (created: CreatedGatewaySession) => void;
  afterSessionCommitted?: SessionEntryCreateWithTranscriptOptions["afterCommitted"];
  bindSharingCreation?: SessionEntryCreateWithTranscriptOptions["bindCreation"];
  followSharingRegistration?: SessionMutationAuthorization["followRegistration"];
  readSessionSharing?: SessionMutationAuthorization["readTargetSharing"];
  getCurrentSessionAccessCap?: () => ReturnType<typeof operatorSessionCap>;
  /** Synchronous caller-authority guard checked by each durable owner boundary. */
  commitGuard?: SessionSourceAssertion;
};

export type GatewaySessionResetParams = {
  creationOperation?: SessionCreationOperation;
  key: string;
  agentId?: string;
  spawnedCwd?: string;
  sessionRoot?: string;
  permissionMode?: SessionEntry["permissionMode"];
  /** Fresh authenticated selection forwarded by creation, never inherited from the old row. */
  recordFullAccessConsent?: boolean;
  /** Existing-row changes stay admin-gated across reset preparation and commit. */
  fastModeSelection?: { value: FastMode; allowExistingChange: boolean };
  /** Prepares session-owned resources while the target lifecycle fence is held. */
  prepareLifecycle?: PrepareGatewaySessionLifecycle;
  onLifecycleCleanupError?: (error: unknown) => void;
  /** Bind session exec to host=node with this node id; caller scope-checks. */
  execNode?: string;
  /** Working directory interpreted only by execNode. */
  execCwd?: string;
  /** Clear a prior node binding when a new Gateway-host session replaces it. */
  clearExecBinding?: boolean;
  // A plain New Chat must return to the agent workspace instead of inheriting the previous
  // turn's session worktree cwd; only worktree-requested resets carry a spawnedCwd forward.
  clearSpawnedCwd?: boolean;
  reason: "new" | "reset";
  commandSource: string;
  /** Trusted provenance for a reset that materializes a previously missing row. */
  creation?: {
    via: SessionCreatedVia;
    actor?: SessionCreatedActor;
    openclawIdPrincipal?: import("./openclaw-id/tunnel-principal.js").OpenClawIdTunnelPrincipal;
  };
  /** Admitted scopes for resets that can clear an existing permission boundary. */
  requestingOperatorScopes?: readonly string[];
  /** Authenticated durable operator identity for missing-session materialization. */
  requestingOperatorProfileId?: string;
  readSessionSharing?: SessionMutationAuthorization["readTargetSharing"];
  getCurrentSessionAccessCap?: () => ReturnType<typeof operatorSessionCap>;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  /** Trusted host actor; system-owned resets must identify themselves explicitly. */
  operatorRoleActor?: GatewayOperatorRoleActor;
  /** Exact plugin namespace authorized by the scoped plugin runtime. */
  authorizedPluginId?: string;
  /** Arms local checkout attribution in the authoritative reset commit. */
  armSessionDiffBaselineCapture?: boolean;
  workerPlacementContext?: SessionWorkerPlacementContext;
  assertCurrent?: () => void;
  assertAuthorizedInstance?: () => void;
  /** Optional caller-observed session ID that must still be current at lifecycle admission. */
  expectedSessionId?: string;
  onCommitted?: (commit: { key: string; sessionId: string }) => void;
};
