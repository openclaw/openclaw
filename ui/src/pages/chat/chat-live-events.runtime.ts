import { readSessionProjectionFinalMessageIdentity } from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionObserverDigest } from "../../../../packages/gateway-protocol/src/schema/sessions.js";
import { resolveAgentRunLifecycleTerminalFacts } from "../../../../packages/normalization-core/src/agent-run-terminal-outcome.js";
import { BOUNDED_CONTEXT_NOTICE } from "../../../../src/context-engine/transcript-byte-limit.js";
import { pruneMapToMaxSize } from "../../../../src/infra/map-size.ts";
import { projectAssistantDisplayContent } from "../../../../src/shared/assistant-display-content.js";
import { getOrCreateWeakOwnerMap } from "../../../../src/shared/weak-owner-map.js";
import type { GatewayEventFrame } from "../../api/gateway.ts";
import { isAssistantHeartbeatAckForDisplay } from "../../lib/chat/heartbeat-display.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { isHiddenAssistantStreamText } from "../../lib/chat/message-visibility.ts";
import { pickFreshestObserverDigest } from "../../lib/observer-digest.ts";
import {
  areUiSessionKeysEquivalent,
  isUiGlobalSessionKey,
  uiConversationMatches,
  resolveStoredUiConversationIdentity,
} from "../../lib/sessions/session-key.ts";
import { selectedGlobalEventAgentId } from "./chat-agent-id.ts";
import {
  handleChatGatewayEvent,
  readInjectedChatMessageId,
  type ChatEventPayload,
} from "./chat-gateway.ts";
import { localTurn } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { chatOutboxPaneBinding } from "./chat-outbox-owner.ts";
import {
  pullRequestLinksIn,
  refreshPullRequestsForFinalReply,
  refreshPullRequestsForStreamedLinks,
} from "./chat-pull-request-refresh.ts";
import { clearPendingQueueItemsForRun } from "./chat-queue.ts";
import { readRetainedReconnectReply, retainSilentReconnectReply } from "./chat-reconnect-reply.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import { resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import {
  retireDeliveredQueuedUserTurn,
  reportChatQueueStorageFailure,
  chatQueueVerificationError,
} from "./chat-send-support.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { refreshChatModelAuthStatus } from "./chat-state-refresh.ts";
import { selectedChatSessionRow } from "./chat-state-route.ts";
import {
  refreshSessionWorkspace,
  retireSessionWorkspaceCheckout,
} from "./components/chat-session-workspace.ts";
import { getChatSessionProjection, readChatSessionProjectionScope } from "./history-merge.ts";
import { captureOutboxPayloadOwner } from "./outbox-payloads.ts";
import { isSidebarSlotVisible } from "./sidebar-layout.ts";
import type { AgentEventPayload } from "./tool-stream-contract.ts";
import { publishGuardianNotice } from "./tool-stream-state.ts";
import { handleSessionOperationEvent } from "./tool-stream-status.ts";
import { handleAgentEvent } from "./tool-stream.ts";

type ChatPanePresentation = () => boolean;
type ChatFailureFeedback = Pick<ChatEventPayload, "errorKind" | "errorDetail" | "stopReason">;
const MAX_REMEMBERED_TERMINAL_RECOVERY_CLAIMS = 64;
function hasPendingSessionMessageReload(state: ChatPageHost, payload?: ChatEventPayload) {
  const pending = state.pendingSessionMessageReloadSessionKey;
  const key = payload?.sessionKey?.trim();
  return (
    pending &&
    key &&
    !state.chatRunId &&
    areUiSessionKeysEquivalent(pending, key) &&
    areUiSessionKeysEquivalent(key, state.sessionKey)
  );
}

const terminalRecoveryClaimsByPane = new WeakMap<object, Map<string, true>>();

function claimTerminalRecovery(state: ChatPageHost, runId: string): boolean {
  const claims = getOrCreateWeakOwnerMap(terminalRecoveryClaimsByPane, state);
  if (claims.has(runId)) {
    return false;
  }
  claims.set(runId, true);
  pruneMapToMaxSize(claims, MAX_REMEMBERED_TERMINAL_RECOVERY_CLAIMS);
  return true;
}

function finalAssistantReplyHasPullRequestLink(
  state: ChatPageHost,
  payload: ChatEventPayload,
): boolean {
  const finalText = extractText(payload.message);
  const streamTexts =
    typeof payload.runId === "string" && payload.runId === state.chatRunId
      ? [state.chatStream, ...(state.chatStreamSegments ?? []).map((segment) => segment.text)]
      : [];
  const isVisible = (text: string | null | undefined) =>
    typeof text === "string" && text.trim().length > 0 && !isHiddenAssistantStreamText(text);
  return (
    ((isVisible(finalText) && !isAssistantHeartbeatAckForDisplay(payload.message)) ||
      streamTexts.some(isVisible)) &&
    [finalText, ...streamTexts].some((text) => pullRequestLinksIn(text).length > 0)
  );
}

