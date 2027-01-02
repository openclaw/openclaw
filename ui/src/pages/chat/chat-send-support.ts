import { normalizeCommandHeadLine } from "../../../../src/auto-reply/command-normalize-primitives.js";
import { parseSoftResetCommand } from "../../../../src/auto-reply/reply/commands-reset-mode.js";
import { captureChatWorkContext } from "../../../../src/chat/work-context.js";
import { sanitizeChatSendMessageInput } from "../../../../src/gateway/chat-input-sanitize.js";
import { isBangCommandInput } from "../../../../src/shared/bash-command-input.ts";
import type { SessionsListResult } from "../../api/types.ts";
import { readOfflineStorageScope } from "../../app/boot-record.ts";
import type { RetainedChatSubmission } from "../../app/chat-submissions.ts";
import { t } from "../../i18n/index.ts";
import { formatChatSelectionQuote } from "../../lib/chat/chat-selection-quote.ts";
import type { ChatAttachment, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { parseSlashCommand } from "../../lib/chat/commands.ts";
import { findChatSubmissionMessage } from "../../lib/chat/history-message-identity.ts";
import { sameQueuedDeliveryVersion } from "../../lib/chat/outbox-store-codec.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { chatOutboxDeliveryKey } from "../../lib/chat/outbox-store.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { captureMcpAppContext } from "../../lib/mcp-app-context.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import {
  visibleSessionMatches,
  visibleDeliverySessionMatches,
} from "../../lib/sessions/navigation.ts";
import {
  areUiSessionKeysEquivalent,
  areStoredUiSessionKeysEquivalent,
  isUiGlobalSessionKey,
  normalizeAgentId,
} from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import { isExpiredIncognitoSession } from "./chat-history-state.ts";
import { getChatPendingInputs } from "./chat-pending-inputs.ts";
import { chatProviderReviewRow, storedChatProviderReviewRow } from "./chat-provider-review.ts";
import {
  readDeliveredQueuedChatSendForRun,
  readQueuedMessageById,
  removeDeliveredQueuedChatSendForRun,
  updateQueuedMessage,
} from "./chat-queue.ts";
import { retainReconnectReply } from "./chat-reconnect-reply.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import type { ChatQueueAdmissionResult } from "./composer-queue-persistence.ts";
import {
  admitChatSubmission,
  awaitsSteerTranscript,
  clearConsumedSendStatus,
  retireChatSubmissionDisplay,
  shouldDisplayChatSubmission,
} from "./history-merge.ts";
import {
  captureOutboxPayloadOwner,
  failOutboxPayload,
  prepareOutboxPayload,
} from "./outbox-payloads.ts";
import { appendChatMessageToCache, readChatMessagesFromCache } from "./session-message-cache.ts";
import { buildLocalUserMessage } from "./user-message-content.ts";

export function chatOfflineQueueStorageError(): string {
  return t("chat.queue.storageFailed");
}

export function chatQueueCleanupError(): string {
  return t("chat.queue.cleanupFailed");
}

export function chatQueueVerificationError(): string {
  return t("chat.queue.verificationFailed");
}

export function formatChatQueueAdmissionError(
  result: Exclude<ChatQueueAdmissionResult, "admitted">,
  editing: boolean,
): string {
  if (result === "unverified") {
    return t("chat.queue.admissionUnverified");
  }
  if (result === "source-changed") {
    return t("chat.queue.editSourceChanged");
  }
  if (result === "full") {
    return t("chat.queue.full");
  }
  return editing ? t("chat.queue.editStorageFailed") : chatOfflineQueueStorageError();
}

export function isChatResetCommand(text: string) {
  const sanitized = sanitizeChatSendMessageInput(text);
  const normalized = sanitized.ok
    ? sanitized.message.trim().replace(/^[^\n]*/, (line) => normalizeCommandHeadLine(line.trim()))
    : "";
  const parsed = parseSlashCommand(normalized);
  return (
    parsed?.command.key === "new" ||
    (parsed?.command.key === "reset" && !parseSoftResetCommand(normalized).matched)
  );
}

export function acceptsChatAmbientContext(
  message: string,
  intent?: ChatQueueItem["intent"],
): boolean {
  return !intent && !message.startsWith("/") && !isBangCommandInput(message);
}

