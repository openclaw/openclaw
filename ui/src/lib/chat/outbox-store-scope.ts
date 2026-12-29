import { matrixDmThreadEventId } from "@openclaw/session-url-contract";
import { readOfflineStorageScope, type OfflineStorageClient } from "../../app/boot-record.ts";
import {
  DEFAULT_AGENT_ID,
  DEFAULT_MAIN_KEY,
  parseAgentSessionKey,
  resolveStoredUiConversationIdentity,
  resolveUiConversationIdentity,
  type UiSessionDefaultsHost,
} from "../sessions/session-key.ts";
import type { ChatQueueItem } from "./chat-types.ts";

export type ComposerStorageTarget = {
  key: string;
  legacyKey: string;
  previousKey: string;
  blobKey: string;
  gatewayOwner: string;
  legacyOwnerIsUnambiguous: boolean;
  recoveryScope?: string;
  unscopedKey: string;
  unavailable?: boolean;
};

export type StoredChatOutboxScope = {
  sessionKey: string;
  agentId?: string;
};

export const UNRESOLVED_GLOBAL_AGENT_SCOPE = "@unresolved";

export function storedChatOutboxScopeKey(scope: StoredChatOutboxScope): string {
  const normalizedSessionKey = scope.sessionKey.trim().toLowerCase();
  const agentScope =
    scope.agentId ??
    parseAgentSessionKey(scope.sessionKey)?.agentId ??
    (normalizedSessionKey === "global" || normalizedSessionKey === DEFAULT_MAIN_KEY
      ? UNRESOLVED_GLOBAL_AGENT_SCOPE
      : DEFAULT_AGENT_ID);
  return `${scope.sessionKey}\u0000agent:${agentScope}`;
}

export const CHAT_DRAFT_PREFIX = "\u0000draft:";

export function needsSeparateDraftKey(sessionKey: string): boolean {
  const eventId = sessionKey.includes("$") && matrixDmThreadEventId(sessionKey);
  return Boolean(
    eventId && eventId.toLowerCase() !== eventId.toUpperCase() && parseAgentSessionKey(sessionKey),
  );
}

export function resolveChatDraftScope(
  host: UiSessionDefaultsHost,
  sessionKey: string,
  agentId?: string,
): StoredChatOutboxScope {
  return needsSeparateDraftKey(sessionKey.trim())
    ? resolveUiConversationIdentity(host, sessionKey, agentId)
    : resolveStoredUiConversationIdentity(host, sessionKey, agentId);
}

export function storedChatDraftScopeKey(scope: StoredChatOutboxScope): string {
  const key = storedChatOutboxScopeKey(scope);
  return needsSeparateDraftKey(scope.sessionKey) ? CHAT_DRAFT_PREFIX + key : key;
}

export function storedQuestionDraftScopeKey(scopeKey: string): string {
  const prefix = `chat:v3:${CHAT_DRAFT_PREFIX}`;
  return scopeKey.startsWith(prefix)
    ? `questions:v1:chat:v3:${scopeKey.slice(prefix.length).toLowerCase()}`
    : `questions:v1:${scopeKey}`;
}

type RecoveryHost = {
  client?: OfflineStorageClient | null;
  connected?: boolean;
  settings?: { gatewayUrl?: string | null };
};
export function outboxStorageScope(host: RecoveryHost): string | undefined {
  const owner = readOfflineStorageScope(host);
  return owner
    ? JSON.stringify([host.settings?.gatewayUrl?.trim() || "default", owner])
    : undefined;
}

export function outboxPayloadCanRecover(host: RecoveryHost, item: ChatQueueItem): boolean {
  return (
    (!item.storageScope || item.storageScope === outboxStorageScope(host)) &&
    (!item.attachmentPayload ||
      item.attachmentPayload.recoveryScope === readOfflineStorageScope(host))
  );
}

export function outboxPayloadMatchesOwner(host: RecoveryHost, item: ChatQueueItem): boolean {
  return Boolean(item.storageScope && outboxPayloadCanRecover(host, item));
}
