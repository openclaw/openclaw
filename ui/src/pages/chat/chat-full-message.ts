import {
  GatewayProtocolRequestError,
  GatewayProtocolRequestTimeoutError,
} from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isGatewaySessionTargetChangedError } from "../../lib/gateway-errors.ts";
import { resolveAssistantReplyPhase } from "./chat-assistant-reply.ts";
import { requestOlderChatHistoryPage } from "./chat-history-request.ts";
import { isChatHistoryDenied } from "./chat-history-retry.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import {
  resolveCappedMessageId,
  resolveSourceMessageId,
  savedReplyIdentity,
} from "./chat-message-recovery.ts";
import type { FullMessageCache } from "./chat-pane-sidebar-layout.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { isKeyedAssistantStreamFallbackMessage } from "./chat-thread-run-identity.ts";
import type { SidebarFullMessageLoader } from "./components/chat-sidebar-content-types.ts";

const cappedId = (row: unknown) => resolveCappedMessageId(row, "assistant");

export async function loadAnchoredMessage(
  state: ChatPageHost,
  scope: FullMessageCache,
  source: unknown,
  owns: () => boolean,
  params: Parameters<SidebarFullMessageLoader>[0] & { sessionId: string },
): ReturnType<SidebarFullMessageLoader> {
  const { sessionKey, agentId, sessionId, messageId, maxChars } = params;
  const client = state.client;
  const leaf = state.chatDisplayedLeafEntryId;
  const identity = savedReplyIdentity(source);
  const prompt =
    asOptionalRecord(source)?.role === "user" &&
    resolveCappedMessageId(source, "user") === messageId;
  const current = () =>
    owns() &&
    state.chatMessages.includes(source) &&
    !chatHistoryRequests(state).windowReset?.isCurrent();
  if (
    !client ||
    !(identity || prompt) ||
    !current() ||
    resolveSourceMessageId(source) !== messageId
  ) {
    return null;
  }
  const key =
    sessionId === scope.sessionId && scope.lifecycleRevision !== undefined
      ? JSON.stringify([messageId, maxChars, identity, leaf])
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
  let prefix: unknown[] | undefined;
  if (identity) {
    const anchor = { sessionId, messageId, maxChars: 500_000 };
    try {
      const page = await requestOlderChatHistoryPage(client, sessionKey, agentId, anchor, current);
      const { messages: rows, sessionInfo } = page;
      const pageLeaf =
        sessionInfo?.sessionId === sessionId ? sessionInfo.activeLeafEntryId : undefined;
      if (
        !current() ||
        page.windowReset ||
        (page.sessionId !== undefined && page.sessionId !== sessionId) ||
        (leaf !== undefined && pageLeaf !== undefined && pageLeaf !== leaf) ||
        (rows?.length &&
          (page.sessionId !== sessionId ||
            !rows.every((row) => savedReplyIdentity(row) === identity)))
      ) {
        return null;
      }
      if (rows?.length) {
        if (!rows.some(cappedId)) {
          return accept(rows.length === 1 ? rows[0] : rows);
        }
        prefix = rows.slice(0, -1);
      }
    } catch (error) {
      if (
        !current() ||
        isChatHistoryDenied(error) ||
        (error instanceof GatewayProtocolRequestError &&
          (isGatewaySessionTargetChangedError(error, "chat.history") ||
            error.message === "sessionId does not belong to sessionKey")) ||
        !(
          error instanceof GatewayProtocolRequestTimeoutError ||
          (error instanceof GatewayProtocolRequestError &&
            ["UNAVAILABLE", "INVALID_REQUEST", "NOT_FOUND"].includes(error.gatewayCode))
        )
      ) {
        return null;
      }
    }
  }
  const result = await client.request<Awaited<ReturnType<SidebarFullMessageLoader>>>(
    "chat.message.get",
    params,
  );
  if (!current() || Array.isArray(result?.message)) {
    return null;
  }
  const message = result?.ok ? asOptionalRecord(result.message) : undefined;
  const returnedId = resolveSourceMessageId(message);
  const returnedIdentity = savedReplyIdentity(message);
  if (
    (returnedId && returnedId !== messageId) ||
    (returnedIdentity && returnedIdentity !== identity) ||
    (message && message.role !== asOptionalRecord(source)?.role)
  ) {
    return null;
  }
  const verified = returnedIdentity === identity;
  if (prefix?.length && verified && Array.isArray(message?.content) && !cappedId(message)) {
    if (prefix.every((row) => isKeyedAssistantStreamFallbackMessage(row) && !cappedId(row))) {
      const offset = prefix.flatMap((row) => asOptionalRecord(row)?.content ?? []).length;
      const tail = { ...message, content: message.content.slice(offset) };
      if (tail.content.length && resolveAssistantReplyPhase(tail) === "final_answer") {
        return accept([...prefix, tail]);
      }
    }
  }
  return prompt && message ? accept(message) : result;
}

function cacheable(value: unknown) {
  const row = asOptionalRecord(value);
  const meta = asOptionalRecord(row?.["__openclaw"]);
  return row && !meta?.importedFrom && !meta?.truncated && row.stopReason !== "error";
}
