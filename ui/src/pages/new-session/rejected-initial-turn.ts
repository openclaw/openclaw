import type { ApplicationContext } from "../../app/context.ts";
import { t } from "../../i18n/index.ts";
import type { ChatAttachment, HumanMention } from "../../lib/chat/chat-types.ts";
import { outboxStorageScope } from "../../lib/chat/outbox-store-scope.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { normalizeAgentId, resolveUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { admitStoredChatComposerQueueItemResult } from "../chat/composer-queue-persistence.ts";
import { prepareInitialTurnHandoff } from "../chat/initial-turn-handoff.ts";

export function retainRejectedInitialTurn(options: {
  agentId: string;
  attachments: ChatAttachment[];
  context: ApplicationContext;
  error: string;
  message: string;
  mentions?: readonly HumanMention[];
  sessionKey: string;
  sessionId?: string;
  widgetPrompt?: true;
  retryAfter?: Promise<boolean>;
}): boolean {
  const gateway = options.context.gateway.snapshot;
  const widgetPrompt: true | undefined = options.widgetPrompt === true ? true : undefined;
  const rejectedItem = {
    id: generateUUID(),
    text: options.message,
    ...(options.mentions?.length ? { mentions: options.mentions } : {}),
    attachments: options.attachments,
    createdAt: Date.now(),
    kind: "queued" as const,
    refreshSessions: true,
    sendAttempts: 1,
    sendError: options.error,
    sendState: "failed" as const,
    sessionKey: options.sessionKey,
    sessionId: options.sessionId,
    ...(widgetPrompt ? { widgetPrompt } : {}),
    agentId: normalizeAgentId(options.agentId),
  };
  const host = {
    settings: options.context.gateway.connection,
    client: gateway.client,
    connected: gateway.phase === "connected",
    assistantAgentId: gateway.assistantAgentId,
    agentsList: options.context.agents.state.agentsList,
    hello: gateway.hello,
  };
  const ownedItem = {
    ...rejectedItem,
    storageScope: outboxStorageScope(host),
    routingSessionKey: resolveUiConversationIdentity(host, options.sessionKey, rejectedItem.agentId)
      .sessionKey,
  };
  const admission = {
    ...captureChatOutboxAdmission(host, rejectedItem.sessionKey, rejectedItem.agentId),
    scope: { sessionKey: rejectedItem.sessionKey, agentId: rejectedItem.agentId },
    awaitingDefaults: false,
  };
  const result = admitStoredChatComposerQueueItemResult(host, admission, ownedItem);
  if (result === "unverified") {
    showToast({ severity: "error", message: t("chat.queue.admissionUnverified") });
    // Storage owns serialized attachments. Let the creator release resident
    // previews, without creating a second send identity or memory handoff.
    return false;
  }
  const persisted = result === "admitted";
  if (!persisted || options.retryAfter) {
    prepareInitialTurnHandoff(
      options.sessionKey,
      { ...ownedItem, sendRunId: generateUUID() },
      options.retryAfter,
    );
  }
  return !persisted;
}
