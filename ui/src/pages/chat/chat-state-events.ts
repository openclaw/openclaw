import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { sameTranscriptIdentity } from "../../../../packages/gateway-client/src/session-projection-message-identity.js";
import type { GatewayEventFrame } from "../../api/gateway.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { readSessionChangedEvent } from "../../lib/sessions/reconcile.ts";
import {
  areUiSessionKeysEquivalent,
  isUiGlobalSessionKey,
  uiConversationMatches,
  resolveUiGlobalAliasAgentId,
  resolveUiSelectedGlobalAgentId,
} from "../../lib/sessions/session-key.ts";
import type { SessionChangedRowResult } from "../../lib/sessions/session-row-reconcile.ts";
import { selectedGlobalEventAgentId } from "./chat-agent-id.ts";
import { invalidateChatBranches, refreshChatBranches } from "./chat-history-branches.ts";
import {
  chatHistoryRequests,
  getAcceptedChatHistorySession,
  getAcceptedPaneHistory,
  getChatHistoryLoadState,
  invalidateChatInputHistory,
} from "./chat-history-state.ts";
import { projectedPrompts, receivedTails, submittedChatLeaves } from "./chat-history-stream.ts";
import { loadChatHistory } from "./chat-history.ts";
import {
  dispatchChatLiveEvent,
  isChatLiveEvent,
  retirePendingChatLiveEvents,
} from "./chat-live-events.ts";
import { getChatPendingInputs, readChatInputRunIds } from "./chat-pending-inputs.ts";
import { retirePullRequestRefreshes } from "./chat-pull-request-refresh.ts";
import { clearPendingQueueItemsForRun } from "./chat-queue.ts";
import { clearRetainedReconnectReply } from "./chat-reconnect-reply.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import { flushChatQueueForEvent, resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import { setSelectedChatSessionArchived } from "./chat-session-archive.ts";
import { refreshCurrentChatSessionList } from "./chat-session.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { applyChatModelCatalogSnapshot } from "./chat-state-refresh.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";
import { retireSessionWorkspaceCheckout } from "./components/chat-session-workspace.ts";
import {
  advanceProjectedInputLeaf,
  getChatRunOwner,
  pendingHistoryReads,
  readChatSessionProjectionScope,
  reduceChatSessionProjection,
  retireChatSubmissionDisplay,
} from "./history-merge.ts";
import {
  reconcileChatRunFromCurrentSessionRow,
  reconcileChatRunFromSessionRow,
  reconcileChatRunAfterSessionStatePublication,
} from "./run-lifecycle.ts";
import { applySessionApprovalEvent } from "./session-approval-projection.ts";
import { applySessionMessagePayload } from "./session-message-apply.ts";
import { readChatHistoryCursor } from "./session-message-cache.ts";
import { persistedSteerTargetRunId } from "./stream-causal-boundary.ts";
import { rememberAuthoritativeTerminal } from "./terminal-message-identity.ts";

const BRANCH_TOPOLOGY_REASONS = new Set(["rewind", "branch-switch", "fork", "reset", "new"]);
const PENDING_INPUT_REASONS = new Set([
  "send",
  "abort",
  "agent.run.started",
  "agent.input.queued",
  "agent.input.steering",
  "agent.input.queue-status",
  "agent.input.settled",
]);
type ChatPanePresentation = () => boolean;

function refreshChatEventHistory(
  state: ChatPageHost,
  presented: boolean,
  supersedeInFlight?: true | "append",
  reconcileBeforeSend = true,
): void {
  void loadChatHistory(state, {
    deferBranches: !presented,
    supersedeInFlight,
    reconcileBeforeSend,
  });
}

export function reconcileChatRunAfterSessionPublication(
  state: ChatPageHost,
  presented: boolean,
): boolean {
  const runId = state.chatRunId;
  const reconciled = reconcileChatRunAfterSessionStatePublication(state);
  if (runId && reconciled) {
    refreshChatEventHistory(state, presented, true);
  }
  return reconciled;
}

