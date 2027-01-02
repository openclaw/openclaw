import crypto from "node:crypto";
import type {
  AcpSessionRuntimeOptions,
  SessionAcpIdentity,
  SessionAcpMeta,
} from "@openclaw/acp-core/types";
import { asNonNegativeFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString, type FastMode } from "@openclaw/normalization-core/string-coerce";
import type {
  SessionEntryArchiveReason,
  SessionRow,
  SessionRunStatus,
} from "../../../packages/gateway-protocol/src/index.js";
import type { QueueMode } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { SessionGoal as PublicSessionGoal } from "../../../packages/gateway-protocol/src/schema/sessions-goal.js";
import type { SessionObserverDigest } from "../../../packages/gateway-protocol/src/schema/sessions.js";
import type { SessionAgentStatus } from "../../../packages/gateway-protocol/src/session-agent-status.js";
import type { SessionCommunicationPolicy } from "../../../packages/gateway-protocol/src/session-communication.js";
import type { PreemptiveCompactionRoute as SessionContextBudgetStatusRoute } from "../../agents/embedded-agent-runner/run/preemptive-compaction.types.js";
import type { ChatType } from "../../channels/chat-type.js";
import type { TelegramPostingRestriction } from "../../channels/telegram-posting-restrictions.types.js";
import type {
  CronScheduledToolCallerOrigin,
  CronScheduledToolPolicy,
  CronToolsAllowExecTarget,
  CronToolsAllowExecTargetRequirement,
} from "../../cron/scheduled-tool-policy.js";
import type { QueuedOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.codec.js";
import type { ChannelRouteRef } from "../../plugin-sdk/channel-route.js";
import type { PluginJsonValue as SessionPluginJsonValue } from "../../plugins/host-hook-json.js";
import type { SessionBoardFace } from "../../shared/session-types.js";
import type { SavedSkillPresentation } from "../../skills/library/authoring-presentation.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import type { TtsAutoMode } from "../types.tts.js";
import type { CliSessionBinding } from "./cli-session-binding.types.js";
import type {
  PendingDeliveryNoticeState,
  PendingFinalDeliveryState,
} from "./pending-final-delivery-types.js";
import type {
  SessionCreatedActor,
  SessionCreatorSource,
  SessionActor,
  SessionCreatedVia,
  SessionEntryProvenance,
  SessionOwnerAssignment,
  SessionParticipant,
} from "./session-entry-provenance.js";
import type { AgentPatchedSessionModelFallback } from "./session-model-fallback.js";
import type { SessionSkillSnapshot } from "./session-prompt-types.js";
import type { SessionSystemPromptReport } from "./session-system-prompt-report.js";
import type { SessionToolOverrides } from "./session-tool-overrides.js";
import type { PendingSessionWorktree } from "./session-worktree-intent.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";

export type { CliSessionBinding, CliSessionReseedReceipt } from "./cli-session-binding.types.js";
export type { SessionToolOverrides } from "./session-tool-overrides.js";
export type { SessionSystemPromptReport } from "./session-system-prompt-report.js";

export type { SessionScope } from "../types.base.js";
export type SessionChatType = ChatType;
export type PersistedSessionRunStatus = Exclude<SessionRunStatus, "running" | "queued">;
export const SESSION_TOTAL_TOKENS_VERSION = 2 as const;

type SessionGitHubPullRequestSource = {
  repository: string;
  repositoryId: number;
  branch: string;
  commit: string;
};

export type SessionGitHubPullRequestBinding = {
  url: string;
  host: string;
  number: number;
  base: SessionGitHubPullRequestSource;
  head: SessionGitHubPullRequestSource;
  origin?: "session-publication" | "external-pr";
  preparedHeadCommit?: string;
};

export type SessionOrigin = {
  label?: string;
  provider?: string;
  surface?: string;
  chatType?: SessionChatType;
  from?: string;
  to?: string;
  nativeChannelId?: string;
  nativeDirectUserId?: string;
  avatar?: string;
  accountId?: string;
  threadId?: string | number;
  threadParentId?: string;
  policyChannel?: string;
};

export type SessionDeliveryState =
  | { kind: "none" }
  | { kind: "internal" }
  | {
      kind: "external";
      route: ChannelRouteRef;
      context: DeliveryContext;
      origin: SessionOrigin;
    };

export type PendingTranscriptRepairState = {
  id: string;
  text: string;
  provider?: string;
  model?: string;
  createdAt: number;
};

type FallbackNoticeState = {
  kind: "active";
  selectedModel: string;
  activeModel: string;
  reason?: string;
};

type MemoryFlushState =
  | { kind: "succeeded"; compactionCount: number }
  | {
      kind: "failed";
      compactionCount?: number;
      failureCount: number;
    };

export type { AcpSessionRuntimeOptions, SessionAcpIdentity, SessionAcpMeta };

export type SessionDiffBaseline = {
  version: 1;
  sessionId: string;
  root: string;
  files: Array<{ path: string; fingerprint: string }>;
  truncated?: true;
};

type AcpSessionBinding = {
  acpBackendId: string;
  acpAgentId: string;
  agentSessionId: string;
};

/** A compaction checkpoint of the transcript up to `source`, generated but not yet committed. */
export type SessionIdleSummary = {
  /** The reply the summary was made after; any later reply makes it stale. */
  source: TranscriptEntryAnchor;
  route: { provider: string; model: string; authProfileId?: string };
  /** When the prompt cache it was made on expires; a return before then keeps the full history. */
  expiresAt: number;
  endedAt: number;
  /** Whether its memory notes are still due. Absent on rows from releases that stored it first. */
  notesOwed?: boolean;
  /** The transcript holds this summary; it stays here until its notes are saved. */
  applied?: true;
  result: { summary: string; firstKeptEntryId: string; tokensBefore: number; details?: unknown };
};

export type SessionContextBudgetStatus = {
  schemaVersion: 1;
  source: "pre-prompt-estimate";
  updatedAt: number;
  provider: string;
  model: string;
  route: SessionContextBudgetStatusRoute;
  shouldCompact: boolean;
  estimatedPromptTokens: number;
  contextTokenBudget: number;
  promptBudgetBeforeReserve: number;
  reserveTokens: number;
  effectiveReserveTokens: number;
  remainingPromptBudgetTokens: number;
  overflowTokens: number;
  toolResultReducibleChars: number;
  messageCount: number;
  unwindowedMessageCount: number;
  sessionId?: string;
};

export type AmbientTranscriptWatermark = {
  sessionId: string;
  messageId: string;
  timestampMs?: number;
  updatedAt: number;
};

type SessionPluginDebugEntry = {
  pluginId: string;
  lines: string[];
};

export type { SessionPluginJsonValue };

type SessionPluginNextTurnInjection = {
  id: string;
  pluginId: string;
  pluginName?: string;
  text: string;
  idempotencyKey?: string;
  placement: "prepend_context" | "append_context";
  ttlMs?: number;
  createdAt: number;
  metadata?: SessionPluginJsonValue;
};

type LaneExecutionState =
  | "active"
  | "draining"
  | "suspended"
  | "resuming"
  | "circuit_open"
  | "failed_handoff";

export interface QuotaSuspension {
  schemaVersion: 1;
  suspendedAt: number;
  reason: "quota_exhausted" | "manual" | "circuit_open";
  failedProvider: string;
  failedModel: string;
  summary?: string;
  snapshotRef?: string;
  /**
   * @deprecated Lane suspension was removed; nothing writes this anymore. Kept only to
   * hold the shipped SDK surface stable; drop at the next surface window.
   */
  laneId?: string;
  expectedResumeBy?: number;
  state: LaneExecutionState;
}

export type { SessionGoalStatus } from "../../../packages/gateway-protocol/src/schema/sessions-goal.js";
export type SessionGoal = PublicSessionGoal & { budgetWindow?: number };

type SessionEntryCore = SessionEntryProvenance &
  Pick<SessionRow, "permissionMode" | "sandboxMode" | "nativeRuntimeConsent" | "sessionRoot"> & {
    fullAccessConsentSessionId?: string;
    visibility?: NonNullable<SessionRow["visibility"]>;
    lastHeartbeatText?: string;
    lastHeartbeatSentAt?: number;
    heartbeatIsolatedBaseSessionKey?: string;
    heartbeatTaskState?: Record<string, number>;
    pluginExtensions?: Record<string, Record<string, SessionPluginJsonValue>>;
    initializationPending?: true;
    templateInitialization?: {
      source: { packageName: string; version?: string };
      deviceTimeZone?: string;
      agentConfig: import("../types.agents.js").AgentEntryConfig;
      workspaceIdentity: string;
      preparing?: {
        agentConfig: import("../types.agents.js").AgentEntryConfig;
        planDigest: string;
        sourceIntegrity: string;
        workspaceAdditions: Record<string, string | null>;
      };
      configured?: { planDigest: string; sourceIntegrity: string };
    };
    templateSetup?: import("../../templates/conversation.js").TemplateSetupOpening & {
      source: { packageName: string; version?: string };
      requiredAutomationIds?: string[];
      openingComplete?: true;
    };
    pluginExtensionSlotKeys?: Record<string, Record<string, string>>;
    pluginNextTurnInjections?: Record<string, SessionPluginNextTurnInjection[]>;
    sessionId: string;
    clientCapabilities?: string[];
    updatedAt: number;
    incognito?: true;
    lifecycleRevision?: string;
    providerReview?: import("./provider-review.types.js").SessionProviderReview;
    archivedAt?: number;
    archivedBy?: SessionActor;
    archiveReason?: SessionEntryArchiveReason;
    $archivedWithParentAt?: number;
    pinnedAt?: number;
    sidebarRoot?: boolean;
    $sidebarParentKey?: string;
    $reportsToParent?: string;
    snoozedUntil?: number;
    snoozedAt?: number;
    lastReadAt?: number;
    agentStatus?: SessionAgentStatus;
    observerDigest?: SessionObserverDigest;
    activitySummary?: import("./activity-summary.js").SessionActivitySummary;
    markedUnreadAt?: number;
    lastActivityAt?: number;
    spawnedBy?: string;
    spawnedBySenderIsOwner?: boolean;
    spawnedBySessionId?: string;
    completionOwnerSessionKey?: string;
    spawnedWorkspaceDir?: string;
    spawnedCwd?: string;
    sessionDiffBaseline?: SessionDiffBaseline;
    deviceFolder?: { deviceId: string; path: string };
    worktree?: {
      id: string;
      branch: string;
      repoRoot: string;
      canonicalWorkspaceDir?: string;
      githubPullRequest?: SessionGitHubPullRequestBinding;
    };
    projectId?: string;
    repositoryWorkspaceId?: string;
    parentSessionKey?: string;
    parentSessionId?: string;
    parentSessionLifecycleRevision?: string;
    createdVia?: SessionCreatedVia;
    createdIndependently?: true;
    readonly $creatorSession?: Readonly<SessionCreatorSource>;
    createdSurface?: SessionRow["createdSurface"];
    createdActor?: SessionCreatedActor;
    sandbox?: "required";
    owner?: SessionOwnerAssignment;
    participants?: SessionParticipant[];
    participantCount?: number;
    createdAt?: number;
    forkSource?: { sessionKey: string; sessionId: string; entryId?: string };
    previousSessionId?: string;
    forkedFromParent?: boolean;
    spawnDepth?: number;
    subagentRole?: "orchestrator" | "leaf";
    subagentControlScope?: "children" | "none";
    blindPrompt?: true;
    inheritedToolPolicyVersion?: 1;
    inheritedToolPolicySource?: "sender";
    inheritedToolPolicyScope?: "conversation" | "restricted-conversation";
    delegatedOperatorSource?: QueuedOperatorRecoverySource;
    inheritedToolDeny?: string[];
    inheritedTelegramPostingRestrictions?: readonly TelegramPostingRestriction[];
    inheritedToolAllow?: string[];
    delegatedToolPolicy?: {
      requesterSessionKey: string;
      targetAgentId: string;
      allow?: string[][];
      requesterAllow?: string[];
      deny: string[];
      requesterDeny: string[];
    };
    systemSent?: boolean;
    abortedLastRun?: boolean;
    quotaSuspension?: QuotaSuspension;
    goal?: SessionGoal;
    sessionStartedAt?: number;
    usageFamilyKey?: string;
    usageFamilySessionIds?: string[];
    lastInteractionAt?: number;
    startedAt?: number;
    endedAt?: number;
    runtimeMs?: number;
    status?: PersistedSessionRunStatus;
    lastRunError?: string;
    suppressErrorNotice?: boolean;
    abortCutoffMessageSid?: string;
    abortCutoffTimestamp?: number;
    queuePausedAt?: number;
    queuePausedFor?: Record<string, number>;
    queueOrder?: string[];
    chatType?: SessionChatType;
    contextWindow?: string;
    thinkingLevel?: string;
    cronRunContinuation?: {
      lifecycleRevision: string;
      phase: "running" | "ready" | "continuing";
      basePersisted?: boolean;
      ownerRunId?: string;
      ownerLifecycleGeneration?: string;
      cliExecutionProvider?: string;
      toolsAllow?: string[];
      toolsAllowIsDefault?: boolean;
      scheduledToolPolicy?: CronScheduledToolPolicy;
      toolsAllowExecTarget?: CronToolsAllowExecTarget;
      toolsAllowExecTargetRequirement?: CronToolsAllowExecTargetRequirement;
      scheduledToolCallerOrigin?: CronScheduledToolCallerOrigin;
      cliSessionBindingFacts?: {
        extraSystemPromptStatic?: string;
        sourceReplyDeliveryMode?: "automatic" | "message_tool_only";
        requireExplicitMessageTarget?: boolean;
      };
    };
    cyberAccessProgram?: SessionRow["cyberAccessProgram"];
    fastMode?: FastMode;
    toolOverrides?: SessionToolOverrides;
    swarmGroupId?: string;
    swarmCollector?: boolean;
    swarmOutputSchema?: Record<string, unknown>;
    verboseLevel?: string;
    traceLevel?: string;
    reasoningLevel?: string;
    elevatedLevel?: string;
    ttsAuto?: TtsAutoMode;
    lastTtsReadLatestHash?: string;
    lastTtsReadLatestAt?: number;
    execHost?: string;
    execNode?: string;
    execCwd?: string;
    responseUsage?: "on" | "off" | "tokens" | "full";
    providerOverride?: string;
    modelOverride?: string;
    lastSubmittedModel?: { provider: string; model: string };
    agentRuntimeOverride?: string;
    agentRuntimeOverrideSource?: "user";
    modelOverrideSource?: "auto" | "user" | "default";
    modelOverrideRouteResolution?: "resolved";
    modelOverrideFallbackOriginProvider?: string;
    modelOverrideFallbackOriginModel?: string;
    modelFallback?: AgentPatchedSessionModelFallback;
    authProfileOverride?: string;
    authProfileOverrideSource?: "auto" | "user" | "user-link";
    authProfileOverrideCompactionCount?: number;
    liveModelSwitchPending?: boolean;
    groupActivation?: "mention" | "always";
    groupActivationNeedsSystemIntro?: boolean;
    sendPolicy?: "allow" | "deny";
    communication?: SessionCommunicationPolicy;
    queueMode?: QueueMode;
    queueDebounceMs?: number;
    queueCap?: number;
    queueDrop?: "old" | "new" | "summarize";
    inputTokens?: number;
    outputTokens?: number;
    usageReport?: { state: "available" | "unavailable" };
    totalTokens?: number;
    pendingFinalDelivery?: PendingFinalDeliveryState;
    /** @deprecated No longer written or read; dropped on the next write of the row. */
    pendingDeliveryNotice?: PendingDeliveryNoticeState;
    pendingTranscriptRepair?: PendingTranscriptRepairState[];
    totalTokensFresh?: boolean;
    totalTokensVersion?: 1 | typeof SESSION_TOTAL_TOKENS_VERSION;
    estimatedCostUsd?: number;
    cacheRead?: number;
    cacheWrite?: number;
    /** Input and cache writes from calls without a cache read measurement. */
    cacheUnmeasuredInput?: number;
    modelProvider?: string;
    model?: string;
    modelSelectionLocked?: boolean;
    agentHarnessId?: string;
    fallbackNotice?: FallbackNoticeState;
    ultrafastFallbackNotice?: { model: string; speed: "fast" | "standard" };
    contextTokens?: number;
    contextTokensSource?: "runtime" | "runtime-configured" | "resolved" | "resolved-v1";
    contextBudgetStatus?: SessionContextBudgetStatus;
    compactionCount?: number;
    compactionQualityDegraded?: true;
    memoryFlush?: MemoryFlushState;
    promptCacheKeepWarm?: {
      anchorEntryId: string;
      provider: string;
      model: string;
      lastPingAt: number;
      pings: number;
    };
    promptCacheExpiresAt?: number;
    /**
     * The idle summary keep-warm made while the prompt cache was warm, kept until the session's
     * next request applies or discards it, so a Gateway restart does not lose it.
     */
    idleSummary?: SessionIdleSummary;
    cliSessionIds?: Record<string, string>;
    cliSessionBindings?: Record<string, CliSessionBinding>;
    acpSessionBinding?: AcpSessionBinding;
    claudeCliSessionId?: string;
    label?: string;
    autoLabel?: string;
    icon?: string;
    color?: string;
    category?: string;
    boardFace?: SessionBoardFace;
    boardPresentation?: NonNullable<SessionRow["boardPresentation"]>;
    displayName?: string;
    delivery?: SessionDeliveryState;
    groupId?: string;
    subject?: string;
    topicName?: string;
    groupChannel?: string;
    space?: string;
    ambientTranscriptWatermarks?: Record<string, AmbientTranscriptWatermark>;
    skillsSnapshot?: SessionSkillSnapshot;
    toolUsageRankingSeed?: import("../../agents/tool-usage-ranking.js").ToolUsageRankingSnapshot;
    skillLibrarySelections?: import("../../../packages/gateway-protocol/src/schema/skill-library.js").SkillLibrarySelection[];
    systemPromptReport?: SessionSystemPromptReport;
    pluginDebugEntries?: SessionPluginDebugEntry[];
    acp?: SessionAcpMeta;
  };

export interface SessionEntry extends SessionEntryCore {}

export type SessionProfileInvolvement = {
  hidden: boolean;
  updatedAt: number;
  lastMention?: { generation: string; sequence: number; timestamp: number };
};

/** Room identity only: never resolved permissions or a sender. */
export type SessionConversationScope = {
  channel: string;
  kind: "group" | "channel";
  id: string;
};

export type SessionScheduledMemoryParent = {
  sessionKey: string;
  sessionId: string;
  lifecycleRevision?: string;
  senderIsOwner: boolean;
};

export type SessionParticipantToolGrant = {
  profileId: string;
  tool: string;
  grantedBy: string;
  grantedAt: number;
};

export type SessionParticipantToolGrants = {
  sessionId: string;
  grants: SessionParticipantToolGrant[];
};

/** Fork lineage as stored. Public entries carry only the SessionEntry fields. */
export type InternalSessionForkSource = NonNullable<SessionEntryCore["forkSource"]> & {
  /**
   * Room a Gateway fork belongs to, recorded once when the fork is created. Scheduled runs it
   * owns apply that room's tool policy, as they do in the room's own session.
   */
  conversationScope?: SessionConversationScope;
};

export type InternalSessionEntryCore = Omit<SessionEntryCore, "forkSource"> & {
  forkSource?: InternalSessionForkSource;
  pendingFirstRunWelcome?: {
    locale: import("../../shared/control-ui-locale.js").Locale;
    agentName: string;
    cards: import("../../shared/clawhub-recommendations.js").ClawHubRecommendation[];
  };
  titleFallbackReady?: true;
  skillLibraryAuthoringPresentation?: SavedSkillPresentation;
  scheduledMemoryParent?: SessionScheduledMemoryParent;
  localWorkspaceHandoff?: {
    worktreeId: string;
    fromSessionId: string;
    toSessionId: string;
    lifecycleRevision: string | null;
    projectionRevision: number;
  };
  priorWorkspace?: {
    worktreeId: string;
    sessionId: string;
    workspaceDir: string;
    fileRoot: string;
    through: { generation: string | null; maxSeq: number | null };
  };
  /**
   * Workspaces this conversation switched out of, oldest first. An entry without a worktree is
   * the workspace it first moved from.
   */
  pastCheckouts?: {
    worktreeId?: string;
    projectId?: string;
    sessionId: string;
    through: { generation: string | null; maxSeq: number | null };
    githubPullRequest?: NonNullable<SessionEntryCore["worktree"]>["githubPullRequest"];
  }[];
  profileInvolvement?: { key: string; profiles: Record<string, SessionProfileInvolvement> };
  cliHistoryBoundary?: import("./cli-history-boundary.js").CliHistoryBoundary;
  publicShare?: { id: string; sessionId: string; createdAt: number };
  participantToolGrants?: SessionParticipantToolGrants;
  lifecycleRunId?: string;
  lifecycleRestartScope?: string;
  lastRunId?: string;
  activeWriterRunId?: string;
  pendingShellCalls?: import("./session-restart-resume-scope.js").PendingSessionShellCalls;
  pendingProjectGitUrl?: string;
  pendingWorktree?: PendingSessionWorktree;
  transcriptByteCompactionLatch?: {
    activeBytes: number;
    sessionId: string;
    maxBytes: number;
  };
  sessionDiffBaselineCapture?: import("./session-diff-baseline-capture.js").SessionDiffBaselineCapture;
  resumeAfterRestart?: {
    sourceRunId?: string;
    traceparent?: string;
    directChat?: true;
    admittedSource?: QueuedOperatorRecoverySource;
    memoryImport?: {
      kind: "memory";
      sources: (import("../../agents/knowledge-scribe-scope.js").MemoryScribeSource | "dreams")[];
    };
    operatorSource?: QueuedOperatorRecoverySource;
    sourcePolicy?: unknown;
    route?: DeliveryContext & { replyToId?: string };
    scope?: string;
  };
  operatorSources?: Record<
    string,
    import("../../gateway/operator-run-recovery-source.codec.js").OperatorRunRecoverySnapshot
  >;
  mainRestartRecovery?: { cycleId: string };
};

export interface InternalSessionEntry extends InternalSessionEntryCore {}

export function isTerminalSessionStatus(status: unknown): status is PersistedSessionRunStatus {
  return (
    status === "done" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "killed" ||
    status === "timeout"
  );
}

function isSessionPluginTraceLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("🔎 ") || /(?:^|\s)(?:Debug|Trace):/.test(trimmed);
}

