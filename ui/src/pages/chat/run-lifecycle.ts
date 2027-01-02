import {
  normalizeLowercaseStringOrEmpty,
  normalizeNullableString,
} from "@openclaw/normalization-core/string-coerce";
import { plainTextProviderRejection } from "../../../../src/shared/provider-rejection-text.js";
import { readRunFailureNotice } from "../../../../src/shared/run-failure-notice.js";
import { isExcludedFromModelReplay } from "../../../../src/shared/transcript-only-openclaw-assistant.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionRunStatus, SessionsListResult } from "../../api/types.ts";
import {
  beginControlUiInteraction,
  classifyControlUiErrorOutcome,
  type ControlUiInteractionHandle,
} from "../../app/interaction-timing.ts";
import { hasOperatorSelfReadAccess } from "../../app/operator-access.ts";
import { t } from "../../i18n/index.ts";
import { registerChatSystemNoticeEnglish } from "../../i18n/locales/en-chat-system-notice.ts";
import { redactToolDetail } from "../../lib/browser-redact.ts";
import {
  accumulatedStreamText,
  type ChatReplyTarget,
  type ChatRunError,
} from "../../lib/chat/chat-types.ts";
import { isAssistantHeartbeatAckForDisplay } from "../../lib/chat/heartbeat-display.ts";
import { readChatThreadMessageIdentity } from "../../lib/chat/history-message-identity.ts";
import { isRealUserInput } from "../../lib/chat/message-normalizer.ts";
import { isHiddenAssistantStreamText } from "../../lib/chat/message-visibility.ts";
import { isGatewayCapabilityAdvertised } from "../../lib/gateway-methods.ts";
import {
  type ChatRunStartState,
  clearChatRunStarts,
  isSessionAwaitingResult,
  isSessionRunStateActive,
} from "../../lib/session-run-state.ts";
import type { SessionCapability, SessionRunTerminal } from "../../lib/sessions/index.ts";
import { scopedAgentParamsForSession } from "../../lib/sessions/navigation.ts";
import {
  createUiSessionRowMatcher,
  normalizeDefaultMainSessionAliasForUi,
  resolveUiSelectedSessionAgentId,
  resolveUiConversationIdentity,
  resolveStoredUiConversationIdentity,
  uiSessionRowMatchesSelectedChat,
} from "../../lib/sessions/session-key.ts";
import { reconcileSessionRunTerminal } from "../../lib/sessions/session-run-terminal.ts";
import {
  chatAbortRunIds,
  chatAbortTargetSession,
  currentChatAbortIntent,
  requestChatAbort,
  type ChatAbortIntent,
  type ChatAbortRequestResult,
  type ChatAbortTargetState,
  type PendingChatAbort,
} from "./chat-abort-request.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { setChatQueuePaused } from "./chat-queue-pause.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import { readChatSessionActionAccess } from "./chat-session-action-access.ts";
import { formatConnectError } from "./connect-error.ts";
import {
  getChatSessionProjection,
  publishChatSessionProjectionMessages,
  reduceChatSessionProjection,
  setActiveChatRun,
  setChatRunOwner,
} from "./history-merge.ts";
import { type ChatInputHistoryState, clearSubmittedChatInput } from "./input-history.ts";
import {
  materializeVisibleStreamState,
  type ToolStreamReconciliationState,
} from "./stream-reconciliation.ts";
import type { ToolStreamHost, ToolStreamState } from "./tool-stream-contract.ts";
import {
  resetToolStream,
  resetToolStreamRun,
  retireToolStreamLiveState,
} from "./tool-stream-state.ts";

const CHAT_RUN_STATUS_TOAST_DURATION_MS = 5_000;

registerChatSystemNoticeEnglish();

export type ChatHistoryRunObservation = {
  runId: string;
  sessionId: string;
  isCurrent: () => boolean;
};

function latestTurnEntry(messages: readonly unknown[]) {
  return messages.findLast((entry) => !isExcludedFromModelReplay(entry));
}

export function chatFailureRunId(
  error: ChatRunError | null | undefined,
  session: GatewaySessionRow | undefined,
  messages?: readonly unknown[],
) {
  return (
    error?.runId ??
    (session?.status === "failed" || session?.status === "timeout"
      ? (session.lastRunId ?? (messages && readRunFailureNotice(latestTurnEntry(messages))?.runId))
      : undefined)
  );
}