function globalSessionEventMatchesChat(
  state: ChatPageHost,
  event: NonNullable<ReturnType<typeof readSessionChangedEvent>>,
): boolean {
  if (!isUiGlobalSessionKey(event.key)) {
    return true;
  }
  const selectedAgentId = isUiGlobalSessionKey(state.sessionKey)
    ? resolveUiSelectedGlobalAgentId(state)
    : resolveUiGlobalAliasAgentId(state, state.sessionKey);
  return selectedAgentId
    ? selectedGlobalEventAgentId(state, event.agentId) === selectedAgentId
    : true;
}

function finishSessionMessageRunReconcile(
  state: ChatPageHost,
  sessionKey: string,
  runId: string | null,
  row: SessionChangedRowResult["row"] | undefined,
  presentation: ChatPanePresentation,
): boolean {
  const cleared = row
    ? reconcileChatRunFromSessionRow(state, row, { publishRunStatus: true })
    : reconcileChatRunFromCurrentSessionRow(state, { publishRunStatus: true });
  const session = row ?? selectedChatSessionRow(state);
  const needsRunObservation = Boolean(
    state.chatRunId && session?.hasActiveRun === false && !isSessionRunStateActive(session),
  );
  if (!cleared && !needsRunObservation) {
    return false;
  }
  if (cleared) {
    clearPendingQueueItemsForRun(state, runId ?? undefined);
  }
  void loadChatHistory(state, {
    deferBranches: !presentation(),
    supersedeInFlight: needsRunObservation,
    reconcileBeforeSend: true,
  })
    .finally(() => {
      if (!areUiSessionKeysEquivalent(state.sessionKey, sessionKey)) {
        return;
      }
      void flushChatQueueForEvent(state);
    })
    .catch(() => undefined);
  return true;
}

function reconcileProjectedInput(
  state: ChatPageHost,
  event: NonNullable<ReturnType<typeof readSessionChangedEvent>>,
  incoming?: NonNullable<ReturnType<typeof readSessionMessageIdentity>>,
  previous?: ReturnType<typeof readSessionMessageIdentity>,
): boolean {
  const [item, other] = state.chatQueue;
  const first = !state.chatRunId && item?.sendState === "sending" && item.sendAttempts === 1;
  const queued = item?.queueMode || item?.waitingForInjection;
  const special = item?.offlineTarget || item?.intent || item?.localCommandName;
  const runId = state.chatRunId ?? (state.chatSending && !other && item?.sendRunId);
  if (
    !runId ||
    event.hasActiveRun !== true ||
    event.activeRunIds?.length !== 1 ||
    event.activeRunIds[0] !== runId ||
    (event.runId && event.runId !== runId) ||
    (event.clientRunId && event.clientRunId !== runId) ||
    state.pendingSessionMessageReloadSessionKey !== event.key ||
    (item && !(first && !queued && !special && item.sessionId === event.sessionId))
  ) {
    return false;
  }
  const load = getChatHistoryLoadState(state);
  const accepted = getAcceptedChatHistorySession(state);
  const pending = getChatPendingInputs(state);
  if (
    load.phase !== "committed" ||
    !load.deltaCursor ||
    readChatHistoryCursor(state) !== load.deltaCursor ||
    !accepted ||
    accepted.sessionId !== event.sessionId ||
    !pending ||
    pending.ownOnly ||
    pending.request ||
    pending.error ||
    pending.page.total ||
    pending.queuedCount ||
    pending.before !== undefined ||
    readChatInputRunIds(state).some((id) => id !== item?.sendRunId)
  ) {
    return false;
  }
  const tail = state.chatMessages.at(-1);
  const input = readSessionMessageIdentity(tail);
  if (
    input?.role !== "user" ||
    !input.id ||
    !input.sequence ||
    input.isImported ||
    input.runId !== runId ||
    input.idempotencyKey !== runId + ":user" ||
    persistedSteerTargetRunId(tail) ||
    (incoming &&
      (incoming.id !== input.id ||
        incoming.sequence !== input.sequence ||
        incoming.idempotencyKey !== input.idempotencyKey ||
        incoming.runId !== runId ||
        incoming.isImported))
  ) {
    return false;
  }
  if (state.chatDisplayedLeafEntryId === input.id) {
    return true;
  }
  const submitted = item && submittedChatLeaves.get(item)?.(accepted.activeLeafEntryId);
  const saved = submitted ? readSessionMessageIdentity(receivedTails.get(accepted)) : null;
  const adjacent = saved?.sequence === input.sequence - 1 && previous?.sequence === saved.sequence;
  const anchor = adjacent && !saved.isImported && sameTranscriptIdentity(saved, previous);
  return Boolean(
    incoming &&
    accepted.activeLeafEntryId === state.chatDisplayedLeafEntryId &&
    advanceProjectedInputLeaf(state, input.id, undefined, anchor ? saved.id : undefined),
  );
}

