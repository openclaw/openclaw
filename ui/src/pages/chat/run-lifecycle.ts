import {
  normalizeLowercaseStringOrEmpty,
  normalizeNullableString,
} from "@openclaw/normalization-core/string-coerce";
import { plainTextProviderRejection } from "../../../../src/shared/provider-rejection-text.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionRunStatus, SessionsListResult } from "../../api/types.ts";
import { hasOperatorSelfReadAccess } from "../../app/operator-access.ts";
import { t } from "../../i18n/index.ts";
import { redactToolDetail } from "../../lib/browser-redact.ts";
import type { ChatQueueItem, ChatReplyTarget } from "../../lib/chat/chat-types.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import type { SessionCapability, SessionRunTerminal } from "../../lib/sessions/index.ts";
import { scopedAgentParamsForSession } from "../../lib/sessions/navigation.ts";
import {
  normalizeDefaultMainSessionAliasForUi,
  resolveUiSelectedSessionAgentId,
  resolveUiConversationIdentity,
  uiSessionRowMatchesSelectedChat,
} from "../../lib/sessions/session-key.ts";
import { reconcileSessionRunTerminal } from "../../lib/sessions/session-run-terminal.ts";
import {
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
  publishChatSessionProjection,
  reduceChatSessionProjection,
  setChatRunOwner,
} from "./history-merge.ts";
import { resetChatInputHistoryNavigation, type ChatInputHistoryState } from "./input-history.ts";
import type { ToolStreamHost, ToolStreamState } from "./tool-stream-contract.ts";
import {
  resetToolStream,
  resetToolStreamRun,
  retireToolStreamLiveState,
} from "./tool-stream-state.ts";

const CHAT_RUN_STATUS_TOAST_DURATION_MS = 5_000;

export type ChatHistoryRunObservation = {
  runId: string;
  sessionId: string;
  isCurrent: () => boolean;
};

export type ChatRunError = {
  kind?:
    | "auth_refresh"
    | "state_contention"
    | "stop"
    | "chatgpt_business_usage_limit"
    | "chatgpt_consumer_usage_limit";
  summary: string;
  /** Structured provider from this run's auth refresh failure, never an account. */
  provider?: string;
  /** Display ownership only; the session reducer retains each run's diagnostic. */
  runId?: string;
};

/** Only the latest terminal failure owns the visible recovery actions. */
export function chatFailureRunId(
  error: ChatRunError | null | undefined,
  session: GatewaySessionRow | undefined,
) {
  return (
    error?.runId ??
    (session?.status === "failed" || session?.status === "timeout" ? session.lastRunId : undefined)
  );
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
  client: GatewayBrowserClient | null;
  connected: boolean;
  lastError?: string | null;
  chatError?: string | null;
  chatRunError?: ChatRunError | null;
  chatQueue?: readonly ChatQueueItem[];
  lastLocalTerminalReconcile?: LocalTerminalReconcile | null;
  /** Reloads history and the authoritative session row. */
  refreshCurrentChat?: () => Promise<void>;
};

type ChatAbortHost = ChatAbortRunState &
  ChatInputHistoryState & {
    pendingAbort?: PendingChatAbort | null;
    chatReplyTarget?: ChatReplyTarget | null;
    composerDraftChanged?: () => void;
    sessions?: Partial<Pick<SessionCapability, "deletionState">>;
  };

const CHAT_STOP_COMMANDS = new Set(["/stop", "stop", "esc", "abort", "wait", "exit"]);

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
  // A terminal event may beat the request ACK; never resurrect that completed run.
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
    // Session-scoped activity can arrive before adoption. Retire only the prior
    // owner so the incoming run keeps its already accepted tools and approvals.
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
  host.chatRunId = runId;
  setChatRunOwner(host, runId);
  if (!adoptedStream) {
    host.chatStream = "";
    host.chatStreamStartedAt = startedAt;
  }
}

type ChatRunErrorHost = {
  chatRunError?: ChatRunError | null;
  chatDismissedRunErrorId?: string | null;
};

export function setChatRunError(
  state: ChatRunErrorHost,
  summary: string,
  runId?: string,
  kind?: ChatRunError["kind"],
  provider?: string,
) {
  chatRunPresentation(state).batch(() => {
    setChatRunOwner(state, runId);
    if (runId && runId === state.chatDismissedRunErrorId) {
      return;
    }
    state.chatRunError = {
      ...(kind ? { kind } : {}),
      ...(provider ? { provider } : {}),
      summary: redactToolDetail(plainTextProviderRejection(summary.trim())),
      ...(runId ? { runId } : {}),
    };
  });
}