export function canRetryChatRun(messages: readonly unknown[], runId: string) {
  for (const entry of messages.toReversed()) {
    const receipt = readRunFailureNotice(entry);
    if (receipt?.runId === runId) {
      return true;
    }
    if (receipt || isExcludedFromModelReplay(entry)) {
      continue;
    }
    const identity = readChatThreadMessageIdentity(entry);
    if (identity?.role === "assistant" && identity.runId === runId) {
      return false;
    }
    if (isRealUserInput(entry)) {
      return !identity?.runId || identity.runId === runId;
    }
  }
  return false;
}

export type ChatRunUiStatus = {
  phase: "done" | "interrupted";
  runId: string | null;
  sessionKey: string;
  occurredAt: number;
  localModelMayStillBeFinishing?: boolean;
};

type TerminalSessionRunStatus = Exclude<SessionRunStatus, "running">;

export type LocalTerminalReconcile = {
  replyPrefix?: { current: string | null; saved: string | null };
  sessionKey: string;
  agentId?: string;
  runId: string | null;
  phase: ChatRunUiStatus["phase"];
  sessionStatus: TerminalSessionRunStatus;
  errorMessage?: string;
  suppressErrorNotice?: boolean;
};

type TimerHandle = ReturnType<typeof globalThis.setTimeout>;

type RunLifecycleHost = ToolStreamState &
  ChatRunStartState &
  Omit<Partial<ToolStreamHost>, "sessions"> & {
    sessionKey: string;
    chatRunError?: ChatRunError | null;
    chatRunLifecycleGeneration?: number;
    compactionClearTimer?: TimerHandle | number | null;
    fallbackClearTimer?: TimerHandle | number | null;
    chatRunStatus?: ChatRunUiStatus | null;
    chatRunStatusClearTimer?: TimerHandle | number | null;
    sessionsResult?: SessionsListResult | null;
    sessions?: Partial<Pick<SessionCapability, "reconcileRunTerminal">>;
    lastLocalTerminalReconcile?: LocalTerminalReconcile | null;
  };

type ReconcileOptions = {
  replyPrefix?: LocalTerminalReconcile["replyPrefix"];
  outcome?: ChatRunUiStatus["phase"];
  sessionStatus?: TerminalSessionRunStatus;
  errorMessage?: string;
  suppressErrorNotice?: boolean;
  runId?: string | null;
  localModelMayStillBeFinishing?: boolean;
  sessionKey?: string | null;
  agentId?: string;
  sessionKeys?: readonly (string | null | undefined)[];
  clearLocalRun?: boolean;
  clearIndicators?: boolean;
  clearToolStream?: boolean;
  clearToolStreamForRun?: boolean;
  clearRunStatus?: boolean;
  publishRunStatus?: boolean;
  armLocalTerminalReconcile?: boolean;
  yielded?: boolean;
  publishRunState?: boolean;
};

type ChatAbortRunState = ChatAbortTargetState & {
  chatPendingInputs?: import("./chat-pending-inputs.types.ts").ChatPendingInputView;
  chatStopIntent?: ChatAbortIntent;
  client: GatewayBrowserClient | null;
  connected: boolean;
  lastError?: string | null;
  chatError?: string | null;
  chatRunError?: ChatRunError | null;
  lastLocalTerminalReconcile?: LocalTerminalReconcile | null;
  refreshCurrentChat?: (options?: {
    awaitHistory?: boolean;
  }) => Promise<void | "refreshed" | { error: string }>;
};

type TalkStopSettlement = (stoppedRunId: string | null, result: ChatAbortRequestResult) => void;

type ChatAbortHost = ChatAbortRunState &
  ChatInputHistoryState & {
    pendingAbort?: PendingChatAbort | null;
    chatReplyTarget?: ChatReplyTarget | null;
    composerDraftChanged?: () => void;
    autoRetryRunId?: string;
    cancelScheduledRetry?: () => void;
    sessions?: Partial<Pick<SessionCapability, "deletionState">>;
    beginTalkStop?: (sessionKey: string, runId: string | null) => TalkStopSettlement | undefined;
  };