function handleSessionMessageEvent(
  state: ChatPageHost,
  payload: unknown,
  presentation: ChatPanePresentation,
  result: SessionChangedRowResult,
) {
  const event = readSessionChangedEvent(payload);
  if (!event || !globalSessionEventMatchesChat(state, event)) {
    return false;
  }
  const matchesChat = uiConversationMatches(
    state,
    state.sessionKey,
    event.key,
    event.agentId ?? undefined,
  );
  const message = readSessionMessageIdentity(asNullableRecord(payload)?.message);
  const load = matchesChat ? getChatHistoryLoadState(state) : undefined;
  const previous = matchesChat ? readSessionMessageIdentity(state.chatMessages.at(-1)) : null;
  const previousSequence =
    (load?.phase === "in-flight" ? load.idleAppendSequence : undefined) ??
    (previous?.id && previous.id === state.chatDisplayedLeafEntryId
      ? previous.sequence
      : undefined);
  const idleAppend = Boolean(
    event.hasActiveRun === false &&
    !state.chatRunId &&
    previousSequence &&
    message?.id &&
    !message.isImported &&
    message.sequence === previousSequence + 1 &&
    !message.runId &&
    !event.runId &&
    !event.clientRunId &&
    event.sessionId &&
    event.sessionId === state.currentSessionId,
  );
  if (matchesChat) {
    invalidateChatBranches(state);
    if (load?.phase === "in-flight") {
      refreshChatEventHistory(state, presentation(), "append", !idleAppend);
    }
    applySessionMessagePayload(state, payload, event.hasActiveRun ?? undefined, {
      kind: "live",
      activeRunId: state.chatRunId,
    });
  }
  if (matchesChat && event.archived !== null) {
    setSelectedChatSessionArchived(state, event.archived);
  }
  const runIdBeforeApply = state.chatRunId;
  rememberAuthoritativeTerminal({ event, host: state, matchesChat, payload, runIdBeforeApply });
  if (result.applied) {
    if (
      matchesChat &&
      result.row?.lastRunId &&
      result.row.hasActiveRun === false &&
      !isSessionRunStateActive(result.row)
    ) {
      retirePendingChatLiveEvents(state, result.row.lastRunId);
    }
    reconcileChatRunAfterSessionPublication(state, presentation());
  }
  if (runIdBeforeApply && matchesChat) {
    const runId = event.clientRunId ?? event.runId ?? runIdBeforeApply;
    state.pendingSessionMessageReloadSessionKey = event.key;
    if (event.hasActiveRun === true) {
      if (message?.role === "user" && !reconcileProjectedInput(state, event, message)) {
        refreshChatEventHistory(state, presentation(), true);
      }
      return true;
    }
    if (finishSessionMessageRunReconcile(state, event.key, runId, result.row, presentation)) {
      state.pendingSessionMessageReloadSessionKey = null;
      return true;
    }
    void refreshCurrentChatSessionList(state).then(() => {
      if (!state.pendingSessionMessageReloadSessionKey || state.chatRunId !== runIdBeforeApply) {
        return;
      }
      if (
        finishSessionMessageRunReconcile(
          state,
          state.pendingSessionMessageReloadSessionKey,
          runId,
          undefined,
          presentation,
        )
      ) {
        state.pendingSessionMessageReloadSessionKey = null;
      }
    });
    return true;
  }
  if (matchesChat) {
    const item = message?.role === "user" && state.chatQueue[0];
    state.pendingSessionMessageReloadSessionKey = item ? event.key : null;
    if (item && load && reconcileProjectedInput(state, event, message, previous)) {
      const prompt = state.chatMessages.at(-1);
      const current = () =>
        getChatHistoryLoadState(state) !== load ||
        (state.chatMessages.includes(prompt) &&
          state.chatDisplayedLeafEntryId === message.id &&
          getAcceptedChatHistorySession(state)?.sessionId === item.sessionId);
      const saved = { item: { ...item, sendState: "waiting-reconnect" as const }, current };
      projectedPrompts.set(load, saved).set(item, saved);
      return true;
    }
    state.pendingSessionMessageReloadSessionKey = null;
    refreshChatEventHistory(state, presentation(), undefined, !idleAppend);
    if (idleAppend && message?.sequence) {
      const current = getChatHistoryLoadState(state);
      if (current.phase === "in-flight") {
        current.idleAppendSequence = message.sequence;
      }
    }
  }
  return matchesChat;
}