function storedEventScope(state: ChatPageHost, sessionKey: string, agentId?: string) {
  return resolveStoredUiConversationIdentity(
    state,
    sessionKey,
    isUiGlobalSessionKey(sessionKey) ? selectedGlobalEventAgentId(state, agentId ?? null) : agentId,
  );
}

function observerDigestMatchesAuthoritativeRun(
  state: ChatPageHost,
  digest: SessionObserverDigest,
): boolean {
  if (state.chatRunId) {
    return digest.runId === state.chatRunId;
  }
  const session = selectedChatSessionRow(state);
  return Boolean(
    session?.hasActiveRun && digest.runId && session.activeRunIds?.includes(digest.runId),
  );
}

export function handleChatLiveEvent(
  state: ChatPageHost,
  event: GatewayEventFrame,
  isPresented: ChatPanePresentation = () => true,
): void {
  const frameBatched =
    event.event === "agent" ||
    event.event === "session.tool" ||
    event.event === "session.operation" ||
    (event.event === "chat" && asNullableRecord(event.payload)?.state === "delta");
  const presentation = chatRunPresentation(state);
  presentation.batch(
    () => {
      const previousStream = state.chatStream;
      applyPageGatewayEvent(state, event, isPresented);
      if (!previousStream && state.chatStream) {
        presentation.publish("immediate", false);
      }
    },
    frameBatched ? "animation-frame" : "immediate",
  );
}

function separateBoundedNotice(state: ChatPageHost, payload: ChatEventPayload): ChatEventPayload {
  const raw = asNullableRecord(payload.message);
  const message = raw && projectAssistantDisplayContent(raw);
  if (!payload.runId || message?.role !== "assistant" || !Array.isArray(message.content)) {
    return payload;
  }
  const isBoundedNotice = (part: unknown) => {
    const block = asNullableRecord(part);
    return (
      block?.openclawStatusNotice === true &&
      block.type === "text" &&
      block.text === BOUNDED_CONTEXT_NOTICE
    );
  };
  if (!message.content.some(isBoundedNotice)) {
    return payload;
  }
  const content = message.content.filter((part: unknown) => !isBoundedNotice(part));
  const key = `system:${payload.runId}:context_bounded`;
  if (!state.guardianNotices?.some((notice) => notice.key === key && notice.source === "webchat")) {
    publishGuardianNotice(state, {
      key,
      runId: payload.runId,
      timestamp: typeof message.timestamp === "number" ? message.timestamp : Date.now(),
      kind: "warning",
      source: "webchat",
      message: BOUNDED_CONTEXT_NOTICE,
    });
  }
  if (state.chatRunId === payload.runId && state.chatStream === BOUNDED_CONTEXT_NOTICE) {
    state.chatStream = null;
  }
  return {
    ...payload,
    message: content.length ? { ...message, content, text: undefined } : undefined,
  };
}

