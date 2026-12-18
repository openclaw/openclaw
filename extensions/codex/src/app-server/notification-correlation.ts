import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";

export function isCodexNotificationForTurn(
  value: JsonValue | undefined,
  threadId: string,
  turnId: string,
): boolean {
  return (
    isJsonObject(value) &&
    readCodexNotificationThreadId(value) === threadId &&
    readCodexNotificationTurnId(value) === turnId
  );
}

export function readCodexNotificationThreadId(record: JsonObject): string | undefined {
  const thread = isJsonObject(record.thread) ? record.thread : undefined;
  return normalizeOptionalString(record.threadId) ?? (thread && normalizeOptionalString(thread.id));
}

export function readCodexNotificationTurnId(record: JsonObject): string | undefined {
  return (
    (isJsonObject(record.turn) ? normalizeOptionalString(record.turn.id) : undefined) ??
    normalizeOptionalString(record.turnId)
  );
}

export function readCodexNotificationScope(value: JsonValue | undefined) {
  if (!isJsonObject(value)) {
    return {};
  }
  const threadId = readCodexNotificationThreadId(value);
  const turnId = readCodexNotificationTurnId(value);
  return { ...(threadId ? { threadId } : {}), ...(turnId ? { turnId } : {}) };
}