export function captureChatSendContext(
  host: Pick<ChatHost, "client" | "getWorkContext">,
  message: string,
  attachments: readonly ChatAttachment[],
  target: Pick<StoredChatOutboxScope, "sessionKey" | "agentId">,
): Pick<ChatQueueItem, "workContext" | "appContext"> {
  if (!acceptsChatAmbientContext(message)) {
    return {};
  }
  const reference = attachments.find((attachment) => attachment.workContext)?.workContext;
  const ambient = host.getWorkContext?.();
  const context = reference
    ? { ...(ambient?.selection ? ambient : undefined), ...reference, title: reference.title }
    : ambient;
  const appContext = captureMcpAppContext(host.client, target.sessionKey, target.agentId);
  return {
    ...(context ? { workContext: captureChatWorkContext(context) } : {}),
    ...(appContext ? { appContext } : {}),
  };
}

function requiresChatInputConsumption(item: ChatQueueItem): boolean {
  return !item.intent && !item.localCommandName && !item.text.trimStart().startsWith("/");
}

export function chatSendAdmissionHoldReason(
  host: ChatHost,
  sessionKey: string,
  agentId?: string,
): string | null {
  return readChatSendAdmissionHoldReason(host, sessionKey, agentId, chatProviderReviewRow);
}

function readChatSendAdmissionHoldReason(
  host: ChatHost,
  sessionKey: string,
  agentId: string | undefined,
  readRow: typeof chatProviderReviewRow | typeof storedChatProviderReviewRow,
): string | null {
  if (sessionKey === host.sessionKey && host.isRouteSessionPending?.()) {
    return t("chat.thread.loading");
  }
  if (isExpiredIncognitoSession(host, sessionKey)) {
    return t("chat.incognitoExpiredTitle");
  }
  const sendDisabledReason = readRow(host, sessionKey, agentId)?.sendDisabledReason;
  if (sendDisabledReason) {
    return sendDisabledReason;
  }
  return chatConnectionPendingReason(host);
}

export function chatSendHoldReason(
  host: ChatHost,
  sessionKey: string,
  initialTurnPending = false,
  agentId?: string,
): string | null {
  return (
    (host.gatewayWorkPaused ? t("chat.queue.states.waitingForReconnect") : null) ??
    chatSendAdmissionHoldReason(host, sessionKey, agentId) ??
    chatSendPendingReason(host, sessionKey, initialTurnPending)
  );
}

export function storedChatSendHoldReason(
  host: ChatHost,
  sessionKey: string,
  initialTurnPending = false,
  agentId?: string,
): string | null {
  return (
    (host.gatewayWorkPaused ? t("chat.queue.states.waitingForReconnect") : null) ??
    readChatSendAdmissionHoldReason(host, sessionKey, agentId, storedChatProviderReviewRow) ??
    (initialTurnPending || host.hasPendingStoredInitialTurn?.(sessionKey)
      ? t("chat.queue.initialTurnPending")
      : null)
  );
}

export function chatConnectionPendingReason(
  host: Pick<ChatHost, "client" | "connected">,
): string | null {
  return host.client &&
    !host.client.recoveryScopeReady &&
    (host.connected || !readOfflineStorageScope(host))
    ? t("chat.queue.connectionPending")
    : null;
}

export function chatSendPendingReason(
  host: Pick<ChatHost, "client" | "connected" | "hasPendingInitialTurn">,
  sessionKey: string,
  initialTurnPending = false,
): string | null {
  return (
    chatConnectionPendingReason(host) ??
    (initialTurnPending || host.hasPendingInitialTurn?.(sessionKey)
      ? t("chat.queue.initialTurnPending")
      : null)
  );
}

function preserveDeliveredUserTurn(
  state: ChatHost,
  submission: RetainedChatSubmission | undefined,
): void {
  if (submission?.kind !== "delivered" || !submission.pending) {
    return;
  }
  // Delivery keys retain stored custody; the submission targets the actual Gateway conversation.
  const { sessionKey, agentId, message } = submission;
  if (visibleSessionMatches(state, sessionKey, agentId)) {
    if (
      !submission.sessionId ||
      !state.currentSessionId ||
      submission.sessionId === state.currentSessionId
    ) {
      admitChatSubmission(state, getChatPendingInputs(state)?.page.items, submission);
    }
    return;
  }
  if (state.chatMessagesBySession) {
    const target = { sessionKey, agentId };
    const cached = readChatMessagesFromCache(state.chatMessagesBySession, state, target);
    if (
      shouldDisplayChatSubmission(
        submission,
        findChatSubmissionMessage(cached, submission.pendingRunId, true),
      )
    ) {
      appendChatMessageToCache(state.chatMessagesBySession, state, target, message);
    }
  }
}