function setChatError(state: ChatAbortRunState, error: string | null) {
  state.lastError = error;
  state.chatError = error;
}

export function isChatBusy(host: { chatSending?: boolean; chatRunId?: string | null }) {
  return Boolean(host.chatSending || host.chatRunId);
}

export function adoptStartedChatRun(
  host: RunLifecycleHost & Parameters<typeof reduceChatSessionProjection>[0],
  runId: string,
  startedAt: number,
): void {
  if (host.chatRunStatus?.runId === runId || host.lastLocalTerminalReconcile?.runId === runId) {
    return;
  }
  const currentRun = getChatSessionProjection(host).runs[runId];
  if (currentRun && currentRun.status !== "streaming") {
    return;
  }
  reduceChatSessionProjection(host, { type: "runDelta", runId });
  const adopted = host.chatRunId === runId;
  const adoptedStream = adopted && typeof host.chatStream === "string";
  if (!adopted) {
    reconcileChatRunLifecycle(host, {
      clearToolStreamForRun: true,
      clearIndicators: Boolean(host.chatRunId),
      clearRunStatus: true,
      publishRunState: false,
    });
    host.chatRunError = null;
    if (host.providerPolicyNotice?.runId !== runId) {
      host.providerPolicyNotice = null;
    }
  }
  setActiveChatRun(host, runId);
  setChatRunOwner(host, runId);
  if (!adoptedStream) {
    host.chatStream = "";
    host.chatStreamStartedAt = startedAt;
  }
}

type ChatRunErrorHost = {
  chatRunError?: ChatRunError | null;
};

export function setChatRunError(
  state: ChatRunErrorHost,
  summary: string,
  runId?: string,
  kind?: ChatRunError["kind"],
  provider?: string,
  failureCause?: ChatRunError["failureCause"],
) {
  chatRunPresentation(state).batch(() => {
    setChatRunOwner(state, runId);
    state.chatRunError = {
      ...(kind ? { kind } : {}),
      ...(provider ? { provider } : {}),
      ...(failureCause ? { failureCause } : {}),
      summary: redactToolDetail(plainTextProviderRejection(summary.trim())),
      ...(runId ? { runId } : {}),
    };
  });
}

type SessionRunHost = {
  chatPendingInputs?: import("./chat-pending-inputs.types.ts").ChatPendingInputView;
  chatRunId?: string | null;
  sessionKey: string;
  sessionsResult?: SessionsListResult | null;
};

function hasSessionRun(host: SessionRunHost, includeSubagents: boolean): boolean {
  if (host.chatRunId) {
    return true;
  }
  const { sessionKey, chatPendingInputs } = host;
  const key = normalizeDefaultMainSessionAliasForUi(sessionKey);
  const parked =
    chatPendingInputs?.sessionKey === sessionKey ? chatPendingInputs.queuedInputs : undefined;
  return Boolean(
    key &&
    host.sessionsResult?.sessions.some(
      (session) =>
        ((isSessionRunStateActive(session) &&
          !(
            session.activeRunIds?.length &&
            session.activeRunIds.every((id) =>
              parked?.some((input) => input.waitingFor && input.runId === id),
            )
          )) ||
          (includeSubagents && session.hasActiveSubagentRun === true)) &&
        normalizeDefaultMainSessionAliasForUi(session.key) === key,
    ),
  );
}

export function hasDirectSessionRun(host: SessionRunHost): boolean {
  return hasSessionRun(host, false);
}

export function hasOpenSessionTurn(host: SessionRunHost): boolean {
  const key = normalizeDefaultMainSessionAliasForUi(host.sessionKey);
  return (
    hasDirectSessionRun(host) ||
    host.sessionsResult?.sessions.some(
      (session) =>
        isSessionAwaitingResult(session) &&
        normalizeDefaultMainSessionAliasForUi(session.key) === key,
    ) === true
  );
}

export function hasAbortableSessionRun(host: SessionRunHost): boolean {
  return hasSessionRun(host, true);
}

export function isChatStopCommand(text: string) {
  return normalizeLowercaseStringOrEmpty(text) === "/stop";
}

