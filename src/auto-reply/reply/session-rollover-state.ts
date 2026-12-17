import { normalizeChatType } from "../../channels/chat-type.js";
import { hasProviderOwnedSession } from "../../config/sessions/entry-freshness.js";
import { resolveGroupSessionKey } from "../../config/sessions/group.js";
import {
  hasTerminalMainSessionTranscriptNewerThanRegistryAsync,
  resolveSessionLifecycleTimestampsAsync,
} from "../../config/sessions/lifecycle-read.js";
import type { SessionLifecycleTimestamps } from "../../config/sessions/lifecycle.types.js";
import { resolveResetPreservedSelection } from "../../config/sessions/reset-preserved-selection.js";
import {
  evaluateSessionFreshness,
  resolveChannelResetConfig,
  resolveSessionResetPolicy,
  resolveSessionResetType,
  resolveThreadFlag,
  type SessionFreshness,
  type SessionResetPolicy,
} from "../../config/sessions/reset.js";
import { preserveSessionInheritedToolPolicy } from "../../config/sessions/session-entry-lineage.js";
import { preserveCreationStamp } from "../../config/sessions/session-entry-provenance.js";
import { selectSessionModelOverride } from "../../config/sessions/session-entry-selection.js";
import {
  isRecoverableTerminalSessionStatus,
  recoverTerminalSessionEntryForVisibleTurn,
} from "../../config/sessions/terminal-status.js";
import type { InternalSessionEntry, SessionEntry } from "../../config/sessions/types.js";
import {
  isAcpSessionKey,
  isSubagentSessionKey,
  normalizeMainKey,
} from "../../routing/session-key.js";
import { isModelSelectionLocked } from "../../sessions/model-overrides.js";
import { getSessionControllerOperation } from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import type {
  InitSessionStateAttemptContext,
  InitSessionStateParams,
} from "./session-initialization-admission.js";

export function resolveReplySessionRolloverState(
  entry: SessionEntry,
  sessionKey: string,
): Partial<InternalSessionEntry> {
  const preservedSelection = resolveResetPreservedSelection({ entry });
  const preserveSpawnLineage =
    (entry.createdVia === "spawn" && Boolean(entry.spawnedBy)) ||
    isSubagentSessionKey(sessionKey) ||
    isAcpSessionKey(sessionKey);
  return {
    thinkingLevel: entry.thinkingLevel,
    verboseLevel: entry.verboseLevel,
    traceLevel: entry.traceLevel,
    reasoningLevel: entry.reasoningLevel,
    ttsAuto: entry.ttsAuto,
    responseUsage: entry.responseUsage,
    ...selectSessionModelOverride(preservedSelection),
    communication: preservedSelection.communication,
    cyberAccessProgram: preservedSelection.cyberAccessProgram,
    authProfileOverride: preservedSelection.authProfileOverride,
    authProfileOverrideSource: preservedSelection.authProfileOverrideSource,
    authProfileOverrideCompactionCount: preservedSelection.authProfileOverrideCompactionCount,
    label: entry.label,
    autoLabel: entry.autoLabel,
    displayName: entry.displayName,
    topicName: entry.topicName,
    icon: entry.icon,
    color: entry.color,
    category: entry.category,
    sidebarRoot: entry.sidebarRoot,
    deviceFolder: entry.deviceFolder ? { ...entry.deviceFolder } : undefined,
    ...(preserveSpawnLineage
      ? {
          ...preserveSessionInheritedToolPolicy(entry),
          ...(entry.inheritedToolPolicySource === "sender" && entry.sessionRoot
            ? { sessionRoot: entry.sessionRoot }
            : {}),
          spawnedBy: entry.spawnedBy,
          spawnedBySenderIsOwner: entry.spawnedBySenderIsOwner,
          spawnedBySessionId: entry.spawnedBySessionId,
          spawnedWorkspaceDir: entry.spawnedWorkspaceDir,
          spawnedCwd: entry.spawnedCwd,
          spawnDepth: entry.spawnDepth,
          subagentRole: entry.subagentRole,
          subagentControlScope: entry.subagentControlScope,
          blindPrompt: entry.blindPrompt,
        }
      : {}),
    ...(entry.worktree || entry.projectId
      ? {
          worktree: entry.worktree,
          projectId: entry.projectId,
          spawnedCwd: entry.spawnedCwd,
          sessionRoot: entry.sessionRoot,
        }
      : {}),
    parentSessionKey: entry.parentSessionKey,
    parentSessionId: entry.parentSessionId,
    parentSessionLifecycleRevision: entry.parentSessionLifecycleRevision,
    forkedFromParent: entry.forkedFromParent,
    forkSource: entry.forkSource,
    ...preserveCreationStamp({}, entry),
    permissionMode: entry.permissionMode,
    sandboxMode: entry.sandboxMode,
  };
}

