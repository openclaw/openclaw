import {
  hasSessionProjectionAcceptedFinal,
  isSessionProjectionErrorMessage,
  readSessionMessageIdentity,
  reduceSessionProjectionRunEvent,
} from "@openclaw/gateway-client/browser";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { projectAssistantDisplayContent } from "../../../../src/shared/assistant-display-content.js";
import { resolveAssistantMessagePhase } from "../../../../src/shared/chat-message-content.js";
import { readRunFailureCause } from "../../../../src/shared/run-failure-notice.js";
import { t } from "../../i18n/index.ts";
import { trimAccumulatedStreamPrefix } from "../../lib/chat/chat-types.ts";
import { isAssistantHeartbeatAckForDisplay } from "../../lib/chat/heartbeat-display.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { isHiddenAssistantStreamText } from "../../lib/chat/message-visibility.ts";
import { hasPrivateChatDisplay } from "../../lib/chat/private-command-display.ts";
import {
  isUiGlobalSessionKey,
  resolveUiDefaultAgentId,
  uiConversationMatches,
} from "../../lib/sessions/session-key.ts";
import { hasTerminalRunOutcome } from "./chat-assistant-reply.ts";
import { materializeVisibleAssistantStreamMessages } from "./chat-history-stream.ts";
import type { ChatEventPayload } from "./chat-history.ts";
import { withChatReasoning } from "./chat-reasoning.ts";
import { isChatRunRecoveryStatus, reconcileChatRunStartup } from "./chat-run-startup.ts";
import type { ChatState } from "./chat-state-contract.ts";
import { transcriptRunId } from "./chat-thread-run-identity.ts";
import {
  getChatSessionProjection,
  publishChatSessionProjectionMessages,
  readChatSessionProjectionScope,
  setChatRunOwner,
  publishChatSessionProjection,
  reduceChatSessionProjection,
  setActiveChatRun,
} from "./history-merge.ts";
import {
  adoptStartedChatRun,
  reconcileChatRunLifecycle,
  setChatRunError,
} from "./run-lifecycle.ts";
import { appendChatMessageToCache, readChatMessagesFromCache } from "./session-message-cache.ts";
import {
  knownStreamCausalInterval,
  persistedSteerTargetRunId,
  replaceChatStream,
} from "./stream-causal-boundary.ts";
import {
  appendTerminalAssistantMessage,
  terminalMessageReplacesVisibleStream,
} from "./stream-reconciliation.ts";
import {
  authoritativeHistoryAppliedForRun,
  authoritativeTerminalFencedBySteer,
  normalizeFinalAssistantMessage,
  rememberLiveTerminalRun,
} from "./terminal-message-identity.ts";
import { publishGuardianNotice } from "./tool-stream-state.ts";

export type { ChatEventPayload } from "./chat-history.ts";

export function readInjectedChatMessageId(payload?: ChatEventPayload): string | null {
  // chat.inject emits a persisted assistant message with sequence zero. It has
  // no outgoing user input to retire, even when browser storage is unavailable.
  return payload?.state === "final" && payload.seq === 0 && payload.runId?.startsWith("inject-")
    ? payload.runId.slice("inject-".length)
    : null;
}

function isPendingLocalChatRun(state: ChatState, runId: string): boolean {
  return state.chatQueue.some((item) => item.sendRunId === runId && item.sendState === "sending");
}

function normalizeAbortedAssistantMessage(message: unknown): Record<string, unknown> | null {
  const candidate = asRecord(message);
  return candidate?.role === "assistant" && Array.isArray(candidate.content) ? candidate : null;
}

function formatGatewayErrorDetail(payload: ChatEventPayload): string | null {
  const detail = payload.errorDetail;
  if (!detail || detail.providerRuntimeFailureKind !== "auth_refresh") {
    return null;
  }
  const lines = [
    detail.provider ? `Provider: ${detail.provider}` : undefined,
    detail.httpStatus ? `HTTP status: ${detail.httpStatus}` : undefined,
    detail.failoverReason ? `Reason: ${detail.failoverReason}` : undefined,
    detail.providerErrorType ? `Type: ${detail.providerErrorType}` : undefined,
  ].filter((line): line is string => Boolean(line));
  return lines.length > 0 ? lines.join("\n") : null;
}

function resolveGatewayErrorText(
  payload: ChatEventPayload,
  message: Record<string, unknown> | null,
): string {
  const errorText = payload.errorMessage?.trim();
  if (errorText) {
    const detail = formatGatewayErrorDetail(payload);
    return detail ? `${errorText}\n\n${detail}` : errorText;
  }
  const messageText = message ? extractText(message)?.trim() : null;
  return messageText || "chat error";
}