type ChatAbortOptions = { preserveDraft?: boolean; scope?: "session" };

function ownsChatAbortIntent(state: ChatAbortRunState, intent: ChatAbortIntent): boolean {
  const conversation = resolveUiConversationIdentity(state, state.sessionKey);
  const session = chatAbortTargetSession(state, intent);
  const runIds = chatAbortRunIds(state, intent.activeRunIds ? session?.activeRunIds : undefined);
  const covered = intent.activeRunIds;
  const sameTurn = covered
    ? runIds.every((id) => covered.includes(id))
    : runIds.length === 1 && runIds[0] === intent.runId;
  const terminal = state.lastLocalTerminalReconcile;
  const terminalConversation = terminal
    ? resolveUiConversationIdentity(state, terminal.sessionKey, terminal.agentId)
    : undefined;
  const ownsTerminal =
    intent.runId !== null &&
    runIds.length === 0 &&
    terminal?.runId === intent.runId &&
    terminalConversation?.sessionKey === intent.conversation.sessionKey &&
    terminalConversation.agentId === intent.conversation.agentId;
  return (
    state.client === intent.sourceClient &&
    (!intent.sessionId || !session?.sessionId || intent.sessionId === session.sessionId) &&
    conversation.sessionKey === intent.conversation.sessionKey &&
    conversation.agentId === intent.conversation.agentId &&
    (sameTurn || ownsTerminal) &&
    scopedAgentParamsForSession(state, state.sessionKey).agentId === intent.agentId
  );
}

export function isChatStopping(state: ChatAbortRunState): boolean {
  const intent = state.chatStopIntent;
  return Boolean(intent && ownsChatAbortIntent(state, intent));
}

async function settleChatAbortResponse(
  state: ChatAbortRunState,
  intent: ChatAbortIntent,
  result: ChatAbortRequestResult,
  stopTiming?: ControlUiInteractionHandle | null,
): Promise<boolean> {
  if (ownsChatAbortIntent(state, intent)) {
    if (!result.ok) {
      const message = formatConnectError(result.error);
      if (result.errorKind === "state_contention") {
        setChatError(state, null);
        setChatRunError(state, message, intent.runId ?? undefined, result.errorKind);
      } else if (state.chatRunId) {
        setChatError(state, message);
      } else {
        setChatRunError(state, message, intent.runId ?? undefined, "stop");
      }
      const outcome = classifyControlUiErrorOutcome(result.error);
      if (outcome) {
        stopTiming?.finish(outcome);
      } else {
        stopTiming?.cancel();
      }
    } else {
      if (result.refreshHistory && state.connected) {
        const refresh = await state.refreshCurrentChat?.({ awaitHistory: true });
        if (
          refresh &&
          !result.stopped &&
          isChatStopping(state) &&
          state.chatStopIntent === intent &&
          (state.chatRunId || chatAbortTargetSession(state, intent)?.hasActiveRun)
        ) {
          setChatError(
            state,
            refresh === "refreshed" ? t("chat.pendingInputs.noActiveRun") : refresh.error,
          );
        }
      }
      stopTiming?.finish("ok");
    }
  } else {
    stopTiming?.cancel();
  }
  return result.ok;
}

async function abortChatRun(
  state: ChatAbortRunState,
  intent?: ChatAbortIntent,
  scope?: "session",
  beginTalkStop?: (runId: string | null) => TalkStopSettlement | undefined,
) {
  const client = state.client;
  if (!client || !state.connected) {
    return false;
  }
  if (!intent && isChatStopping(state) && (!scope || state.chatStopIntent?.activeRunIds)) {
    return false;
  }
  const captured = intent ?? currentChatAbortIntent(state, client, scope);
  const pauseQueued =
    (scope === "session" || captured.sessionStop === true) &&
    isGatewayCapabilityAdvertised(state, "session-queue-control") === true;
  const target = scope ? { ...captured, runId: null, pauseQueued } : { ...captured, pauseQueued };
  const onSettled = beginTalkStop?.(target.runId);
  const stopTiming = intent === undefined ? beginControlUiInteraction("stop") : null;
  const hadWaiting = Boolean(state.chatPendingInputs?.queuedCount);
  if (!intent) {
    state.chatStopIntent = captured;
  }
  try {
    const result = await requestChatAbort(client, { ...target, userInitiated: true });
    onSettled?.(target.runId, result);
    const settled = await settleChatAbortResponse(state, captured, result, stopTiming);
    const open = resolveUiConversationIdentity(state, state.sessionKey);
    if (
      result.ok &&
      result.stopped &&
      (result.queueNotPaused || !pauseQueued) &&
      hadWaiting &&
      state.client === client &&
      open.sessionKey === captured.conversation.sessionKey &&
      open.agentId === captured.conversation.agentId
    ) {
      setChatError(state, t("chat.queue.notPaused"));
    }
    return settled;
  } finally {
    if (state.chatStopIntent === captured) {
      state.chatStopIntent = undefined;
    }
  }
}

