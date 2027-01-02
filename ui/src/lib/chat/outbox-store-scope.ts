import { readOfflineStorageScope, type OfflineStorageClient } from "../../app/boot-record.ts";
import {
  DEFAULT_AGENT_ID,
  DEFAULT_MAIN_KEY,
  parseAgentSessionKey,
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

type RecoveryHost = {
  client?: OfflineStorageClient | null;
  connected?: boolean;
  settings?: { gatewayUrl?: string | null };
};
export function outboxStorageScopeKey(host: RecoveryHost, owner: string): string {
  return JSON.stringify([host.settings?.gatewayUrl?.trim() || "default", owner]);
}

export function outboxStorageScope(host: RecoveryHost): string | undefined {
  const owner = readOfflineStorageScope(host);
  return owner ? outboxStorageScopeKey(host, owner) : undefined;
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
