import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  CHAT_PENDING_INPUT_MESSAGE_PREFIX,
  CHAT_MESSAGE_MAX_CHARS,
} from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import { removePrivateChatDisplay } from "../../lib/chat/private-command-display.ts";
import { uiConversationMatches } from "../../lib/sessions/session-key.ts";
import { requestOlderChatHistoryPage } from "./chat-history-request.ts";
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

const isCapped = (row: unknown) => Boolean(resolveCappedMessageId(row, "assistant"));
function blockCount(rows: unknown[]) {
  return rows.flatMap((row) => asOptionalRecord(row)?.content ?? []).length;
}

export async function loadFullMessage(
  state: ChatPageHost,
  scope: FullMessageCache,
  isCurrent: () => boolean,
  request: Parameters<SidebarFullMessageLoader>[0],
): ReturnType<SidebarFullMessageLoader> {
  const { source, ...params } = request;
  const { sessionKey, agentId, messageId } = params;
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
  let partial: unknown[] | undefined;
  if (owned && sessionId && !request.sessionId && identity) {
    const anchor = { sessionId, messageId, maxChars: 500_000 };
    const result = await requestOlderChatHistoryPage(client, sessionKey, agentId, anchor, current);
    const rows = result.messages;
    if (
      !current() ||
      result.windowReset ||
      historySessionId(result) !== sessionId ||
      (leaf !== undefined &&
        Object.hasOwn(result.sessionInfo ?? {}, "activeLeafEntryId") &&
        (result.sessionInfo?.activeLeafEntryId ?? null) !== leaf) ||
      !rows?.length ||
      !rows.every((row) => savedReplyIdentity(row) === identity)
    ) {
      return null;
    }
    if (!rows.some(isCapped)) {
      return { ok: true, message: rows.length === 1 ? rows[0] : rows };
    }
    partial = rows;
  }
  const result = await client.request<Awaited<ReturnType<SidebarFullMessageLoader>>>(
    "chat.message.get",
    { ...params, ...(sessionId ? { sessionId } : {}), maxChars },
  );
  if (!current() || Array.isArray(result?.message)) {
    return null;
  }
  const message = result?.ok ? asOptionalRecord(result.message) : undefined;
  if (partial && partial.length > 1 && Array.isArray(message?.content)) {
    const before = partial.slice(0, partial.findIndex(isCapped));
    const after = partial.slice(partial.findLastIndex(isCapped) + 1);
    const content = message.content.slice(
      blockCount(before),
      message.content.length - blockCount(after),
    );
    if (!content.length || message.role !== "assistant" || isCapped(message)) {
      return null;
    }
    const first = asOptionalRecord(partial.find(isCapped));
    const meta = { ...asOptionalRecord(first?.["__openclaw"]) };
    delete meta.truncated;
    delete meta.reason;
    const restored = { ...(after.length ? first : message), content, __openclaw: meta };
    return { ok: true, message: [...before, restored, ...after] };
  }
  if (
    key &&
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
  const candidates = props.messages.filter((entry) => resolveSourceMessageId(entry) === messageId);
  const oversized = candidates.find(
    (entry) => asOptionalRecord(asOptionalRecord(entry)?.["__openclaw"])?.reason === "oversized",
  );
  const source = oversized ?? candidates.find(isCapped);
  const record = asOptionalRecord(source);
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