export async function replayPendingChatAbort(host: ChatAbortHost): Promise<boolean> {
  const intent = host.pendingAbort;
  const client = host.client;
  if (!intent || !client || !host.connected) {
    return false;
  }
  const recoveryScope =
    host.hello?.auth?.recoveryScope ??
    (client.recoveryScopeReady ? client.recoveryScope : undefined);
  if (
    intent.sourceClient !== client ||
    (recoveryScope !== undefined && intent.recoveryScope !== recoveryScope)
  ) {
    host.pendingAbort = null;
    return false;
  }
  if (recoveryScope === undefined) {
    return false;
  }
  if (
    host.sessions?.deletionState?.(intent.sessionKey, intent.agentId, intent.sessionId) ===
    "confirmed"
  ) {
    host.pendingAbort = null;
    return false;
  }
  const session = chatAbortTargetSession(host, intent);
  if (intent.sessionId && session?.sessionId && session.sessionId !== intent.sessionId) {
    host.pendingAbort = null;
    return false;
  }
  const access = readChatSessionActionAccess(
    { client, hello: host.hello, phase: "connected" },
    true,
    { session, runId: intent.runId },
  ).abort;
  if (
    !access.allowed &&
    !session &&
    (access.cause === "session-not-owned" ||
      (access.cause === "missing-scope" &&
        intent.invitedSend &&
        host.hello?.auth &&
        hasOperatorSelfReadAccess(host.hello.auth)))
  ) {
    return false;
  }
  host.pendingAbort = null;
  if (!access.allowed) {
    if (ownsChatAbortIntent(host, intent)) {
      setChatError(host, access.reason);
    }
    return false;
  }
  return abortChatRun(host, intent);
}

export async function handleAbortChat(host: ChatAbortHost, opts?: ChatAbortOptions): Promise<void> {
  host.autoRetryRunId = undefined;
  host.cancelScheduledRetry?.();
  const scope = resolveStoredUiConversationIdentity(host, host.sessionKey);
  chatOutboxOwner(host).admissions.cancelRequests(host, { sessionKey: host.sessionKey });
  const pauseSaved = setChatQueuePaused(host, true, scope);
  if (!pauseSaved) {
    setChatError(host, t("chat.queue.pauseNotSaved"));
  }
  const disconnectedIntent =
    !host.connected && host.client ? currentChatAbortIntent(host, host.client) : null;
  const pendingAbort =
    disconnectedIntent?.runId && disconnectedIntent.recoveryScope ? disconnectedIntent : null;
  if (!host.connected && !pendingAbort) {
    if (pauseSaved) {
      setChatError(host, t("chat.questions.disconnected"));
    }
    return;
  }
  if (!opts?.preserveDraft) {
    if (!clearSubmittedChatInput(host)) {
      host.chatReplyTarget = null;
    }
    host.composerDraftChanged?.();
  }
  if (pendingAbort) {
    host.pendingAbort = opts?.scope ? { ...pendingAbort, sessionStop: true } : pendingAbort;
    return;
  }
  await abortChatRun(host, undefined, opts?.scope, (runId) =>
    host.beginTalkStop?.(host.sessionKey, runId),
  );
}

function clearTimer(timer: TimerHandle | number | null | undefined) {
  if (timer != null) {
    globalThis.clearTimeout(timer as TimerHandle);
  }
}

function clearChatRunStatus(host: RunLifecycleHost) {
  clearTimer(host.chatRunStatusClearTimer);
  host.chatRunStatusClearTimer = null;
  host.chatRunStatus = null;
}