function resolveSessionPluginLines(
  entry: Pick<SessionEntry, "pluginDebugEntries"> | undefined,
  includeLine: (line: string) => boolean,
): string[] {
  return Array.isArray(entry?.pluginDebugEntries)
    ? entry.pluginDebugEntries.flatMap((pluginEntry) =>
        Array.isArray(pluginEntry?.lines)
          ? pluginEntry.lines.filter(
              (line): line is string =>
                typeof line === "string" && line.trim().length > 0 && includeLine(line),
            )
          : [],
      )
    : [];
}

export function resolveSessionPluginStatusLines(
  entry: Pick<SessionEntry, "pluginDebugEntries"> | undefined,
): string[] {
  return resolveSessionPluginLines(entry, (line) => !isSessionPluginTraceLine(line));
}

export function resolveSessionPluginTraceLines(
  entry: Pick<SessionEntry, "pluginDebugEntries"> | undefined,
): string[] {
  return resolveSessionPluginLines(entry, isSessionPluginTraceLine);
}

export function normalizeSessionRuntimeModelFields(entry: SessionEntry): SessionEntry {
  const normalizedModel = normalizeOptionalString(entry.model);
  const normalizedProvider = normalizeOptionalString(entry.modelProvider);
  const modelProvider = normalizedModel ? normalizedProvider : undefined;
  if (entry.model === normalizedModel && entry.modelProvider === modelProvider) {
    return entry;
  }
  const next = { ...entry };
  if (normalizedModel) {
    next.model = normalizedModel;
  } else {
    delete next.model;
  }
  if (modelProvider) {
    next.modelProvider = modelProvider;
  } else if (!normalizedModel || entry.modelProvider !== undefined) {
    delete next.modelProvider;
  }
  return next;
}