function applyPageGatewayEvent(
  state: ChatPageHost,
  event: GatewayEventFrame,
  isPresented: ChatPanePresentation,
): void {
  const local = localTurn(state);
  const { runId: eventRun, stream, isHeartbeat } = asNullableRecord(event.payload) ?? {};
  const tracked = local && eventRun === local.runId && !isHeartbeat && stream !== "heartbeat";
  if (event.event === "chat") {
    // SAFETY: Gateway chat payload; its reducer checks run/session identity and normalizes content.
    const incoming = event.payload as ChatEventPayload | undefined;
    const terminalPayload =
      incoming &&
      (incoming.state === "final" || incoming.state === "aborted" || incoming.state === "error")
        ? incoming
        : undefined;
    const apply = (resumeOutbox = true) =>
      chatRunPresentation(state).batch(
        () => {
          const sessionMatches = Boolean(
            incoming &&
            uiConversationMatches(state, state.sessionKey, incoming.sessionKey, incoming.agentId),
          );
          if (tracked && sessionMatches && !isAssistantHeartbeatAckForDisplay(incoming?.message)) {
            const at = performance.now();
            local.activity = { at, outputAt: at };
          }
          const payload =
            incoming?.state === "final" && sessionMatches
              ? separateBoundedNotice(state, incoming)
              : incoming;
          const matchingRunId =
            sessionMatches &&
            typeof payload?.runId === "string" &&
            (!state.chatRunId || state.chatRunId === payload.runId)
              ? payload.runId
              : undefined;
          const recoveryRunId =
            payload?.state === "error" || payload?.state === "final" ? matchingRunId : undefined;
          const recoveryScope = recoveryRunId ? readChatSessionProjectionScope(state) : null;
          if (
            payload?.state === "delta" &&
            matchingRunId !== undefined &&
            state.observerDigest &&
            state.observerDigest.runId !== matchingRunId
          ) {
            state.observerDigest = null;
          }
          if (
            payload?.state === "delta" &&
            typeof payload.deltaText === "string" &&
            sessionMatches
          ) {
            refreshPullRequestsForStreamedLinks(state, payload.runId, payload.deltaText);
          }
          const shouldRefreshPullRequests =
            sessionMatches &&
            payload?.state === "final" &&
            finalAssistantReplyHasPullRequestLink(state, payload);
          const activeRunId = state.chatRunId;
          const priorFinals =
            recoveryRunId && recoveryScope && activeRunId === recoveryRunId
              ? getChatSessionProjection(state, recoveryScope).runs[recoveryRunId]
                  ?.acceptedFinalMessageIdentities
              : undefined;
          if (handleChatGatewayEvent(state, payload, event.seq) === "injected") {
            chatRunPresentation(state).publish();
            return;
          }
          if (terminalPayload && sessionMatches) {
            clearPendingQueueItemsForRun(state, terminalPayload.runId);
            void refreshChatModelAuthStatus(state, terminalPayload.runId);
          }
          if (shouldRefreshPullRequests && payload) {
            refreshPullRequestsForFinalReply(state, payload.runId, payload.message);
          }
          let shouldRecoverMissingTerminal = false;
          let completedRunId: string | undefined;
          if (recoveryRunId && recoveryScope) {
            const run = getChatSessionProjection(state, recoveryScope).runs[recoveryRunId];
            if (payload?.state === "error") {
              shouldRecoverMissingTerminal =
                !payload.suppressErrorNotice &&
                (run?.status === "error" || run?.status === "timeout");
            } else if (run?.status === "completed") {
              const message = asNullableRecord(payload?.message);
              const display = message && projectAssistantDisplayContent(message);
              const finals = run.acceptedFinalMessageIdentities;
              if (activeRunId === recoveryRunId && finals?.length && finals !== priorFinals) {
                completedRunId = recoveryRunId;
              }
              shouldRecoverMissingTerminal = !display
                ? payload === incoming || !finals?.length
                : !(display === run.message && finals?.length) &&
                  !readSessionProjectionFinalMessageIdentity(display);
            }
          }
          const recoverMissing =
            shouldRecoverMissingTerminal &&
            recoveryRunId &&
            claimTerminalRecovery(state, recoveryRunId);
          const ended = local?.acked && local.runId === matchingRunId && !state.chatRunId;
          const refresh = recoverMissing || hasPendingSessionMessageReload(state, payload);
          if ((refresh || (ended && local.deferred)) && !localTurn(state, true)) {
            state.pendingSessionMessageReloadSessionKey = null;
            const deferBranches = !isPresented();
            const { currentSessionId, chatRunLifecycleGeneration } = state;
            void loadChatHistory(state, {
              deferBranches,
              deferredRunId: ended ? local.runId : undefined,
              reconcileBeforeSend: true,
              supersedeInFlight: Boolean(recoverMissing || completedRunId),
              completedRun: completedRunId
                ? () =>
                    state.currentSessionId === currentSessionId &&
                    state.chatRunLifecycleGeneration === chatRunLifecycleGeneration
                      ? completedRunId
                      : undefined
                : undefined,
            });
          }
          if (terminalPayload) {
            if (resumeOutbox) {
              void resumeStoredChatOutboxes(state, event);
            }
            if (sessionMatches) {
              if (isPresented()) {
                refreshSessionWorkspace(
                  state,
                  isSidebarSlotVisible(state.sidebarLayout, "workspace"),
                );
              } else {
                retireSessionWorkspaceCheckout(state);
              }
            }
          }
          if (sessionMatches) {
            chatRunPresentation(state).publish(
              payload?.state === "delta" ? "animation-frame" : "immediate",
              payload?.state !== "delta",
            );
            if (
              terminalPayload &&
              readRetainedReconnectReply(state)?.silentTerminalEpoch === state.connectionEpoch
            ) {
              state.transcriptLoadingChanged?.();
            }
          }
        },
        incoming?.state === "delta" ? "animation-frame" : "immediate",
      );
    if (readInjectedChatMessageId(terminalPayload)) {
      apply(false);
      return;
    }
    if (!terminalPayload) {
      apply();
      return;
    }
    const scope = storedEventScope(state, terminalPayload.sessionKey, terminalPayload.agentId);
    const connectionEpoch = state.connectionEpoch;
    const ownerIsCurrent = captureOutboxPayloadOwner(state);
    const retirement = retireDeliveredQueuedUserTurn(state, terminalPayload.runId, scope, {
      terminalError: terminalPayload.state === "error",
      retainUntilConsumed: true,
      routingSessionKey: terminalPayload.sessionKey,
    });
    const finish = (outcome: Awaited<typeof retirement>) => {
      if (outcome !== "stale" && state.connectionEpoch === connectionEpoch && ownerIsCurrent()) {
        // Terminal rendering survives a failed retirement, but that failure cannot wake siblings.
        apply(outcome !== "storage-failed");
        if (outcome === "storage-failed") {
          reportChatQueueStorageFailure(
            state,
            scope.sessionKey,
            scope.agentId,
            chatQueueVerificationError(),
            { routingSessionKey: terminalPayload.sessionKey },
          );
        }
      }
    };
    if (retirement instanceof Promise) {
      void retirement.then(finish);
      return;
    }
    finish(retirement);
    return;
  }
  if (event.event === "session.observer") {
    // SAFETY: Protocol observer digest; the checks below admit only this session and its active run.
    const payload = event.payload as SessionObserverDigest | undefined;
    if (
      !payload ||
      !uiConversationMatches(state, state.sessionKey, payload.sessionKey, payload.agentId) ||
      !observerDigestMatchesAuthoritativeRun(state, payload)
    ) {
      return;
    }
    const previous = state.observerDigest;
    if (
      previous?.runId === payload.runId &&
      pickFreshestObserverDigest(previous, payload) === previous
    ) {
      return;
    }
    state.observerDigest = payload;
    chatRunPresentation(state).publish();
    return;
  }
  if (event.event === "agent" || event.event === "session.tool") {
    // SAFETY: AgentEvent streams; the reducer checks session, sequence, and stream-specific data.
    const payload = event.payload as AgentEventPayload | undefined;
    const { sessionKey: key, agentId } = payload ?? {};
    const tool = payload?.stream === "tool" || payload?.stream === "item";
    if (tracked && (!key || uiConversationMatches(state, state.sessionKey, key, agentId))) {
      const at = performance.now();
      const outputAt = event.event === "session.tool" || tool ? at : local.activity.outputAt;
      local.activity = { at, outputAt };
    }
    if (
      payload?.stream === "notice" &&
      payload.data.phase === "chat_error" &&
      typeof payload.data.message === "string" &&
      typeof payload.sessionKey === "string"
    ) {
      handleChatGatewayEvent(
        state,
        {
          // SAFETY: server-chat.ts builds this notice from typed canonical public error fields.
          ...(payload.data.error as ChatFailureFeedback),
          ...payload,
          sessionKey: payload.sessionKey,
          state: "error",
          errorMessage: payload.data.message,
        },
        event.seq,
      );
      chatRunPresentation(state).publish();
      return;
    }
    const knownToolActivity = tool && state.knownAgentRunIds?.has(payload.runId);
    let acceptedSilent = false;
    const silentCandidate =
      event.event === "agent" &&
      payload?.stream === "lifecycle" &&
      payload.data.phase === "end" &&
      asNullableRecord(payload.data.terminalReply)?.disposition === "silent";
    const handled = handleAgentEvent(
      state,
      payload,
      "live",
      silentCandidate ? () => (acceptedSilent = true) : undefined,
    );
    if (handled && !knownToolActivity) {
      chatRunPresentation(state).publish("animation-frame");
    }
    if (acceptedSilent && payload) {
      const wire = asNullableRecord(event.payload);
      const binding = chatOutboxPaneBinding(state);
      if (
        binding !== null &&
        payload.data.executionSettled === true &&
        payload.data.yielded !== true &&
        payload.data.replayInvalid !== true &&
        resolveAgentRunLifecycleTerminalFacts({ phase: "end", data: payload.data }).reason ===
          "completed" &&
        typeof payload.sessionKey === "string" &&
        typeof wire?.sessionId === "string" &&
        uiConversationMatches(state, state.sessionKey, payload.sessionKey, payload.agentId)
      ) {
        const scope = storedEventScope(state, payload.sessionKey, payload.agentId);
        retainSilentReconnectReply(
          state,
          payload.runId,
          scope,
          payload.sessionKey,
          wire.sessionId,
          binding?.owner.ownerGatewayKey,
        );
      }
    }
    return;
  }
  if (event.event === "session.operation") {
    handleSessionOperationEvent(
      state,
      // SAFETY: Protocol operation event; its reducer checks the operation, session, and phase.
      event.payload as Parameters<typeof handleSessionOperationEvent>[1],
    );
    chatRunPresentation(state).publish("animation-frame");
  }
}
