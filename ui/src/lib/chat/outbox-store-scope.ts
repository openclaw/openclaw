import { readOfflineStorageScope, type OfflineStorageClient } from "../../app/boot-record.ts";
import {
  DEFAULT_AGENT_ID,
  DEFAULT_MAIN_KEY,
  parseAgentSessionKey,
} from "../sessions/session-key.ts";
import { isCapturedInterrupt } from "./chat-queue-order.ts";
import type { ChatQueueItem } from "./chat-types.ts";
import { recordingTarget } from "./recording-target.ts";

export type ComposerStorageTarget = {
  key: string;
  gatewayOwner: string;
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
function scopeKey(host: RecoveryHost, owner: string, interrupt?: boolean): string {
  const gateway = host.settings?.gatewayUrl?.trim() || "default";
  return JSON.stringify(interrupt ? [gateway, owner, "interrupt"] : [gateway, owner]);
}

export function outboxStorageScope(host: RecoveryHost, interrupt?: boolean): string | undefined {
  const owner = readOfflineStorageScope(host);
  return owner ? scopeKey(host, owner, interrupt) : undefined;
}

export function outboxPayloadMatchesOwner(
  host: RecoveryHost,
  item: ChatQueueItem,
  mode?: "recovery" | { reconnecting: string },
): boolean {
  const owner = typeof mode === "object" ? mode.reconnecting : readOfflineStorageScope(host);
  const { storageScope, attachmentPayload } = item;
  if (attachmentPayload && attachmentPayload.recoveryScope !== owner) {
    return false;
  }
  if (!storageScope) {
    return mode === "recovery";
  }
  return Boolean(
    owner &&
    (storageScope === scopeKey(host, owner) ||
      ((isCapturedInterrupt(item) || Boolean(recordingTarget(item.attachments))) &&
        storageScope === scopeKey(host, owner, true))),
  );
}
