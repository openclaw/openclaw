import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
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

export function readWebPushCompletion(value: unknown): WebPushCompletion | undefined {
  const record = asNullableRecord(value);
  const fields = ["agentId", "sessionKey", "runId", "messageId"] as const;
  if (
    !record ||
    !fields.every(
      (key) =>
        typeof record[key] === "string" && record[key].length > 0 && record[key].length <= 1024,
    )
  ) {
    return undefined;
  }
  return {
    agentId: String(record.agentId),
    sessionKey: String(record.sessionKey),
    runId: String(record.runId),
    messageId: String(record.messageId),
  };
}

export function webPushCompletionKey(value: WebPushCompletion): string {
  return JSON.stringify([value.agentId, value.sessionKey, value.runId, value.messageId]);
}
