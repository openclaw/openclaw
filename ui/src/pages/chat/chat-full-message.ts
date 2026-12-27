import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  CHAT_PENDING_INPUT_MESSAGE_PREFIX,
  CHAT_MESSAGE_MAX_CHARS,
} from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import { removePrivateChatDisplay } from "../../lib/chat/private-command-display.ts";
import { uiConversationMatches } from "../../lib/sessions/session-key.ts";
import { captureOlderHistoryWindow, readOlderHistoryWindow } from "./chat-history-request.ts";
import { historySessionId } from "./chat-history-snapshot.ts";
import {
  savedReplyIdentity,
  resolveSourceMessageId,
  resolveCappedMessageId,
} from "./chat-message-recovery.ts";
import type { FullMessageCache } from "./chat-pane-sidebar-layout.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { persistedMessageEntryId } from "./chat-thread-item-identity.ts";
import type { SidebarFullMessageLoader } from "./components/chat-sidebar-content-types.ts";
import type { projectTranscriptRecovery } from "./components/chat-transcript-recovery.ts";

export async function loadFullMessage(
  state: ChatPageHost,
  scope: FullMessageCache,
  isCurrent: () => boolean,
  request: Parameters<SidebarFullMessageLoader>[0],
): ReturnType<SidebarFullMessageLoader> {
  const { sessionKey, agentId, messageId, source } = request;
  const client = state.client;
  const leaf = state.chatDisplayedLeafEntryId;
  const current = () =>
    isCurrent() &&
    (!source || (state.chatMessages.includes(source) && state.chatDisplayedLeafEntryId === leaf));
  if (!client || !current()) {
    return null;
  }
  const maxChars = request.maxChars ?? 500_000;
  const owned =
    !messageId.startsWith(CHAT_PENDING_INPUT_MESSAGE_PREFIX) &&
    uiConversationMatches(state, scope.sessionKey, sessionKey, agentId, scope.agentId);
  const sameTranscript = scope.sessionId === scope.displayedSessionId;
  const sessionId =
    request.sessionId ??
    (owned && (source || !sameTranscript) ? scope.displayedSessionId : undefined);
  const key =
    owned &&
    sameTranscript &&
    scope.sessionId !== undefined &&
    (sessionId === undefined || sessionId === scope.sessionId) &&
    scope.lifecycleRevision !== undefined
      ? JSON.stringify([messageId, maxChars])
      : null;
  const cached = !source && key && scope.messages.get(key);
  if (cached) {
    return cached;
  }
  const identity = savedReplyIdentity(source);
  if (owned && scope.displayedSessionId && !request.sessionId && identity) {
    const target = scope.displayedSessionId;
    const page = await readOlderHistoryWindow(
      captureOlderHistoryWindow(state, { sessionId: target, messageId }),
    );
    if (!page || !current()) {
      return null;
    }
    const { result } = page;
    const rows = result.messages;
    if (
      result.windowReset ||
      historySessionId(result) !== target ||
      (leaf !== undefined &&
        Object.hasOwn(result.sessionInfo ?? {}, "activeLeafEntryId") &&
        (result.sessionInfo?.activeLeafEntryId ?? null) !== leaf) ||
      !rows?.length ||
      !rows.every((row) => savedReplyIdentity(row) === identity)
    ) {
      return null;
    }
    if (!rows.some((row) => resolveCappedMessageId(row, "assistant"))) {
      return { ok: true, message: rows.length === 1 ? rows[0] : rows };
    }
  }
  const result = await client.request<Awaited<ReturnType<SidebarFullMessageLoader>>>(
    "chat.message.get",
    {
      sessionKey,
      ...(agentId ? { agentId } : {}),
      ...(sessionId ? { sessionId } : {}),
      messageId,
      maxChars,
    },
  );
  if (!current() || Array.isArray(result?.message)) {
    return null;
  }
  const message = asOptionalRecord(result?.message);
  if (
    key &&
    result?.ok &&
    message &&
    !asOptionalRecord(message["__openclaw"])?.importedFrom &&
    asOptionalRecord(message["__openclaw"])?.truncated !== true &&
    !(message.role === "assistant" && message.stopReason === "error")
  ) {
    if (scope.messages.size >= 16) {
      scope.messages.delete(scope.messages.keys().next().value!);
    }
    scope.messages.set(key, result);
  }
  return result;
}

function retainMessage(message: unknown) {
  const { openclawResponsesInputReplay: _replay, ...display } = asOptionalRecord(message) ?? {};
  return removePrivateChatDisplay(display);
}

export async function recoverTranscriptMessage(
  props: Parameters<typeof projectTranscriptRecovery>[1],
  messageId: string,
  current: () => boolean,
) {
  const loader = props.loadFullAssistantMessage;
  if (!loader || !current()) {
    return;
  }
  const source = props.messages.find((entry) => resolveSourceMessageId(entry) === messageId);
  const record = asOptionalRecord(source);
  const oversized = asOptionalRecord(record?.["__openclaw"])?.reason === "oversized";
  const anchored =
    oversized && persistedMessageEntryId(source) === messageId && savedReplyIdentity(source);
  const result = await loader({
    sessionKey: props.sessionKey,
    ...(props.fullMessageAgentId ? { agentId: props.fullMessageAgentId } : {}),
    messageId,
    ...(oversized ? { maxChars: CHAT_MESSAGE_MAX_CHARS } : {}),
    ...(anchored ? { source } : {}),
  });
  const body = result?.ok ? result.message : null;
  const parts = anchored && Array.isArray(body) ? body : undefined;
  const message = asOptionalRecord(parts ? parts.at(-1) : body);
  if (!message || !current() || (record?.role === "user" && message.role !== "user")) {
    return;
  }
  if (
    record?.role === message.role &&
    (message.role === "assistant" || message.role === "user") &&
    persistedMessageEntryId(source) === messageId &&
    resolveCappedMessageId(source, message.role) === messageId
  ) {
    props.displayFacts?.forRow(messageId)?.write({
      recoveredMessage: {
        source: extractTextCached(source) ?? "",
        message: parts ? parts.map(retainMessage) : retainMessage(message),
      },
    });
  }
  return { markdown: extractTextCached(message) ?? "", message: parts ?? message };
}