function provisionalReply(message: unknown, runId: string) {
  const fallback = asRecord(asRecord(message)?.openclawStreamFallback);
  return fallback?.runId === runId && !fallback.itemId ? fallback : null;
}

function replaceProvisionalReply(
  messages: unknown[],
  runId: string,
  replacement: unknown,
  final = false,
) {
  let tail = final ? extractText(replacement)?.trim() : null;
  let insertion: number | undefined;
  const retained = messages.filter((message, index) => {
    const part = provisionalReply(message, runId);
    if (!part) {
      return true;
    }
    if (final && part.source !== "current") {
      const text = extractText(message)?.trim();
      if (!text || !tail?.startsWith(text)) {
        return true;
      }
      tail = tail.slice(text.length).trimStart();
    }
    insertion ??= index;
    return false;
  });
  if (replacement) {
    const at = insertion ?? knownStreamCausalInterval(messages, runId)?.end ?? retained.length;
    const steer = retained.findLastIndex((message) => persistedSteerTargetRunId(message) === runId);
    retained.splice(Math.max(at, steer + 1), 0, replacement);
  }
  return retained;
}

function settlePendingHistoryNotice(state: ChatState, payload: ChatEventPayload): void {
  const notice = state.pendingHistoryNotice;
  if (!notice || notice.runId !== payload.runId) {
    return;
  }
  if (
    payload.state === "final" ||
    (notice.message !== undefined && extractText(payload.message)?.includes(notice.message))
  ) {
    state.pendingHistoryNotice = null;
  } else if (payload.state === "error" || payload.state === "aborted") {
    state.pendingHistoryNotice = null;
    publishGuardianNotice(state, notice);
  }
}

