import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { CHAT_PENDING_INPUT_MESSAGE_PREFIX } from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import { uiConversationMatches } from "../../lib/sessions/session-key.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";
import type { SidebarFullMessageLoader } from "./components/chat-sidebar-content-types.ts";

const DETAIL_FULL_MESSAGE_MAX_CHARS = 500_000;

export async function loadFullMessage(
  state: ChatPageHost,
  request: Parameters<SidebarFullMessageLoader>[0],
  messages: Map<string, Awaited<ReturnType<SidebarFullMessageLoader>>>,
  current: () => boolean,
) {
  if (!state.client || !current()) {
    return null;
  }
  const client = state.client;
  const session = selectedChatSessionRow(state);
  const displayedSessionId = state.currentSessionId ?? undefined;
  const maxChars = request.maxChars ?? DETAIL_FULL_MESSAGE_MAX_CHARS;
  const pendingInput = request.messageId.startsWith(CHAT_PENDING_INPUT_MESSAGE_PREFIX);
  const sameConversation = uiConversationMatches(
    state,
    state.sessionKey,
    request.sessionKey,
    request.agentId,
    resolveChatAgentId(state),
  );
  const sessionId =
    request.sessionId ??
    (sameConversation && !pendingInput && displayedSessionId !== session?.sessionId
      ? displayedSessionId
      : undefined);
  const cacheable =
    !pendingInput &&
    sameConversation &&
    session?.sessionId !== undefined &&
    session.sessionId === displayedSessionId &&
    (sessionId === undefined || sessionId === session.sessionId) &&
    session.lifecycleRevision !== undefined;
  const key = JSON.stringify([request.messageId, maxChars]);
  const cached = cacheable ? messages.get(key) : undefined;
  if (cached) {
    return cached;
  }
  const result = await client.request<Awaited<ReturnType<SidebarFullMessageLoader>>>(
    "chat.message.get",
    {
      sessionKey: request.sessionKey,
      ...(request.agentId ? { agentId: request.agentId } : {}),
      ...(sessionId ? { sessionId } : {}),
      messageId: request.messageId,
      maxChars,
    },
  );
  if (!current()) {
    return null;
  }
  const message = asOptionalRecord(result?.message);
  const metadata = asOptionalRecord(message?.["__openclaw"]);
  if (
    cacheable &&
    result?.ok &&
    message &&
    !metadata?.importedFrom &&
    !(message.role === "user" && metadata?.truncated === true) &&
    !(message.role === "assistant" && message.stopReason === "error")
  ) {
    if (messages.size >= 16) {
      messages.delete(messages.keys().next().value!);
    }
    messages.set(key, result);
  }
  return result;
}
