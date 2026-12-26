import {
  readSessionMessageIdentity,
  readSessionMessageSequence,
} from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";

export function readChatThreadMessageIdentity(message: unknown) {
  const record = asNullableRecord(message);
  const surfaceId =
    typeof record?.messageId === "string" && record.messageId.trim()
      ? record.messageId
      : record?.id;
  return readSessionMessageIdentity(message, { messageId: surfaceId });
}

export function userTurnRunId(message: unknown): string | null {
  const identity = readChatThreadMessageIdentity(message);
  return identity?.role === "user" ? identity.runId : null;
}

export function findChatSubmissionMessage(
  messages: unknown,
  runId: string | undefined,
  userRoleOnly = false,
) {
  let match = null;
  if (!runId || !Array.isArray(messages)) {
    return match;
  }
  for (const message of messages) {
    const identity = readSessionMessageIdentity(message);
    if (
      identity &&
      (!userRoleOnly || identity.role === "user") &&
      (identity.idempotencyKey === runId || identity.idempotencyKey === `${runId}:user`)
    ) {
      match = identity;
      if (identity.id !== null || identity.sequence !== null) {
        return identity;
      }
    }
  }
  return match;
}

export function nativeHistoryMessageSourceId(message: unknown): string | null {
  const id = asNullableRecord(asNullableRecord(message)?.["__openclaw"])?.id;
  return typeof id === "string" && id ? id : null;
}

export function oldestNativeHistoryMessage(messages: unknown[]): unknown {
  return messages.find(nativeHistoryMessageSourceId);
}

export function nativeHistoryMessageSourceIdentity(message: unknown): string | null {
  const identity = readSessionMessageIdentity(message);
  const imported = identity?.externalSource;
  if (imported) {
    return `import:${imported}`;
  }
  const id = nativeHistoryMessageSourceId(message);
  if (id) {
    return `id:${id}`;
  }
  const seq = identity ? identity.sequence : readSessionMessageSequence(message);
  return seq ? `seq:${seq}` : null;
}

export function nativeHistoryMessageIdentity(message: unknown): string | null {
  const sourceIdentity = nativeHistoryMessageSourceIdentity(message);
  if (!sourceIdentity) {
    return null;
  }
  const { openclawResponsesInputReplay: _replay, ...projection } = asNullableRecord(message) ?? {};
  const metadata = asNullableRecord(projection["__openclaw"]);
  if (metadata?.recordTimestampMs !== undefined) {
    const { recordTimestampMs: _timestamp, ...fields } = metadata;
    projection["__openclaw"] = fields;
  }
  return `${sourceIdentity}:${JSON.stringify(projection)}`;
}