export function handleChatGatewayEvent(
  state: ChatState,
  incoming?: ChatEventPayload,
  eventSeq?: number,
) {
  if (!incoming) {
    return null;
  }
  const wireMessage = asRecord(incoming.message);
  const displayMessage =
    wireMessage && incoming.state !== "delta" && incoming.state !== "status"
      ? projectAssistantDisplayContent(wireMessage)
      : incoming.message;
  const displayEvent =
    displayMessage === incoming.message ? incoming : { ...incoming, message: displayMessage };
  const payload =
    displayEvent.state === "aborted" && displayEvent.stopReason === "auth-revoked"
      ? { ...displayEvent, errorMessage: t("chat.providerAccessRemoved") }
      : displayEvent;
  const chatgptUsageLimitCode =
    payload.state === "error" &&
    payload.errorDetail?.provider === "openai" &&
    payload.errorDetail.httpStatus === 429
      ? payload.errorDetail.providerErrorCode
      : undefined;
  const chatgptUsageLimitKind =
    chatgptUsageLimitCode === "subscription_sharing_workplace_individual_usage_limit_exceeded"
      ? "chatgpt_business_usage_limit"
      : chatgptUsageLimitCode === "subscription_sharing_usage_limit_exceeded"
        ? "chatgpt_consumer_usage_limit"
        : undefined;
  const errorKind =
    payload.state === "error" && payload.errorKind === "state_contention"
      ? "state_contention"
      : payload.state === "error" && payload.stopReason === "aborted-partial-persistence-failed"
        ? "stop"
        : payload.errorDetail?.providerRuntimeFailureKind === "auth_refresh"
          ? "auth_refresh"
          : chatgptUsageLimitKind;
  const recoveryProvider = errorKind === "auth_refresh" ? payload.errorDetail?.provider : undefined;
  const failureCause =
    !errorKind && payload.errorDetail?.failoverReason === "rate_limit"
      ? readRunFailureCause(payload.errorDetail)
      : undefined;
  const publishError = (message: Record<string, unknown> | null) =>
    setChatRunError(
      state,
      resolveGatewayErrorText(payload, message),
      payload.runId,
      errorKind,
      recoveryProvider,
      failureCause,
    );
  const injectedMessageId = readInjectedChatMessageId(payload);
  const sessionMatches = uiConversationMatches(
    state,
    state.sessionKey,
    payload.sessionKey,
    payload.agentId,
  );
  const incomingFinalMessage =
    payload.state === "final"
      ? sessionMatches && (!state.chatRunId || payload.runId === state.chatRunId)
        ? withChatReasoning(state, normalizeFinalAssistantMessage(payload.message), payload.runId)
        : normalizeFinalAssistantMessage(payload.message)
      : null;
  const normalizedFinalMessage =
    injectedMessageId && incomingFinalMessage
      ? {
          ...incomingFinalMessage,
          __openclaw: { ...asRecord(incomingFinalMessage["__openclaw"]), id: injectedMessageId },
        }
      : incomingFinalMessage;
  const hasPrivateDisplay = hasPrivateChatDisplay(normalizedFinalMessage);
  const terminalAfterSequence = (
    messages: unknown[],
    runId: string | null | undefined,
  ): number | null | undefined => {
    if (displayMessage !== incoming.message) {
      return null;
    }
    const latestSteer = runId
      ? messages.findLast(
          (entry) =>
            readSessionMessageIdentity(entry)?.role === "user" &&
            persistedSteerTargetRunId(entry) === runId,
        )
      : undefined;
    return latestSteer ? (readSessionMessageIdentity(latestSteer)?.sequence ?? null) : undefined;
  };
  const hadActiveRunBeforeEvent = state.chatRunId !== null;
  const activeRunMatches =
    state.chatRunId !== null &&
    typeof payload.runId === "string" &&
    payload.runId === state.chatRunId;
  const authoritativeTerminalMatches = Boolean(
    payload.runId &&
    authoritativeHistoryAppliedForRun(state, payload.runId, payload.sessionKey) &&
    sessionMatches &&
    // A steer persisted after the applied row fences that row: the arriving
    // final is the post-steer answer, not a replay, so it must survive (#149153).
    !authoritativeTerminalFencedBySteer({
      host: state,
      messages: state.chatMessages,
      runId: payload.runId,
      sessionKey: payload.sessionKey,
    }),
  );
  if (!sessionMatches) {
    if (payload.state === "final") {
      const finalMessage = normalizedFinalMessage;
      if (finalMessage && !isAssistantHeartbeatAckForDisplay(finalMessage)) {
        const cacheAgentId = isUiGlobalSessionKey(payload.sessionKey)
          ? (payload.agentId ?? resolveUiDefaultAgentId(state))
          : payload.agentId;
        if (state.chatMessagesBySession) {
          const cachedMessages = readChatMessagesFromCache(state.chatMessagesBySession, state, {
            sessionKey: payload.sessionKey,
            agentId: cacheAgentId,
          });
          if (
            injectedMessageId &&
            cachedMessages.some(
              (message) => readSessionMessageIdentity(message)?.id === injectedMessageId,
            )
          ) {
            return null;
          }
          const afterSequence = terminalAfterSequence(cachedMessages, payload.runId);
          appendChatMessageToCache(
            state.chatMessagesBySession,
            state,
            { sessionKey: payload.sessionKey, agentId: cacheAgentId },
            finalMessage,
            injectedMessageId
              ? { messageId: injectedMessageId }
              : afterSequence === undefined
                ? payload
                : { ...payload, afterSequence },
          );
        }
      }
    }
    return null;
  }
  if (injectedMessageId) {
    if (
      normalizedFinalMessage &&
      !isAssistantHeartbeatAckForDisplay(normalizedFinalMessage) &&
      !state.chatMessages.some(
        (message) => readSessionMessageIdentity(message)?.id === injectedMessageId,
      )
    ) {
      reduceChatSessionProjection(state, {
        type: "messagePersisted",
        message: normalizedFinalMessage,
      });
    }
    return "injected";
  }
  settlePendingHistoryNotice(state, payload);
  const scope = readChatSessionProjectionScope(state);
  const publishVisibleTerminal = (
    message: Record<string, unknown>,
    visibleMessages: unknown[],
    runId: string | null | undefined,
  ): void => {
    const event = payload as ChatEventPayload & { messageId?: unknown; messageSeq?: unknown };
    const afterSequence = terminalAfterSequence(state.chatMessages, runId);
    publishChatSessionProjectionMessages(state, visibleMessages, {
      scope,
      event: {
        type: "messagePersisted",
        message,
        envelope: {
          ...(afterSequence === undefined ? {} : { afterSequence }),
          ...(runId ? { runId } : {}),
          ...(event.messageId === undefined ? {} : { messageId: event.messageId }),
          ...(event.messageSeq === undefined ? {} : { messageSeq: event.messageSeq }),
        },
      },
    });
  };
  const projectedRun =
    payload.runId && payload.state !== "status"
      ? reduceSessionProjectionRunEvent(
          getChatSessionProjection(state, scope),
          normalizedFinalMessage ? { ...payload, message: normalizedFinalMessage } : payload,
          scope,
          eventSeq,
        )
      : null;
  if (projectedRun) {
    publishChatSessionProjection(state, projectedRun.projection);
  }
  const terminalRunId = payload.runId ?? state.chatRunId;
  const reconcileOwnedTerminalRun = () => {
    const terminalStatus = projectedRun?.currentRun?.status;
    if (
      !payload.runId ||
      payload.runId !== state.chatRunId ||
      !terminalStatus ||
      terminalStatus === "streaming"
    ) {
      return;
    }
    state.chatStreamSegments = [];
    const sessionKeys = [state.sessionKey, payload.sessionKey];
    if (terminalStatus === "yielded") {
      reconcileChatRunLifecycle(state, {
        yielded: true,
        runId: terminalRunId,
        sessionKey: state.sessionKey,
        sessionKeys,
        clearLocalRun: true,
      });
      return;
    }
    const sessionStatus =
      terminalStatus === "completed"
        ? ("done" as const)
        : terminalStatus === "aborted"
          ? payload.stopReason === "restart"
            ? ("interrupted" as const)
            : ("killed" as const)
          : terminalStatus === "timeout"
            ? ("timeout" as const)
            : ("failed" as const);
    reconcileChatRunLifecycle(state, {
      outcome: terminalStatus === "completed" ? "done" : "interrupted",
      sessionStatus,
      suppressErrorNotice: payload.suppressErrorNotice,
      localModelMayStillBeFinishing:
        payload.state === "aborted" && payload.localModelMayStillBeFinishing,
      errorMessage: payload.errorMessage?.trim()
        ? resolveGatewayErrorText(payload, null)
        : undefined,
      runId: terminalRunId,
      sessionKey: state.sessionKey,
      sessionKeys,
      clearLocalRun: true,
      armLocalTerminalReconcile: hadActiveRunBeforeEvent && activeRunMatches,
    });
  };
  const previousTerminalRun = projectedRun?.previousRun;
  if (
    previousTerminalRun &&
    previousTerminalRun.status !== "streaming" &&
    projectedRun.currentRun?.status !== "streaming"
  ) {
    if (payload.state === "delta") {
      return null;
    }
    if (payload.state === "error" || payload.state === "aborted") {
      const pendingRunId = state.chatQueue.find(
        (item) => item.sendState === "sending" && item.sendRunId,
      )?.sendRunId;
      const diagnosticOwnerRunId =
        state.chatRunId ?? pendingRunId ?? state.lastLocalTerminalReconcile?.runId;
      if (
        !payload.suppressErrorNotice &&
        diagnosticOwnerRunId === payload.runId &&
        payload.errorMessage?.trim() &&
        (projectedRun.currentRun?.errorMessage !== previousTerminalRun.errorMessage ||
          (errorKind && state.chatRunError?.kind !== errorKind) ||
          (errorKind === "auth_refresh" && state.chatRunError?.provider !== recoveryProvider) ||
          (failureCause &&
            JSON.stringify(state.chatRunError?.failureCause) !== JSON.stringify(failureCause)))
      ) {
        publishError(null);
      }
      if (payload.state === "error") {
        reconcileOwnedTerminalRun();
        return "error";
      }
    }
    const incomingFinal = normalizedFinalMessage;
    if (
      payload.state === "aborted" ||
      (payload.state === "final" &&
        (!incomingFinal ||
          isAssistantHeartbeatAckForDisplay(incomingFinal) ||
          (!hasPrivateDisplay &&
            hasSessionProjectionAcceptedFinal(previousTerminalRun, incomingFinal))))
    ) {
      reconcileOwnedTerminalRun();
      return payload.state;
    }
  }
  if (
    payload.state === "delta" &&
    state.chatRunId !== payload.runId &&
    payload.runId &&
    state.lastLocalTerminalReconcile?.replyPrefix !== undefined &&
    state.lastLocalTerminalReconcile.runId === payload.runId
  ) {
    const runId = payload.runId;
    const index = state.chatMessages.findLastIndex(
      (message) => provisionalReply(message, runId)?.source === "current",
    );
    const current = asRecord(state.chatMessages[index]);
    const fallback = provisionalReply(current, runId);
    if (
      payload.replace &&
      state.chatMessages.some((message) => provisionalReply(message, runId)?.source === "segment")
    ) {
      state.lastLocalTerminalReconcile.replyPrefix.current =
        state.lastLocalTerminalReconcile.replyPrefix.saved;
    }
    const replacementText = extractText(payload.message) ?? "";
    const text = trimAccumulatedStreamPrefix(
      replacementText,
      state.lastLocalTerminalReconcile.replyPrefix.current,
    );
    if (text.trim() && !isHiddenAssistantStreamText(text)) {
      if (
        index < 0 &&
        state.chatMessages.some(
          (message) => transcriptRunId(message) === runId && hasTerminalRunOutcome(message, runId),
        )
      ) {
        return null;
      }
      const interval = index < 0 ? knownStreamCausalInterval(state.chatMessages, runId) : null;
      if (index < 0 && state.chatRunId && !interval) {
        return null;
      }
      const insertAt = index < 0 ? (interval?.end ?? state.chatMessages.length) : index;
      let afterSequence = fallback?.afterSequence;
      for (let i = insertAt - 1; i >= 0 && afterSequence == null; i--) {
        afterSequence = readSessionMessageIdentity(state.chatMessages[i])?.sequence;
      }
      const updated = {
        ...current,
        role: "assistant",
        content: [{ type: "text", text }],
        openclawStreamFallback: {
          ...fallback,
          source: "current",
          runId,
          replacementText,
          ...(afterSequence == null ? {} : { afterSequence }),
        },
      };
      const messages = payload.replace
        ? replaceProvisionalReply(state.chatMessages, runId, updated)
        : state.chatMessages.toSpliced(insertAt, index < 0 ? 0 : 1, updated);
      publishChatSessionProjectionMessages(state, messages, { scope });
    } else if (payload.replace) {
      publishChatSessionProjectionMessages(
        state,
        replaceProvisionalReply(state.chatMessages, runId, null),
        { scope },
      );
    }
    return "delta";
  }
  if (
    !state.chatRunId &&
    (!previousTerminalRun ||
      previousTerminalRun.status === "streaming" ||
      projectedRun?.currentRun?.status === "streaming") &&
    typeof payload.runId === "string" &&
    (payload.state !== "status" || isPendingLocalChatRun(state, payload.runId))
  ) {
    if (payload.state === "status") {
      adoptStartedChatRun(state, payload.runId, Date.now());
    } else {
      setActiveChatRun(state, payload.runId);
      setChatRunOwner(state, payload.runId);
      state.chatRunError = null;
      state.chatStreamStartedAt ??= Date.now();
    }
  }

  if (state.chatRunId && payload.runId !== state.chatRunId) {
    if (payload.state === "final") {
      const finalMessage = normalizedFinalMessage;
      if (finalMessage && !isAssistantHeartbeatAckForDisplay(finalMessage)) {
        const runId = payload.runId;
        publishVisibleTerminal(
          finalMessage,
          runId
            ? replaceProvisionalReply(
                state.chatMessages,
                runId,
                rememberLiveTerminalRun(finalMessage, runId),
                true,
              )
            : [...state.chatMessages, finalMessage],
          runId,
        );
        return null;
      }
      return "final";
    }
    return null;
  }

  if (activeRunMatches && displayMessage !== incoming.message) {
    replaceChatStream(state, extractText(displayMessage) ?? null);
  }

  const materializeVisibleStream = (
    materializeOpts: Parameters<typeof materializeVisibleAssistantStreamMessages>[2] = {},
  ) => materializeVisibleAssistantStreamMessages(state.chatMessages, state, materializeOpts);
  const publishTerminalStream = (
    message: Record<string, unknown>,
    visibleMessages: unknown[],
    disposition?: Parameters<typeof rememberLiveTerminalRun>[2],
    replaceStream = true,
  ) => {
    const live = rememberLiveTerminalRun(message, terminalRunId, disposition);
    publishVisibleTerminal(
      message,
      replaceStream
        ? appendTerminalAssistantMessage(visibleMessages, live)
        : [...visibleMessages, live],
      terminalRunId,
    );
  };
  const publishInterruptedStream = () => {
    publishChatSessionProjectionMessages(state, materializeVisibleStream(), { scope });
    rememberLiveTerminalRun(
      state.chatMessages.findLast((message) => transcriptRunId(message) === terminalRunId),
      terminalRunId,
      payload.state === "aborted"
        ? "aborted"
        : projectedRun?.currentRun?.status === "timeout"
          ? "timeout"
          : "error",
    );
  };
  if (payload.state === "status") {
    if (!payload.runId || payload.runId !== state.chatRunId) {
      return null;
    }
    const status = payload.retry
      ? typeof payload.seq === "number" && {
          phase: "retrying" as const,
          seq: payload.seq,
          ...(payload.retry.retryAt === undefined ? {} : { retryAt: payload.retry.retryAt }),
        }
      : payload.phase && {
          phase: payload.phase,
          ...(payload.waitReason ? { waitReason: payload.waitReason } : {}),
          ...(payload.seq === undefined ? {} : { seq: payload.seq }),
        };
    if (status) {
      reconcileChatRunStartup(state, {
        state: "status",
        runId: payload.runId,
        ...status,
      });
    }
    return payload.state;
  }

  if (payload.state === "delta") {
    const next = payload.message == null ? null : (extractText(payload.message) ?? "");
    if (
      payload.runId &&
      payload.runId === state.chatRunId &&
      next?.trim() &&
      resolveAssistantMessagePhase(payload.message) !== "commentary"
    ) {
      reconcileChatRunStartup(state, {
        state: "status",
        phase: "answer",
        runId: payload.runId,
      });
    } else if (
      payload.runId &&
      payload.runId === state.chatRunId &&
      isChatRunRecoveryStatus(state.chatRunStartup)
    ) {
      reconcileChatRunStartup(state, { state: "activity", runId: payload.runId });
    }
    if (typeof next === "string") {
      const hidden = isAssistantHeartbeatAckForDisplay(payload.message);
      if (payload.replace) {
        replaceChatStream(state, hidden ? "" : next);
      } else if (!hidden) {
        state.chatStream = next;
      }
    }
  } else if (payload.state === "final") {
    if (!authoritativeTerminalMatches || hasPrivateDisplay) {
      const finalMessage = normalizedFinalMessage;
      if (finalMessage && !isAssistantHeartbeatAckForDisplay(finalMessage)) {
        if (
          payload.runId &&
          state.lastLocalTerminalReconcile?.runId === payload.runId &&
          state.lastLocalTerminalReconcile.replyPrefix !== undefined
        ) {
          const live = rememberLiveTerminalRun(finalMessage, payload.runId);
          publishVisibleTerminal(
            finalMessage,
            replaceProvisionalReply(state.chatMessages, payload.runId, live, true),
            payload.runId,
          );
        } else {
          publishTerminalStream(finalMessage, materializeVisibleStream());
        }
      } else {
        publishChatSessionProjectionMessages(state, materializeVisibleStream(), { scope });
      }
    }
    reconcileOwnedTerminalRun();
  } else if (payload.state === "aborted") {
    const normalizedMessage = normalizeAbortedAssistantMessage(payload.message);
    if (normalizedMessage && !isAssistantHeartbeatAckForDisplay(normalizedMessage)) {
      const visibleMessages = materializeVisibleStream({
        replacementMessages: [normalizedMessage],
        includeCurrent: false,
      });
      publishTerminalStream(normalizedMessage, visibleMessages, "aborted");
    } else {
      publishInterruptedStream();
    }
    if (payload.errorMessage?.trim()) {
      publishError(null);
    }
    reconcileOwnedTerminalRun();
  } else if (payload.state === "error") {
    const payloadMessage = normalizeFinalAssistantMessage(payload.message);
    const visiblePayloadMessage =
      payloadMessage && !isAssistantHeartbeatAckForDisplay(payloadMessage) ? payloadMessage : null;
    const projectedErrorMessage = Boolean(
      visiblePayloadMessage &&
      isSessionProjectionErrorMessage(visiblePayloadMessage, payload.errorMessage),
    );
    if (hadActiveRunBeforeEvent) {
      if (visiblePayloadMessage && !projectedErrorMessage) {
        const replacesVisibleStream = terminalMessageReplacesVisibleStream(
          visiblePayloadMessage,
          state,
          {
            isHiddenStreamText: isHiddenAssistantStreamText,
          },
        );
        const visibleMessages = materializeVisibleStream({
          includeCurrent: !replacesVisibleStream,
        });
        publishTerminalStream(
          visiblePayloadMessage,
          visibleMessages,
          projectedRun?.currentRun?.status === "timeout" ? "timeout" : "error",
          replacesVisibleStream,
        );
      } else {
        publishInterruptedStream();
      }
    }
    reconcileOwnedTerminalRun();
    if (!payload.suppressErrorNotice) {
      publishError(projectedErrorMessage ? visiblePayloadMessage : null);
    }
  }
  if (payload.state !== "delta") {
    state.chatStreamSegments = [];
  }
  return payload.state;
}
