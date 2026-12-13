import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { normalizeNullableString } from "@openclaw/normalization-core/string-coerce";

export type WebPushCompletion = {
  agentId: string;
  sessionKey: string;
  runId: string;
  messageId: string;
};

export function completionMessageId(message: unknown): string | undefined {
  const identity = readSessionMessageIdentity(message);
  if (!identity || identity.role !== "assistant" || identity.isImported) {
    return undefined;
  }
  return encodeCompletionMessageId(identity.idempotencyKey, identity.id);
}

export function encodeCompletionMessageId(key: unknown, rowId: unknown): string | undefined {
  const idempotencyKey = normalizeNullableString(key);
  const id = normalizeNullableString(rowId);
  return idempotencyKey ? `key:${idempotencyKey}` : id ? `id:${id}` : undefined;
}

export function webPushCompletionInput(value: WebPushCompletion, profileId: string): string {
  return JSON.stringify([profileId, value.agentId, value.sessionKey, value.runId, value.messageId]);
}

export async function webPushCompletionKey(
  value: WebPushCompletion,
  profileId: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(webPushCompletionInput(value, profileId)),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
