import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { nativeHistoryMessageSourceId } from "../../lib/chat/history-message-identity.ts";
import { visibleChatHistoryMessages } from "../../lib/chat/message-visibility.ts";
import { parseAgentSessionKey } from "../../lib/sessions/session-key.ts";
import { chatHistoryRequestParams } from "./chat-history-request-params.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";

type ColdHistoryClient = Pick<GatewayBrowserClient, "hello" | "request">;
type ColdHistoryResult = ChatHistoryResult & { sessionKey?: string };

type ColdAdmissionReceipt = {
  sessionId: string;
  expectedLeafEntryId: string;
  lastSeenMessageId: string;
};
const admissionReceipts = new WeakMap<
  ColdHistoryClient,
  {
    key: string;
    current: () => boolean;
    receipt: ColdAdmissionReceipt;
  }
>();

export function readColdAdmissionReceipt(
  client: ColdHistoryClient & Pick<GatewayBrowserClient, "recoveryScope">,
  sessionKey: string,
) {
  const saved = admissionReceipts.get(client);
  return saved?.key === sessionKey &&
    client.recoveryScope === client.hello?.auth?.recoveryScope &&
    saved.current()
    ? saved.receipt
    : undefined;
}

/** A keyed read never substitutes for foreground history or its live subscription. */
export function readColdStartHistory(
  client: ColdHistoryClient,
  hint: string | undefined,
  pipeline = false,
) {
  const hello = client.hello;
  if ((!hello && !pipeline) || !hint || !parseAgentSessionKey(hint)) {
    return undefined;
  }
  const abort = new AbortController();
  // The sessionKey form of chat.startup does not subscribe to session events.
  const pending = client
    .request<ColdHistoryResult>(
      "chat.startup",
      chatHistoryRequestParams("chat.startup", hint, undefined, undefined, [], undefined, true),
      { signal: abort.signal, timeoutMs: 10_000, pipelineColdStartupRead: pipeline },
    )
    .catch(() => undefined);
  let claimed = false;
  return async (resolvedKey: string, isCurrent: () => boolean): Promise<unknown[] | undefined> => {
    if (claimed) {
      return undefined;
    }
    claimed = true;
    const acceptedHello = client.hello;
    if (
      resolvedKey !== hint ||
      !acceptedHello ||
      (hello && hello !== acceptedHello) ||
      !isCurrent()
    ) {
      abort.abort();
      return undefined;
    }
    const reply = await pending;
    if (
      client.hello !== acceptedHello ||
      !isCurrent() ||
      reply?.sessionKey !== hint ||
      reply.sessionInfo?.key !== hint ||
      reply.windowReset ||
      !Array.isArray(reply.messages)
    ) {
      return undefined;
    }
    const sessionId = reply.sessionId;
    const expectedLeafEntryId = reply.sessionInfo.activeLeafEntryId;
    const lastSeenMessageId = nativeHistoryMessageSourceId(
      visibleChatHistoryMessages(reply.messages).at(-1),
    );
    const recoveryScope = acceptedHello.auth?.recoveryScope;
    if (
      recoveryScope &&
      typeof sessionId === "string" &&
      sessionId.trim() &&
      reply.sessionInfo.sessionId === sessionId &&
      typeof expectedLeafEntryId === "string" &&
      expectedLeafEntryId.trim() &&
      lastSeenMessageId
    ) {
      admissionReceipts.set(client, {
        key: hint,
        current: () => isCurrent() && client.hello === acceptedHello,
        receipt: { sessionId, expectedLeafEntryId, lastSeenMessageId },
      });
    }
    return reply.messages;
  };
}