/** Hides the current run failure until a different run fails. */
export function dismissChatRunError(state: ChatRunErrorHost) {
  state.chatDismissedRunErrorId = state.chatRunError?.runId ?? null;
  state.chatRunError = null;
}

type SessionRunHost = {
  chatRunId?: string | null;
  sessionKey: string;
  sessionsResult?: SessionsListResult | null;
};

function hasSessionRun(host: SessionRunHost, includeSubagents: boolean): boolean {
  if (host.chatRunId) {
    return true;
  }
  const key = normalizeDefaultMainSessionAliasForUi(host.sessionKey);
  return Boolean(
    key &&
    host.sessionsResult?.sessions.some(
      (session) =>
        (isSessionRunStateActive(session) ||
          (includeSubagents && session.hasActiveSubagentRun === true)) &&
        normalizeDefaultMainSessionAliasForUi(session.key) === key,
    ),
  );
}

export function hasDirectSessionRun(host: SessionRunHost): boolean {
  return hasSessionRun(host, false);
}

export function hasAbortableSessionRun(host: SessionRunHost): boolean {
  return hasSessionRun(host, true);
}

export function isChatStopCommand(text: string) {
  return CHAT_STOP_COMMANDS.has(normalizeLowercaseStringOrEmpty(text));
}

type ChatAbortOptions = { preserveDraft?: boolean; scope?: "session" };

function ownsChatAbortIntent(state: ChatAbortRunState, intent: ChatAbortIntent): boolean {
  const conversation = resolveUiConversationIdentity(state, state.sessionKey);
  const pendingRunId = state.chatQueue?.find(
    (item) => item.sendState === "sending" && item.sendRunId,
  )?.sendRunId;
  const runId = state.chatRunId ?? pendingRunId ?? null;
  const terminal = state.lastLocalTerminalReconcile;
  const terminalConversation = terminal
    ? resolveUiConversationIdentity(state, terminal.sessionKey, terminal.agentId)
    : undefined;
  const ownsTerminal =
    intent.runId !== null &&
    runId === null &&
    terminal?.runId === intent.runId &&
    terminalConversation?.sessionKey === intent.conversation.sessionKey &&
    terminalConversation.agentId === intent.conversation.agentId;
  return (
    state.client === intent.sourceClient &&
    conversation.sessionKey === intent.conversation.sessionKey &&
    conversation.agentId === intent.conversation.agentId &&
    (runId === intent.runId || ownsTerminal) &&
    scopedAgentParamsForSession(state, state.sessionKey).agentId === intent.agentId
  );
}

// Error publication and follow-up reads remain with the captured Stop intent.
async function settleChatAbortResponse(
  state: ChatAbortRunState,
  intent: ChatAbortIntent,
  result: ChatAbortRequestResult,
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
    } else if (result.noActiveRun && state.connected) {
      // Only the refreshed owner may retire a run that is still finalizing.
      await state.refreshCurrentChat?.();
    }
  }
  return result.ok;
}