function scheduleRunStatusClear(host: RunLifecycleHost, status: ChatRunUiStatus) {
  clearTimer(host.chatRunStatusClearTimer);
  host.chatRunStatusClearTimer = globalThis.setTimeout(() => {
    const current = host.chatRunStatus;
    if (
      current?.phase !== status.phase ||
      current.runId !== status.runId ||
      current.sessionKey !== status.sessionKey ||
      current.occurredAt !== status.occurredAt
    ) {
      return;
    }
    host.chatRunStatus = null;
    host.chatRunStatusClearTimer = null;
    reconcileChatRunAfterSessionStatePublication(host);
  }, CHAT_RUN_STATUS_TOAST_DURATION_MS);
}

function clearRunIndicators(host: RunLifecycleHost, runId?: string | null) {
  if (runId) {
    host.knownAgentRunIds?.delete(runId);
  } else {
    host.knownAgentRunIds?.clear();
  }
  if (!runId || host.chatRunStartup?.runId === runId) {
    host.chatRunStartup = null;
  }
  if (
    (!runId || host.compactionStatus?.runId === runId) &&
    host.compactionStatus?.phase !== "complete"
  ) {
    clearTimer(host.compactionClearTimer);
    host.compactionClearTimer = null;
    host.compactionStatus = null;
  }
  clearTimer(host.fallbackClearTimer);
  host.fallbackClearTimer = null;
  if (host.fallbackStatus) {
    host.fallbackStatus = null;
  }
  for (const [approvalId, waitingApproval] of host.waitingApprovalStatuses ?? []) {
    if (!runId || !waitingApproval.runId || waitingApproval.runId === runId) {
      host.waitingApprovalStatuses?.delete(approvalId);
    }
  }
}

function sessionKeysFor(host: RunLifecycleHost, options: ReconcileOptions): Set<string> {
  const primary = normalizeNullableString(options.sessionKey) ?? host.sessionKey;
  const keys = new Set(primary ? [primary] : []);
  const matches = createUiSessionRowMatcher(host, primary);
  if (matches("global")) {
    keys.add("global");
  }
  for (const row of host.sessionsResult?.sessions ?? []) {
    if (matches(row.key, row.agentId)) {
      keys.add(row.key);
    }
  }
  for (const key of options.sessionKeys ?? []) {
    const normalized = normalizeNullableString(key);
    if (normalized) {
      keys.add(normalized);
    }
  }
  return keys;
}

function reconcileSessionRows(
  host: RunLifecycleHost,
  options: ReconcileOptions,
  occurredAt: number,
) {
  if (!options.outcome && !options.yielded) {
    return;
  }
  const keys = sessionKeysFor(host, options);
  if (options.outcome && keys.size === 0) {
    return;
  }
  const status = options.outcome
    ? (options.sessionStatus ?? (options.outcome === "done" ? "done" : "killed"))
    : "running";
  const terminal: SessionRunTerminal = {
    sessionKeys: [...keys],
    agentId: options.agentId,
    runId: options.runId ?? host.chatRunId ?? null,
    status,
    ...(options.outcome
      ? { errorMessage: options.errorMessage, suppressErrorNotice: options.suppressErrorNotice }
      : {}),
    endedAt: occurredAt,
  };
  if (host.sessionsResult) {
    host.sessionsResult = reconcileSessionRunTerminal(host.sessionsResult, terminal);
  }
  host.sessions?.reconcileRunTerminal?.(terminal);
}

export function reconcileChatRunLifecycle(host: RunLifecycleHost, options: ReconcileOptions = {}) {
  return chatRunPresentation(host).batch(
    () => applyChatRunLifecycle(host, options),
    options.publishRunState === false ? false : "immediate",
  );
}

