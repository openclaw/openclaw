import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatMessageGetResult } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import {
  readAssistantSpokenResponse,
  readAssistantSpokenResponseOrder,
  shouldUpdateSpokenResponse,
} from "../../../../src/shared/assistant-display-content.ts";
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
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { invalidateChatBranches, refreshChatBranches } from "./chat-history-branches.ts";
import { commitCurrentChatHistorySnapshot } from "./chat-history-snapshot.ts";
import {
  getAcceptedChatHistorySession,
  getChatHistoryLoadState,
  invalidateChatInputHistory,
  matchesChatHistoryTarget,
} from "./chat-history-state.ts";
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
  publishChatSessionProjectionMessages,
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
import { readChatHistoryCursor, setChatHistoryCursor } from "./session-message-cache.ts";
import { persistedSteerTargetRunId } from "./stream-causal-boundary.ts";
import { rememberAuthoritativeTerminal } from "./terminal-message-identity.ts";

const BRANCH_TOPOLOGY_REASONS = new Set(["rewind", "branch-switch", "fork", "reset", "new"]);
const PENDING_INPUT_REASONS = new Set([
  "send",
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
): boolean {
  const runId = state.chatRunId;
  if (
    !runId ||
    event.hasActiveRun !== true ||
    event.activeRunIds?.length !== 1 ||
    event.activeRunIds[0] !== runId ||
    (event.runId && event.runId !== runId) ||
    (event.clientRunId && event.clientRunId !== runId) ||
    state.pendingSessionMessageReloadSessionKey !== event.key ||
    state.chatQueue.length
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
    readChatInputRunIds(state).length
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
  return Boolean(
    incoming &&
    accepted.activeLeafEntryId === state.chatDisplayedLeafEntryId &&
    advanceProjectedInputLeaf(state, input.id),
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

async function refreshSpokenResponse(
  state: ChatPageHost,
  messageId: string,
  presented: boolean,
): Promise<void> {
  const { client, sessionKey, currentSessionId: sessionId } = state;
  const agentId = resolveChatAgentId(state);
  const matches = (message: unknown) => readSessionMessageIdentity(message)?.id === messageId;
  // The reply may be many pages behind the append cursor. Keep the loaded window intact.
  if (client && state.connected && sessionId && state.chatMessages.some(matches)) {
    const ownsConnection = captureChatConnectionOwner(state);
    const history = getChatHistoryLoadState(state);
    const result = await client
      .request<ChatMessageGetResult>("chat.message.get", {
        sessionKey,
        agentId,
        sessionId,
        messageId,
        // Only metadata is needed. Reserve the full written answer for Review.
        maxChars: 1,
      })
      .catch(() => undefined);
    // Let an older history snapshot publish its messages and cursor before patching the reply.
    if (history.phase === "in-flight") {
      await history.promise;
    }
    if (
      !ownsConnection() ||
      !matchesChatHistoryTarget(state, sessionKey, agentId) ||
      state.currentSessionId !== sessionId
    ) {
      return;
    }
    const index = state.chatMessages.findIndex(matches);
    const current = asNullableRecord(state.chatMessages[index]);
    const message = result?.ok && matches(result.message) ? result.message : undefined;
    const spokenResponse = readAssistantSpokenResponse(message);
    if (current?.role === "assistant" && spokenResponse) {
      const spokenResponseOrder = readAssistantSpokenResponseOrder(message);
      if (
        !shouldUpdateSpokenResponse(
          readAssistantSpokenResponse(current),
          spokenResponse,
          readAssistantSpokenResponseOrder(current),
          spokenResponseOrder,
        )
      ) {
        return;
      }
      // Keep the current history preview and its display-cap marker together.
      const updated = {
        ...current,
        __openclaw: {
          ...asNullableRecord(current["__openclaw"]),
          spokenResponse,
          ...(spokenResponseOrder ? { spokenResponseOrder } : {}),
        },
      };
      publishChatSessionProjectionMessages(state, state.chatMessages.with(index, updated));
      commitCurrentChatHistorySnapshot(state);
      return;
    }
  }
  setChatHistoryCursor(state, undefined);
  refreshChatEventHistory(state, presented, true);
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
    source.messageSeq === undefined &&
    (source.messageId === undefined || source.reason === "message.refresh")
  ) {
    invalidateChatBranches(state);
    if (source.reason === "message.refresh" && typeof source.messageId === "string") {
      void refreshSpokenResponse(state, source.messageId, presented);
      return true;
    }
    refreshChatEventHistory(state, presented, true);
    return true;
  }
  if (
    matchesChat &&
    typeof source?.reason === "string" &&
    PENDING_INPUT_REASONS.has(source.reason) &&
    !(source.reason === "agent.run.started" && event && reconcileProjectedInput(state, event))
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