async function abortChatRun(state: ChatAbortRunState, intent?: ChatAbortIntent, scope?: "session") {
  const client = state.client;
  if (!client || !state.connected) {
    return false;
  }
  const captured = intent ?? currentChatAbortIntent(state, client);
  // Session cancellation still answers to the run that owned the Stop action.
  const target = scope ? currentChatAbortIntent(state, client, scope) : captured;
  const result = await requestChatAbort(client, { ...target, userInitiated: true });
  return settleChatAbortResponse(state, captured, result);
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
  // A retained browser client can reconnect as another principal. The hello
  // owns that identity before asynchronous recovery finishes updating the client.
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
    // Reconnect can precede ownership or invitation evidence on the canonical row.
    // Its publication retries this exact intent; absence cannot authorize it.
    return false;
  }
  // Consume before sending so repeated publications cannot duplicate the
  // exact-run request, and restored permissions cannot revive rejected intent.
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
  const scope = resolveUiConversationIdentity(host, host.sessionKey);
  chatOutboxOwner(host).admissions.cancelRequests(host, scope);
  // Park before the request: the aborted terminal event can beat its response and
  // would otherwise send the next queued row. A failed Stop leaves the rows parked
  // behind a visible Resume, which is the recoverable side to err on.
  setChatQueuePaused(host, true, scope);
  const disconnectedIntent =
    !host.connected && host.client ? currentChatAbortIntent(host, host.client) : null;
  const pendingAbort =
    disconnectedIntent?.runId && disconnectedIntent.recoveryScope ? disconnectedIntent : null;
  if (!host.connected && !pendingAbort) {
    // Session-only stops cannot be replayed safely against a later run.
    // Explain the blocked action instead of leaving the visible Stop inert.
    setChatError(host, t("chat.questions.disconnected"));
    return;
  }
  if (!opts?.preserveDraft) {
    host.chatMessage = "";
    host.chatMentions = [];
    host.chatReplyTarget = null;
    resetChatInputHistoryNavigation(host);
    host.composerDraftChanged?.();
  }
  if (pendingAbort) {
    host.pendingAbort = pendingAbort;
    return;
  }
  await abortChatRun(host, undefined, opts?.scope);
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
    // Terminal status temporarily masks stale active rows from session polling.
    // Reconcile again as the mask expires so the composer cannot revert to Stop.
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
  if (uiSessionRowMatchesSelectedChat(host, "global", primary)) {
    keys.add("global");
  }
  for (const row of host.sessionsResult?.sessions ?? []) {
    if (uiSessionRowMatchesSelectedChat(host, row.key, primary, row.agentId)) {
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
  return host.sessionsResult?.sessions.find((row) =>
    uiSessionRowMatchesSelectedChat(host, row.key, host.sessionKey, row.agentId),
  );
}

function isChatHistoryOwner(
  host: RunLifecycleHost,
): host is RunLifecycleHost & Parameters<typeof getChatSessionProjection>[0] {
  return host.chatMessages !== undefined;
}

// After a terminal chat event clears local run state, a racing sessions.list
// refresh can still carry a stale "active" row for the session we just
// finished, which would drive the composer back to in-progress. Re-apply
// terminal to that row — but only while its active-run identity exactly
// matches the locally completed run. Keep that identity tombstone until the
// Gateway reports terminal state or a different run, because poll lag has no
// safe time bound.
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
    // A disconnected or incomplete session result proves nothing about the
    // run. Retain the identity so reconnect cannot revive the completed run.
    return false;
  }
  if (!isSessionRunStateActive(row)) {
    // This may be our own shared terminal projection rather than a Gateway
    // publication. Retain the identity so a duplicate stale event cannot
    // revive the completed run.
    return false;
  }
  // Browser and Gateway clocks can differ. Only an exact active-run identity
  // proves this row still describes the locally completed run.
  if (
    recent.runId == null ||
    row.activeRunIds?.length !== 1 ||
    row.activeRunIds[0] !== recent.runId
  ) {
    host.lastLocalTerminalReconcile = null;
    // Canonical run replacement retires the old pin even when this pane is
    // hidden and no render or history read will publish its residency again.
    if (isChatHistoryOwner(host)) {
      publishChatSessionProjection(host, getChatSessionProjection(host));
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
  // Both session subscriptions and direct event reconciliation can republish
  // canonical rows after the local terminal projection; guard both paths.
  const canReconcile =
    host.lastLocalTerminalReconcile != null && !host.chatRunId && host.chatStream == null;
  return canReconcile && reconcileChatRunFromCurrentSessionRow(host, { publishRunStatus: false });
}

export function reconcileChatRunFromSessionRow(
  host: RunLifecycleHost,
  row: GatewaySessionRow,
  options: {
    publishRunStatus?: boolean;
    // Null marks history with no usable run observation.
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
  if (runId && row.lastRunId !== runId && (row.lastRunId || options.historyRun !== undefined)) {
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
    // A fresh idle read can retire custody without identifying this run's outcome.
    // An identity-less response still cannot retire a run that began after issuance.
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
    // Session publication can beat (or replace) chat.error. Show its diagnostic
    // before retiring the run, without freezing the bounded row summary into the
    // terminal reducer: a later live/history diagnostic can contain more detail.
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
  reconcileChatRunLifecycle(host, {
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
    // Shared rows can finish this run before its persisted reply event arrives.
    armLocalTerminalReconcile: Boolean(host.chatRunId && row.lastRunId === host.chatRunId),
  });
  return true;
}