type DeliveredTurnRetirement = "retired" | "retained" | "stale" | "storage-failed";

export function retireDeliveredQueuedUserTurn(
  host: ChatHost,
  runId: string | undefined,
  scope: StoredChatOutboxScope,
  options?: {
    terminalError?: boolean;
    retainUntilConsumed?: boolean;
    inputConsumed?: boolean;
    routingSessionKey?: string;
    storageMode?: "durable" | "memory";
  },
): DeliveredTurnRetirement | Promise<DeliveredTurnRetirement> {
  const client = host.client;
  const owner = client ?? host;
  const submissions = host.chatSubmissions;
  const deliveryKey = chatOutboxDeliveryKey(host, scope, runId);
  // A memory-only send has explicit custody; its consumed ACK must not depend on
  // unrelated durable storage being readable.
  const stored =
    options?.storageMode === "memory"
      ? null
      : readDeliveredQueuedChatSendForRun(host, runId, scope);
  if (stored === "storage-failed") {
    return stored;
  }
  if (options?.terminalError && stored?.sendState === "held") {
    return "retained";
  }
  const routingSessionKey =
    options?.routingSessionKey ??
    stored?.routingSessionKey ??
    submissions.readDelivered(deliveryKey, owner)?.sessionKey;
  const sessionKey = routingSessionKey ?? stored?.sessionKey ?? scope.sessionKey;
  retainReconnectReply(host, runId, scope, routingSessionKey, stored?.sessionId);
  if (options?.inputConsumed && runId) {
    const remembered = submissions.readDelivered(deliveryKey, owner);
    clearConsumedSendStatus(remembered);
    if (remembered && !awaitsSteerTranscript(remembered.message)) {
      remembered.pending = false;
    }
    if (
      visibleSessionMatches(host, sessionKey, scope.agentId) &&
      (!stored?.sessionId || stored.sessionId === host.currentSessionId)
    ) {
      retireChatSubmissionDisplay(host, new Set([runId]), { awaitTranscriptReceipt: true });
    }
    return !stored ? "retired" : removeDeliveredQueuedChatSendForRun(host, runId, scope);
  }
  if (!stored) {
    preserveDeliveredUserTurn(host, submissions.readDelivered(deliveryKey, owner));
    return "retired";
  }
  const connectionEpoch = host.connectionEpoch;
  const connected = host.connected;
  const payloadOwnerIsCurrent = captureOutboxPayloadOwner(host);
  const isCurrent = () =>
    host.connected === connected &&
    host.connectionEpoch === connectionEpoch &&
    payloadOwnerIsCurrent();
  const currentItem = () => readDeliveredQueuedChatSendForRun(host, runId, scope);
  const commit = (
    message: NonNullable<ReturnType<typeof buildLocalUserMessage>>,
  ): DeliveredTurnRetirement => {
    if (!isCurrent()) {
      return "stale";
    }
    const current = currentItem();
    if (current === "storage-failed") {
      return current;
    }
    if (!current) {
      preserveDeliveredUserTurn(host, submissions.readDelivered(deliveryKey, owner));
      return readQueuedMessageById(host, stored.id) ? "stale" : "retired";
    }
    if (!sameQueuedDeliveryVersion(current, stored) || !stored.sendRunId) {
      return "stale";
    }
    const remembered = submissions.readDelivered(deliveryKey, owner);
    const submission = submissions.retain({
      kind: "delivered",
      deliveryKey,
      owner,
      sessionKey,
      agentId: stored.agentId,
      sessionId: stored.sessionId,
      pendingRunId: stored.sendRunId,
      message:
        remembered?.kind === "delivered" &&
        remembered.pending &&
        awaitsSteerTranscript(remembered.message)
          ? remembered.message
          : message,
    });
    preserveDeliveredUserTurn(host, submission);
    const beforeRemoval = currentItem();
    if (beforeRemoval === "storage-failed") {
      return beforeRemoval;
    }
    if (!isCurrent() || !beforeRemoval || !sameQueuedDeliveryVersion(beforeRemoval, stored)) {
      return "stale";
    }
    // Decide from the same verified row used for retirement, never a caller's
    // separate read that may have failed or observed a different version.
    if (options?.retainUntilConsumed && requiresChatInputConsumption(stored)) {
      return "retained";
    }
    return removeDeliveredQueuedChatSendForRun(host, runId, scope);
  };
  const live = readQueuedMessageById(host, stored.id);
  const source =
    live &&
    live.attachmentPayload?.key === stored.attachmentPayload?.key &&
    live.attachments?.length === stored.attachments?.length
      ? live
      : stored;
  const buildMessage = (attachments: readonly ChatAttachment[] | undefined) =>
    buildLocalUserMessage(
      {
        ...stored,
        attachments,
        runId: stored.sendRunId,
      },
      "complete",
    );
  const message = buildMessage(source.attachments) ?? buildMessage(stored.attachments);
  if (
    message &&
    ((!stored.attachmentPayload && !stored.attachmentStorageError) ||
      (stored.attachments?.length ?? 0) > 0)
  ) {
    return commit(message);
  }
  return prepareOutboxPayload(host, stored, "handoff").then((result): DeliveredTurnRetirement => {
    if (!isCurrent()) {
      return "stale";
    }
    if (result.status === "ready") {
      const hydrated = buildMessage(result.update.attachments ?? stored.attachments);
      if (hydrated) {
        return commit(hydrated);
      }
    }
    const current = currentItem();
    if (current === "storage-failed") {
      return current;
    }
    if (!current) {
      return readQueuedMessageById(host, stored.id) ? "stale" : "retired";
    }
    if (!sameQueuedDeliveryVersion(current, stored)) {
      return "stale";
    }
    const reason = result.status === "failed" ? result.reason : "missing";
    let persistenceFailed = false;
    const retained = updateQueuedMessage(
      host,
      stored.id,
      (item) =>
        failOutboxPayload(
          { ...item, sendState: item.sendState === "held" ? "held" : "failed" },
          reason,
        ),
      (outcome) => {
        persistenceFailed = outcome === "failed" || outcome === "unverified";
      },
    );
    return retained ? "retained" : persistenceFailed ? "storage-failed" : "stale";
  });
}