export function resolveReplySessionFreshness(params: {
  entry: SessionEntry | undefined;
  skipImplicitExpiry: boolean;
  lifecycleTimestamps: SessionLifecycleTimestamps;
  now: number;
  resetPolicy: SessionResetPolicy;
}): SessionFreshness | undefined {
  if (!params.entry) {
    return undefined;
  }
  if (params.skipImplicitExpiry) {
    return { fresh: true };
  }
  return evaluateSessionFreshness({
    updatedAt: params.entry.updatedAt,
    sessionStartedAt: params.lifecycleTimestamps.sessionStartedAt,
    lastInteractionAt: params.lifecycleTimestamps.lastInteractionAt,
    now: params.now,
    policy: params.resetPolicy,
  });
}

export async function resolveReplySessionReuseState(
  params: Pick<
    InitSessionStateParams,
    | "cfg"
    | "ctx"
    | "expectedExistingSessionId"
    | "pinExpectedExistingSession"
    | "requestedSessionId"
    | "resumeRequestedSession"
    | "signal"
  > & {
    attemptContext: InitSessionStateAttemptContext;
    entry?: SessionEntry;
    lifecycleTimestamps?: SessionLifecycleTimestamps;
    now: number;
    resetTriggered: boolean;
    softResetAllowed: boolean;
  },
) {
  const { cfg, ctx, entry, now, resetTriggered, softResetAllowed } = params;
  const { agentId, isSystemEvent, retargetedSession, sessionKey, sessionCtxForState, storePath } =
    params.attemptContext;
  const sessionTarget = { agentId, sessionKey, storePath };
  const sessionCfg = cfg.session;
  const mainKey = normalizeMainKey(sessionCfg?.mainKey);
  const sessionScope = sessionCfg?.scope ?? "per-sender";
  const groupResolution = resolveGroupSessionKey(sessionCtxForState) ?? undefined;
  const normalizedChatType = normalizeChatType(ctx.ChatType);
  const isGroup =
    normalizedChatType != null && normalizedChatType !== "direct" ? true : Boolean(groupResolution);
  const lockedModelSelection = isModelSelectionLocked(entry);
  const isThread = resolveThreadFlag({
    sessionKey,
    messageThreadId: ctx.MessageThreadId,
    threadLabel: ctx.ThreadLabel,
    threadStarterBody: ctx.ThreadStarterBody,
    parentSessionKey: ctx.ParentSessionKey,
  });
  const resetType = resolveSessionResetType({ sessionKey, isGroup, isThread });
  const channelReset = resolveChannelResetConfig({
    sessionCfg,
    channel:
      groupResolution?.channel ??
      (ctx.OriginatingChannel as string | undefined) ??
      ctx.Surface ??
      ctx.Provider,
  });
  const resetPolicy = resolveSessionResetPolicy({
    sessionCfg,
    resetType,
    resetOverride: channelReset,
  });
  const canReuseExistingEntry =
    Boolean(entry?.sessionId) &&
    typeof entry?.updatedAt === "number" &&
    Number.isFinite(entry.updatedAt);
  const expectedExistingSessionId = retargetedSession
    ? undefined
    : params.expectedExistingSessionId?.trim() || undefined;
  if (expectedExistingSessionId && entry?.sessionId !== expectedExistingSessionId) {
    throw new Error(`session rebound for sessionKey: ${sessionKey}`);
  }
  const pinExpectedExistingSession =
    params.pinExpectedExistingSession === true && expectedExistingSessionId !== undefined;
  const requestedSessionId = params.requestedSessionId?.trim() || undefined;
  const reconnectResumeRequested =
    params.resumeRequestedSession === true &&
    requestedSessionId !== undefined &&
    entry?.sessionId === requestedSessionId;
  const skipImplicitExpiry =
    lockedModelSelection || (hasProviderOwnedSession(entry) && resetPolicy.configured !== true);
  const lifecycleTimestamps =
    params.lifecycleTimestamps ??
    (await resolveSessionLifecycleTimestampsAsync({
      entry,
      ...sessionTarget,
      signal: params.signal,
    }));
  const entryFreshness = resolveReplySessionFreshness({
    entry,
    skipImplicitExpiry,
    lifecycleTimestamps,
    now,
    resetPolicy,
  });
  const terminalMainTranscriptNewerThanRegistry =
    !isSystemEvent &&
    (await hasTerminalMainSessionTranscriptNewerThanRegistryAsync({
      entry,
      sessionScope,
      ...sessionTarget,
      mainKey,
      signal: params.signal,
    }));
  const recoverTerminalVisibleEntry =
    canReuseExistingEntry &&
    !isSystemEvent &&
    !resetTriggered &&
    (entryFreshness?.fresh ?? false) &&
    isRecoverableTerminalSessionStatus(entry?.status);
  const freshEntry =
    ((lockedModelSelection || isSystemEvent) && canReuseExistingEntry) ||
    ((((pinExpectedExistingSession || reconnectResumeRequested || softResetAllowed) &&
      canReuseExistingEntry) ||
      (entryFreshness?.fresh ?? false)) &&
      !terminalMainTranscriptNewerThanRegistry);
  const activeReplyOperation = getSessionControllerOperation(
    sessionKey,
    captureSessionTarget({ storeScope: storePath, sessionKey, agentId }),
  );
  const deferImplicitRolloverForActiveRun =
    !resetTriggered &&
    !freshEntry &&
    canReuseExistingEntry &&
    entryFreshness?.fresh === false &&
    activeReplyOperation?.phase !== "queued" &&
    activeReplyOperation?.sessionId === entry?.sessionId;
  const effectiveFreshEntry = deferImplicitRolloverForActiveRun || freshEntry;
  const retainPendingResetMarker = deferImplicitRolloverForActiveRun && entry?.updatedAt === 0;
  const recoveredTerminalEntry =
    entry && recoverTerminalVisibleEntry
      ? recoverTerminalSessionEntryForVisibleTurn(entry)
      : undefined;
  const baseEntry =
    !resetTriggered && effectiveFreshEntry && canReuseExistingEntry
      ? (recoveredTerminalEntry ?? entry)
      : undefined;
  const isNewSession = !baseEntry;
  const preservedState: Partial<SessionEntry> | undefined = baseEntry
    ? selectSessionModelOverride(baseEntry)
    : entry
      ? resolveReplySessionRolloverState(entry, sessionKey)
      : undefined;
  if (isNewSession && !resetTriggered && entry && preservedState) {
    if (entry.repositoryWorkspaceId) {
      preservedState.repositoryWorkspaceId = entry.repositoryWorkspaceId;
    }
  }

  return {
    isThread,
    pinExpectedExistingSession,
    recoveredTerminalEntry,
    baseEntry,
    preservedState,
    lifecycleTimestamps,
    entryFreshness,
    effectiveFreshEntry,
    retainPendingResetMarker,
  };
}