export function setSessionRuntimeModel(
  entry: SessionEntry,
  runtime: { provider: string; model: string },
): boolean {
  const provider = runtime.provider.trim();
  const model = runtime.model.trim();
  if (!provider || !model) {
    return false;
  }
  entry.modelProvider = provider;
  entry.model = model;
  return true;
}

function resolveMergedUpdatedAt(
  existing: SessionEntry | undefined,
  patch: Partial<SessionEntry>,
  preserveActivity: boolean,
): number {
  const now = Date.now();
  const existingUpdatedAt = normalizeMergedUpdatedAt(existing?.updatedAt, now);
  const patchUpdatedAt = normalizeMergedUpdatedAt(patch.updatedAt, now);
  if (preserveActivity && existing) {
    return existingUpdatedAt ?? patchUpdatedAt ?? now;
  }
  return Math.max(existingUpdatedAt ?? 0, patchUpdatedAt ?? 0, now);
}

function normalizeMergedUpdatedAt(value: number | undefined, now: number): number | undefined {
  const normalized = asNonNegativeFiniteNumber(value);
  return normalized === undefined ? undefined : Math.min(normalized, now);
}

function mergeSessionEntryWithPolicy(
  existing: SessionEntry | undefined,
  patch: Partial<SessionEntry>,
  preserveActivity = false,
): SessionEntry {
  const sessionId = patch.sessionId ?? existing?.sessionId ?? crypto.randomUUID();
  const updatedAt = resolveMergedUpdatedAt(existing, patch, preserveActivity);
  if (!existing) {
    return stripRetiredSessionEntryLocators(
      normalizeSessionRuntimeModelFields({
        ...patch,
        sessionId,
        updatedAt,
        sessionStartedAt: patch.sessionStartedAt ?? updatedAt,
      }),
    );
  }
  const next = {
    ...existing,
    ...patch,
    sessionId,
    updatedAt,
    sessionStartedAt:
      patch.sessionStartedAt ??
      (existing.sessionId === sessionId ? existing.sessionStartedAt : updatedAt),
  };

  if (existing.createdVia !== undefined) {
    next.createdVia = existing.createdVia;
  }
  next.createdSurface = existing.createdSurface;
  next.createdIndependently = existing.createdIndependently;
  next.$creatorSession = existing.$creatorSession;
  if (existing.createdActor !== undefined) {
    next.createdActor = existing.createdActor;
  }
  next.inheritedGitContributorProfileIds = existing.inheritedGitContributorProfileIds;
  if (existing.sandbox === "required") {
    next.sandbox = existing.sandbox;
  } else {
    delete next.sandbox;
  }
  if (existing.createdAt !== undefined) {
    next.createdAt = existing.createdAt;
  }
  if (existing.projectId !== undefined) {
    next.projectId = existing.projectId;
  }
  if (existing.repositoryWorkspaceId !== undefined) {
    next.repositoryWorkspaceId = existing.repositoryWorkspaceId;
  }
  if (existing.forkSource !== undefined) {
    next.forkSource = existing.forkSource;
  }

  if (Object.hasOwn(patch, "model") && !Object.hasOwn(patch, "modelProvider")) {
    const patchedModel = normalizeOptionalString(patch.model);
    const existingModel = normalizeOptionalString(existing.model);
    if (patchedModel && patchedModel !== existingModel) {
      delete next.modelProvider;
    }
  }
  return stripRetiredSessionEntryLocators(normalizeSessionRuntimeModelFields(next));
}

