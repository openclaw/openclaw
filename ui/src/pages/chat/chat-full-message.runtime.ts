import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { CHAT_PENDING_INPUT_MESSAGE_PREFIX } from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { uiConversationMatches } from "../../lib/sessions/session-key.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";
import type { SidebarFullMessageLoader } from "./components/chat-sidebar-content-types.ts";

const DETAIL_FULL_MESSAGE_MAX_CHARS = 500_000;

type FullMessageScope = ReturnType<typeof readSidebarFullMessageScope>;

function readSidebarFullMessageScope(state: ChatPageHost, gateway: ApplicationGateway) {
  const auth = gateway.snapshot.hello?.auth;
  const session = selectedChatSessionRow(state);
  return {
    owner: gatewayPresentationScope(gateway),
    sessionKey: state.sessionKey,
    agentId: resolveChatAgentId(state),
    sessionId: session?.sessionId,
    displayedSessionId: state.currentSessionId ?? undefined,
    lifecycleRevision: session?.lifecycleRevision,
    authorizationKey: JSON.stringify([
      state.mediaPolicyEpoch ?? 0,
      auth?.role,
      (auth?.scopes ?? []).toSorted(),
    ]),
  };
}

type FullMessageCache = FullMessageScope & {
  messages: Map<string, Awaited<ReturnType<SidebarFullMessageLoader>>>;
};
const fullMessageCaches = new WeakMap<object, FullMessageCache>();

function currentFullMessageCache(
  state: ChatPageHost,
  gateway: ApplicationGateway,
): FullMessageCache {
  const scope = readSidebarFullMessageScope(state, gateway);
  const cache = fullMessageCaches.get(state);
  if (
    cache &&
    cache.owner === scope.owner &&
    cache.sessionKey === scope.sessionKey &&
    cache.agentId === scope.agentId &&
    cache.sessionId === scope.sessionId &&
    cache.displayedSessionId === scope.displayedSessionId &&
    cache.lifecycleRevision === scope.lifecycleRevision &&
    cache.authorizationKey === scope.authorizationKey
  ) {
    return cache;
  }
  const next: FullMessageCache = { ...scope, messages: new Map() };
  fullMessageCaches.set(state, next);
  return next;
}

export async function loadFullMessage(
  state: ChatPageHost,
  gateway: ApplicationGateway,
  request: Parameters<SidebarFullMessageLoader>[0],
) {
  if (!state.client || !state.connected) {
    return null;
  }
  const client = state.client;
  const generation = state.connectionEpoch;
  const scope = currentFullMessageCache(state, gateway);
  const maxChars = request.maxChars ?? DETAIL_FULL_MESSAGE_MAX_CHARS;
  const pendingInput = request.messageId.startsWith(CHAT_PENDING_INPUT_MESSAGE_PREFIX);
  const sameConversation = uiConversationMatches(
    state,
    scope.sessionKey,
    request.sessionKey,
    request.agentId,
    scope.agentId,
  );
  const sessionId =
    request.sessionId ??
    (sameConversation && !pendingInput && scope.displayedSessionId !== scope.sessionId
      ? scope.displayedSessionId
      : undefined);
  const cacheable =
    !pendingInput &&
    sameConversation &&
    scope.sessionId !== undefined &&
    scope.sessionId === scope.displayedSessionId &&
    (sessionId === undefined || sessionId === scope.sessionId) &&
    scope.lifecycleRevision !== undefined;
  const key = JSON.stringify([scope.sessionKey, scope.agentId, request.messageId, maxChars]);
  const cached = cacheable ? scope.messages.get(key) : undefined;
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
  if (
    !state.connected ||
    state.client !== client ||
    state.connectionEpoch !== generation ||
    currentFullMessageCache(state, gateway) !== scope
  ) {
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
    if (scope.messages.size >= 16) {
      scope.messages.delete(scope.messages.keys().next().value!);
    }
    scope.messages.set(key, result);
  }
  return result;
}
