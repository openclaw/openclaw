import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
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
  const record = asNullableRecord(message);
  const metadata = asNullableRecord(record?.["__openclaw"]);
  const seq = metadata?.seq;
  const identity = readSessionMessageIdentity(message);
  if (identity?.isImported && identity.externalSource) {
    return `import:${identity.externalSource}`;
  }
  const id = nativeHistoryMessageSourceId(message);
  return id
    ? `id:${id}`
    : typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0
      ? `seq:${seq}`
      : null;
}

export function nativeHistoryMessageIdentity(message: unknown): string | null {
  const sourceIdentity = nativeHistoryMessageSourceIdentity(message);
  if (!sourceIdentity) {
    return null;
  }
  const record = asNullableRecord(message);
  const metadata = asNullableRecord(record?.["__openclaw"]);
  const { recordTimestampMs: _recordTimestampMs, ...projectionMetadata } = metadata ?? {};
  const projection = { ...record };
  delete projection.openclawResponsesInputReplay;
  if (metadata) {
    projection["__openclaw"] = projectionMetadata;
  }
  return `${sourceIdentity}:${JSON.stringify(projection)}`;
}

export function prependUniqueNativeMessages(messages: unknown[], current: unknown[]): unknown[] {
  return [...uniqueIncomingNativeMessages(messages, current), ...current];
}

// Older pages usually sit below everything displayed, but a byte-limited bridge
// can leave a retained prefix older than the gap its continuation fills. Walk the
// incoming page in order: a row already displayed anchors the insertion point, and
// each unique row lands right after that anchor, so gap rows merge between the
// retained prefix and the bridged window instead of blindly at the head.
export function mergeOlderNativeMessages(
  messages: unknown[],
  current: unknown[],
): { next: unknown[]; added: unknown[] } {
  const next = [...current];
  const added: unknown[] = [];
  let anchor = -1;
  for (const { message, keep } of incomingNativeMessageDecisions(messages, current)) {
    if (keep) {
      next.splice(anchor + 1, 0, message);
      anchor += 1;
      added.push(message);
      continue;
    }
    const source = nativeHistoryMessageSourceIdentity(message);
    const identity = nativeHistoryMessageIdentity(message);
    for (let index = anchor + 1; index < next.length; index += 1) {
      if (
        nativeHistoryMessageSourceIdentity(next[index]) === source &&
        nativeHistoryMessageIdentity(next[index]) === identity
      ) {
        anchor = index;
        break;
      }
    }
  }
  return { next, added };
}

function uniqueIncomingNativeMessages(messages: unknown[], current: unknown[]): unknown[] {
  return incomingNativeMessageDecisions(messages, current)
    .filter((decision) => decision.keep)
    .map((decision) => decision.message);
}

function incomingNativeMessageDecisions(
  messages: unknown[],
  current: unknown[],
): { message: unknown; keep: boolean }[] {
  const incomingSources = new Set<string>();
  for (const message of messages) {
    const source = nativeHistoryMessageSourceIdentity(message);
    if (source) {
      incomingSources.add(source);
    }
  }
  const overlappingSources = new Set<string>();
  const duplicateCounts = new Map<string, number>();
  for (const message of current) {
    const source = nativeHistoryMessageSourceIdentity(message);
    if (!source || !incomingSources.has(source)) {
      continue;
    }
    const identity = nativeHistoryMessageIdentity(message);
    if (identity) {
      overlappingSources.add(source);
      duplicateCounts.set(identity, (duplicateCounts.get(identity) ?? 0) + 1);
    }
  }
  return messages.map((message) => {
    const source = nativeHistoryMessageSourceIdentity(message);
    if (!source || !overlappingSources.has(source)) {
      return { message, keep: true };
    }
    const identity = nativeHistoryMessageIdentity(message);
    const remaining = identity ? (duplicateCounts.get(identity) ?? 0) : 0;
    if (!identity || remaining === 0) {
      return { message, keep: true };
    }
    duplicateCounts.set(identity, remaining - 1);
    return { message, keep: false };
  });
}