function deferActiveReplyHistory(
  state: ChatPageHost,
  event: NonNullable<ReturnType<typeof readSessionChangedEvent>>,
): boolean {
  if (event.reason !== "send" && event.reason !== "agent.run.started") {
    return false;
  }
  const placement = selectedChatSessionRow(state)?.placement;
  if (
    placement &&
    (["requested", "provisioning", "syncing", "starting"].includes(placement.state) ||
      ("workspaceResultReconciling" in placement && placement.workspaceResultReconciling))
  ) {
    return false;
  }
  const history = getAcceptedPaneHistory(state);
  const runId =
    state.chatRunId ??
    (state.chatSending &&
      state.chatQueue.find(
        (item) => item.sendState === "sending" && !item.queueMode && !item.waitingForInjection,
      )?.sendRunId);
  if (
    !runId ||
    (state.chatRunId && getChatRunOwner(state) !== runId) ||
    !state.connected ||
    !history ||
    history.sessionId !== state.currentSessionId ||
    (event.sessionId && event.sessionId !== history.sessionId) ||
    event.hasActiveRun === false ||
    (event.clientRunId && event.clientRunId !== runId) ||
    (event.runId && event.runId !== runId) ||
    event.activeRunIds?.some((id) => id !== runId)
  ) {
    return false;
  }
  history.deferredReply = { runId, version: chatHistoryRequests(state).historyVersion };
  return true;
}