function stripRetiredSessionEntryLocators(entry: SessionEntry): SessionEntry {
  const mutable = entry as SessionEntry & { sessionFile?: unknown; transcriptPath?: unknown };
  delete mutable.sessionFile;
  delete mutable.transcriptPath;
  return entry;
}

export function mergeSessionEntry(
  existing: SessionEntry | undefined,
  patch: Partial<SessionEntry>,
): SessionEntry {
  return mergeSessionEntryWithPolicy(existing, patch);
}

export function mergeSessionEntryPreserveActivity(
  existing: SessionEntry | undefined,
  patch: Partial<SessionEntry>,
): SessionEntry {
  return mergeSessionEntryWithPolicy(existing, patch, true);
}

export function resolveSessionTotalTokens(entry?: Pick<SessionEntry, "totalTokens"> | null) {
  return asNonNegativeFiniteNumber(entry?.totalTokens);
}

export function resolveFreshSessionTotalTokens(
  entry?: Pick<SessionEntry, "totalTokens" | "totalTokensFresh" | "totalTokensVersion"> | null,
): number | undefined {
  const total = resolveSessionTotalTokens(entry);
  if (total === undefined) {
    return undefined;
  }
  if (
    entry?.totalTokensFresh !== true ||
    entry.totalTokensVersion !== SESSION_TOTAL_TOKENS_VERSION
  ) {
    return undefined;
  }
  return total;
}

export type GroupKeyResolution = {
  key: string;
  channel?: string;
  id?: string;
  chatType?: SessionChatType;
};

export type { SessionSkillPromptRef, SessionSkillSnapshot } from "./session-prompt-types.js";

export const DEFAULT_RESET_TRIGGERS = ["/new", "/reset"];