function applyChatRunLifecycle(host: RunLifecycleHost, options: ReconcileOptions) {
  const occurredAt = Date.now();
  const runId = options.runId ?? host.chatRunId ?? null;
  const sessionKey = normalizeNullableString(options.sessionKey) ?? host.sessionKey;
  const agentId = options.agentId ?? resolveUiSelectedSessionAgentId(host, sessionKey);
  const sessionOptions = { ...options, agentId };

  if (options.clearIndicators ?? true) {
    clearRunIndicators(host, runId);
  }
  if (options.outcome && runId) {
    clearChatRunStarts(host, sessionKey, runId);
    retireToolStreamLiveState(host, runId);
  }
  if (options.clearLocalRun) {
    host.chatStream = null;
    host.chatStreamStartedAt = null;
    if (!runId || host.chatReasoning?.runId === runId) {
      host.chatReasoning = null;
    }
    if (host.chatRunId) {
      host.chatRunLifecycleGeneration = (host.chatRunLifecycleGeneration ?? 0) + 1;
    }
    host.chatRunId = null;
  }
  if (options.clearToolStream) {
    resetToolStream(host);
  } else if (options.clearToolStreamForRun && runId) {
    resetToolStreamRun(host, runId, { preserveInlineViews: Boolean(options.outcome) });
  }
  if (options.outcome) {
    const status: ChatRunUiStatus = {
      phase: options.outcome,
      runId,
      sessionKey,
      occurredAt,
      ...(options.localModelMayStillBeFinishing ? { localModelMayStillBeFinishing: true } : {}),
    };
    reconcileSessionRows(host, sessionOptions, occurredAt);
    if (options.armLocalTerminalReconcile) {
      host.lastLocalTerminalReconcile = {
        replyPrefix: options.replyPrefix,
        sessionKey,
        agentId,
        runId,
        phase: options.outcome,
        sessionStatus: options.sessionStatus ?? (options.outcome === "done" ? "done" : "killed"),
        errorMessage: options.errorMessage,
        suppressErrorNotice: options.suppressErrorNotice,
      };
    }
    if (options.publishRunStatus !== false) {
      host.chatRunStatus = status;
      scheduleRunStatusClear(host, status);
    }
  } else if (options.yielded) {
    reconcileSessionRows(host, sessionOptions, occurredAt);
    host.lastLocalTerminalReconcile = null;
    clearChatRunStatus(host);
  } else if (options.clearRunStatus) {
    clearChatRunStatus(host);
  }
  if (options.publishRunState !== false) {
    chatRunPresentation(host).publish();
  }
}

function currentSessionRow(host: RunLifecycleHost) {
  const rows = host.sessionsResult?.sessions;
  if (!rows?.length) {
    return undefined;
  }
  const matches = createUiSessionRowMatcher(host, host.sessionKey);
  return rows.find((row) => matches(row.key, row.agentId));
}

function reconcileStaleSelectedSessionRunAfterLocalCompletion(host: RunLifecycleHost): boolean {
  const recent = host.lastLocalTerminalReconcile;
  if (
    !recent ||
    recent.sessionKey !== host.sessionKey ||
    (recent.agentId !== undefined && recent.agentId !== resolveUiSelectedSessionAgentId(host))
  ) {
    return false;
  }
  const row = currentSessionRow(host);
  if (!row) {
    return false;
  }
  if (!isSessionRunStateActive(row)) {
    return false;
  }
  if (
    recent.runId == null ||
    row.activeRunIds?.length !== 1 ||
    row.activeRunIds[0] !== recent.runId
  ) {
    if (recent.replyPrefix === undefined) {
      host.lastLocalTerminalReconcile = null;
    }
    return false;
  }
  reconcileSessionRows(
    host,
    {
      outcome: recent.phase,
      sessionStatus: recent.sessionStatus,
      errorMessage: recent.errorMessage,
      suppressErrorNotice: recent.suppressErrorNotice,
      sessionKey: recent.sessionKey,
      agentId: recent.agentId,
      runId: recent.runId,
    },
    Date.now(),
  );
  chatRunPresentation(host).publish();
  return true;
}

export function reconcileChatRunFromCurrentSessionRow(
  host: RunLifecycleHost,
  options: { publishRunStatus?: boolean } = {},
): boolean {
  if (!host.chatRunId && host.chatStream == null) {
    return reconcileStaleSelectedSessionRunAfterLocalCompletion(host);
  }
  const row = currentSessionRow(host);
  if (!row) {
    return false;
  }
  return reconcileChatRunFromSessionRow(host, row, options);
}