function handleSessionsChangedEvent(
  state: ChatPageHost,
  payload: unknown,
  presentation: ChatPanePresentation,
  result: SessionChangedRowResult,
) {
  const presented = presentation();
  const runIdBeforeApply = state.chatRunId;
  const event = readSessionChangedEvent(payload);
  const matchesChat = Boolean(
    event &&
    globalSessionEventMatchesChat(state, event) &&
    uiConversationMatches(state, state.sessionKey, event.key, event.agentId ?? undefined),
  );
  const source = asNullableRecord(payload);
  const sharingRole = selectedChatSessionRow(state)?.sharingRole;
  if (
    source?.reason === "sharing" &&
    (sharingRole === "member" || sharingRole === "viewer") &&
    (matchesChat || !source.sessionKey)
  ) {
    refreshChatEventHistory(state, presented, true);
  }
  const resetsSession = source?.reason === "reset" || source?.phase === "reset";
  const resetsSelectedSession = matchesChat && resetsSession;
  if (matchesChat && (resetsSession || source?.reason === "new")) {
    const initial = state.chatSubmissions?.readInitial(state.sessionKey, state.client ?? null);
    if (initial) {
      retireChatSubmissionDisplay(state, new Set([initial.pendingRunId]));
    }
  }
  const changesBranchTopology =
    matchesChat && typeof source?.reason === "string" && BRANCH_TOPOLOGY_REASONS.has(source.reason);
  if (resetsSelectedSession || changesBranchTopology) {
    clearRetainedReconnectReply(state);
    invalidateChatInputHistory(state, source?.reason !== "fork");
    retirePendingChatLiveEvents(state);
    retirePullRequestRefreshes(state);
  }
  if (matchesChat && source?.reason === "project") {
    retireSessionWorkspaceCheckout(state);
  }
  if (resetsSelectedSession) {
    const scope = readChatSessionProjectionScope(state, { agentId: resolveChatAgentId(state) });
    reduceChatSessionProjection(state, { type: "sessionReset" }, { scope });
  }
  if (changesBranchTopology) {
    invalidateChatBranches(state);
    state.chatBranches = [];
    retireSessionWorkspaceCheckout(state);
    if (presented) {
      void refreshChatBranches(state);
    }
  }
  if (event && matchesChat && event.archived !== null) {
    setSelectedChatSessionArchived(state, event.archived);
  }
  if (result.applied) {
    if (
      matchesChat &&
      result.row?.lastRunId &&
      result.row.hasActiveRun === false &&
      !isSessionRunStateActive(result.row)
    ) {
      retirePendingChatLiveEvents(state, result.row.lastRunId);
    }
    reconcileChatRunAfterSessionPublication(state, presentation());
  }
  if (resetsSelectedSession || changesBranchTopology) {
    refreshChatEventHistory(state, presented, true);
  }
  if (resetsSelectedSession) {
    return true;
  }
  if (matchesChat && source?.reason === "compact") {
    refreshChatEventHistory(state, presented);
    return true;
  }
  if (
    matchesChat &&
    source?.phase === "message" &&
    source.message === undefined &&
    source.messageId === undefined &&
    source.messageSeq === undefined
  ) {
    invalidateChatBranches(state);
    refreshChatEventHistory(state, presented, true);
    return true;
  }
  const load = matchesChat && pendingHistoryReads.has(state) && getChatHistoryLoadState(state);
  const id = load && load.phase === "in-flight" && load.refresh?.completedRun?.();
  const idle = id && event?.hasActiveRun === false && !event.activeRunIds?.length;
  const own = idle && event.status === "done" && event.sessionId === state.currentSessionId;
  const same = own && (event.clientRunId ?? event.runId) === id && (event.runId ?? id) === id;
  const settled = same && asNullableRecord(source?.session)?.lastRunId === id;
  if (
    matchesChat &&
    typeof source?.reason === "string" &&
    !(source.reason === "agent.input.settled" && settled) &&
    PENDING_INPUT_REASONS.has(source.reason) &&
    !(source.reason === "abort" && runIdBeforeApply && !state.chatRunId) &&
    !(source.reason === "agent.run.started" && event && reconcileProjectedInput(state, event)) &&
    !(event && deferActiveReplyHistory(state, event))
  ) {
    refreshChatEventHistory(state, presented, true);
  }
  if (result.applied && event && runIdBeforeApply && matchesChat) {
    finishSessionMessageRunReconcile(
      state,
      event.key,
      event.clientRunId ?? event.runId ?? runIdBeforeApply,
      result.row,
      presentation,
    );
  }
  return matchesChat;
}

export function handlePageGatewayEvent(
  state: ChatPageHost,
  event: GatewayEventFrame,
  isPresented: ChatPanePresentation = () => true,
  sessionResult: SessionChangedRowResult = { applied: false },
): void {
  if (isChatLiveEvent(event)) {
    dispatchChatLiveEvent(state, event, isPresented);
    return;
  }
  chatRunPresentation(state).batch(
    () => {
      if (event.event === "models.snapshot") {
        applyChatModelCatalogSnapshot(state);
        return;
      }
      if (event.event === "session.approval") {
        if (applySessionApprovalEvent(state, event.payload, resolveChatAgentId(state))) {
          chatRunPresentation(state).publish();
        }
        return;
      }
      if (event.event === "session.message" || event.event === "sessions.changed") {
        const handle =
          event.event === "session.message"
            ? handleSessionMessageEvent
            : handleSessionsChangedEvent;
        const scopedChange = handle(state, event.payload, isPresented, sessionResult);
        void resumeStoredChatOutboxes(state, event);
        if (scopedChange) {
          chatRunPresentation(state).publish("animation-frame");
        }
      }
    },
    event.event === "session.message" || event.event === "sessions.changed"
      ? "animation-frame"
      : "immediate",
  );
}
