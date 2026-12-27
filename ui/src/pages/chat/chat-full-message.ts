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
import { isOversized, resolveCappedMessageId, savedReplyKey } from "./chat-message-recovery.ts";
import type { FullMessageCache } from "./chat-pane-sidebar-layout.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { persistedMessageEntryId } from "./chat-thread-item-identity.ts";
import type { SidebarFullMessageLoader } from "./components/chat-sidebar-content-types.ts";
import type { projectTranscriptRecovery } from "./components/chat-transcript-recovery.ts";

const cappedId = (row: unknown) =>
  resolveCappedMessageId(row, asOptionalRecord(row)?.role === "user" ? "user" : "assistant");

export async function loadFullMessage(
  state: ChatPageHost,
  client: NonNullable<ChatPageHost["client"]>,
  scope: FullMessageCache,
  isCurrent: () => boolean,
  request: Parameters<SidebarFullMessageLoader>[0],
): ReturnType<SidebarFullMessageLoader> {
  const { source, ...params } = request;
  const { sessionKey, agentId, messageId } = params;
  const leaf = state.chatDisplayedLeafEntryId;
  const current = () =>
    isCurrent() &&
    (!source || (state.chatMessages.includes(source) && state.chatDisplayedLeafEntryId === leaf));
  if (!current()) {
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
  const identity = savedReplyKey(source);
  const key =
    (!source || (identity && !request.sessionId)) &&
    owned &&
    sameTranscript &&
    scope.sessionId !== undefined &&
    (sessionId === undefined || sessionId === scope.sessionId) &&
    scope.lifecycleRevision !== undefined
      ? JSON.stringify({ messageId, maxChars, identity, leaf: identity && leaf })
      : null;
  const cached = key && scope.messages.get(key);
  if (cached) {
    return cached;
  }
  const accept = (message: unknown) => {
    const result = { ok: true, message };
    if (key && [message].flat().every(cacheable)) {
      if (scope.messages.size >= 16) {
        scope.messages.delete(scope.messages.keys().next().value!);
      }
      scope.messages.set(key, result);
    }
    return result;
  };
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
      !rows.every((row) => savedReplyKey(row) === identity)
    ) {
      return null;
    }
    if (!rows.some(cappedId)) {
      return accept(rows.length === 1 ? rows[0] : rows);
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
  if (partial && partial.length > 1 && message) {
    const blocks = message.content;
    if (!Array.isArray(blocks) || message.role !== "assistant" || cappedId(message)) {
      return null;
    }
    const widths = partial.map((row) =>
      cappedId(row) ? null : [asOptionalRecord(row)?.content ?? []].flat().length,
    );
    const count = widths.filter((width) => width === null).length;
    const missing =
      (blocks.length - widths.reduce<number>((sum, width) => sum + (width ?? 0), 0)) / count;
    if (missing < 1 || (count > 1 && missing !== 1)) {
      return null;
    }
    let offset = 0;
    for (const [i, row] of partial.entries()) {
      const start = offset;
      offset += widths[i] ?? missing;
      if (widths[i] !== null) {
        continue;
      }
      const entry = asOptionalRecord(row);
      const meta = { ...asOptionalRecord(entry?.["__openclaw"]) };
      delete meta.truncated;
      delete meta.reason;
      const original = i === partial.length - 1 ? message : entry;
      partial[i] = { ...original, content: blocks.slice(start, offset), __openclaw: meta };
    }
    return accept(partial);
  }
  return message && (!source || savedReplyKey(message) === identity) ? accept(message) : result;
}

function cacheable(value: unknown) {
  const row = asOptionalRecord(value);
  const meta = asOptionalRecord(row?.["__openclaw"]);
  const failed = row?.role === "assistant" && row.stopReason === "error";
  return row && !failed && !meta?.importedFrom && meta?.truncated !== true;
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
  const candidates = props.messages.filter((row) => cappedId(row) === messageId);
  const oversized = candidates.find(isOversized);
  const source = oversized ?? candidates[0];
  const role = asOptionalRecord(source)?.role;
  const persisted = persistedMessageEntryId(source) === messageId;
  const anchored = oversized && persisted && savedReplyKey(source);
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
  if (!message || !current() || (role === "user" && message.role !== "user")) {
    return;
  }
  if (persisted && role === message.role && (role === "assistant" || role === "user")) {
    props.displayFacts?.forRow(messageId)?.write({
      recoveredMessage: {
        source: extractTextCached(source) ?? "",
        message: parts ? parts.map(retainMessage) : retainMessage(message),
      },
    });
  }
  return { markdown: extractTextCached(message) ?? "", message: parts ?? message };
}