export function reconcileChatRunAfterSessionStatePublication(host: RunLifecycleHost): boolean {
  if (host.chatRunId) {
    const row = currentSessionRow(host);
    if (row?.lastRunId === host.chatRunId) {
      return reconcileChatRunFromSessionRow(host, row, { publishRunStatus: false });
    }
  }
  const canReconcile =
    host.lastLocalTerminalReconcile != null && !host.chatRunId && host.chatStream == null;
  return canReconcile && reconcileChatRunFromCurrentSessionRow(host, { publishRunStatus: false });
}

function hasStreamingReply(
  host: RunLifecycleHost,
): host is RunLifecycleHost &
  ToolStreamReconciliationState &
  Parameters<typeof publishChatSessionProjectionMessages>[0] {
  return (
    host.chatMessages !== undefined &&
    Boolean(host.chatStream?.trim() || accumulatedStreamText(host.chatStreamSegments)) &&
    host.chatStreamStartedAt !== undefined
  );
}

export function reconcileChatRunFromSessionRow(
  host: RunLifecycleHost,
  row: GatewaySessionRow,
  options: {
    publishRunStatus?: boolean;
    historyRun?: ChatHistoryRunObservation | null;
  } = {},
): boolean {
  if (
    !uiSessionRowMatchesSelectedChat(host, row.key, host.sessionKey, row.agentId) ||
    (!host.chatRunId && host.chatStream == null) ||
    row.hasActiveRun === true ||
    isSessionRunStateActive(row) ||
    (row.hasActiveRun !== false && row.status === undefined)
  ) {
    return false;
  }
  const runId = host.chatRunId;
  if (
    runId &&
    row.lastRunId !== runId &&
    (row.lastRunId ||
      options.historyRun !== undefined ||
      (row.status === undefined && hasStreamingReply(host)))
  ) {
    const historyRun = options.historyRun;
    if (
      row.hasActiveRun !== false ||
      !historyRun ||
      historyRun.runId !== runId ||
      historyRun.sessionId !== row.sessionId ||
      !historyRun.isCurrent()
    ) {
      return false;
    }
    reconcileChatRunLifecycle(host, {
      runId,
      clearLocalRun: true,
      clearToolStreamForRun: true,
      clearRunStatus: true,
    });
    return true;
  }
  let errorMessage: string | undefined;
  if (
    runId &&
    row.lastRunId === runId &&
    !row.suppressErrorNotice &&
    (row.status === "failed" || row.status === "timeout")
  ) {
    errorMessage =
      host.chatRunError?.runId === runId
        ? host.chatRunError.summary
        : row.lastRunError?.trim() ||
          t(
            row.status === "timeout"
              ? "sessionsView.runErrorTimedOut"
              : "sessionsView.runErrorUnknown",
          );
    if (host.chatRunError?.runId !== runId) {
      setChatRunError(host, errorMessage, runId);
    }
  }
  const completed = runId && row.lastRunId === runId && row.status === "done";
  const replyPrefix = completed
    ? {
        current: accumulatedStreamText(host.chatStreamSegments),
        saved: accumulatedStreamText(
          host.chatStreamSegments.filter((segment) => segment.persisted),
        ),
      }
    : undefined;
  if (completed && hasStreamingReply(host)) {
    const messages = materializeVisibleStreamState(host.chatMessages, host, {
      isHiddenAssistantMessage: isAssistantHeartbeatAckForDisplay,
      isHiddenStreamText: isHiddenAssistantStreamText,
    });
    if (messages !== host.chatMessages) {
      publishChatSessionProjectionMessages(host, messages);
    }
  }
  reconcileChatRunLifecycle(host, {
    replyPrefix,
    outcome: row.status === "done" ? "done" : "interrupted",
    sessionStatus: row.status === "running" || row.status === undefined ? "killed" : row.status,
    errorMessage,
    suppressErrorNotice: row.suppressErrorNotice,
    runId,
    sessionKey: host.sessionKey,
    sessionKeys: [row.key],
    clearLocalRun: true,
    clearToolStreamForRun: true,
    publishRunStatus: options.publishRunStatus,
    armLocalTerminalReconcile: Boolean(host.chatRunId && row.lastRunId === host.chatRunId),
  });
  return true;
}