export function reportChatQueueStorageFailure(
  ...args: Parameters<typeof surfaceChatDeliveryFailure>
): "storage-failed" {
  surfaceChatDeliveryFailure(...args);
  return "storage-failed";
}

export function surfaceChatDeliveryFailure(
  host: Parameters<typeof visibleDeliverySessionMatches>[0] & {
    lastError?: string | null;
    chatError?: string | null;
    sessionsResult?: SessionsListResult | null;
  },
  sessionKey: string,
  agentId: string | undefined,
  error: string,
  options: { inline?: boolean; routingSessionKey?: string; presentationSessionKey?: string } = {},
): void {
  const message = formatUiError(error);
  const route = options.routingSessionKey ?? sessionKey;
  if (
    visibleDeliverySessionMatches(
      host,
      { sessionKey, agentId },
      options.routingSessionKey,
      options.presentationSessionKey,
    )
  ) {
    host.lastError = options.inline ? null : message;
    host.chatError = options.inline ? null : message;
    return;
  }
  const scopedAgentId = agentId ? normalizeAgentId(agentId) : undefined;
  const keysMatch =
    options.routingSessionKey === undefined
      ? areStoredUiSessionKeysEquivalent
      : areUiSessionKeysEquivalent;
  const row = host.sessionsResult?.sessions.find(
    (session) =>
      keysMatch(session.key, route) &&
      (!isUiGlobalSessionKey(route) ||
        !scopedAgentId ||
        (session.agentId !== undefined && normalizeAgentId(session.agentId) === scopedAgentId)),
  );
  showToast({
    placement: "top-right",
    severity: "error",
    message: `${resolveSessionDisplayName(route, row)}: ${message}`,
  });
}

export function annotationMessageContext(attachment: ChatAttachment): string | undefined {
  return attachment.selectionAnnotation
    ? formatChatSelectionQuote(attachment.selectionAnnotation)
    : attachment.browserAnnotation?.modelContext.trim();
}

export function prependReplyQuote(
  message: string,
  replyTarget: NonNullable<ChatHost["chatReplyTarget"]>,
): string {
  const label = (replyTarget.senderLabel ?? "User").replace(/([\\`*_{}[\]()#+\-.!|>])/g, "\\$1");
  const text = replyTarget.text.trim();
  const excerpt = text.includes("\n") ? `\n> ${text.replaceAll("\n", "\n> ")}` : ` ${text}`;
  return `> **${label}:**${excerpt}\n\n${message}`;
}
