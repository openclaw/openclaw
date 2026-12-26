import { asNullableRecord as readRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeNullableString } from "@openclaw/normalization-core/string-coerce";

export type SessionMessageEnvelope = {
  afterSequence?: number | null;
  messageId?: unknown;
  messageSeq?: unknown;
  clientRunId?: unknown;
  runId?: unknown;
  idempotencyKey?: unknown;
};

export type SessionMessageIdentity = {
  role: string;
  id: string | null;
  sequence: number | null;
  idempotencyKey: string | null;
  receiptId?: string;
  sendId: string | null;
  runId: string | null;
  isImported: boolean;
  externalSource: string | null;
};

function readPositiveSafeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function readSessionMessageSequence(
  message: unknown,
  envelope?: SessionMessageEnvelope,
): number | null {
  return messageSequence(readRecord(readRecord(message)?.["__openclaw"]), envelope);
}

function messageSequence(
  metadata: Record<string, unknown> | null,
  envelope?: SessionMessageEnvelope,
) {
  return readPositiveSafeInteger(metadata?.seq) ?? readPositiveSafeInteger(envelope?.messageSeq);
}

export function normalizeSessionProjectionRunId(value: unknown): string | null {
  const runId = normalizeNullableString(value);
  return runId?.endsWith(":user") ? runId.slice(0, -":user".length) || null : runId;
}

export function readSessionMessageIdentity(
  message: unknown,
  envelope?: SessionMessageEnvelope,
): SessionMessageIdentity | null {
  const record = readRecord(message);
  const role = normalizeNullableString(record?.role)?.toLowerCase();
  if (!record || !role) {
    return null;
  }
  const metadata = readRecord(record["__openclaw"]);
  const importedFrom = normalizeNullableString(metadata?.importedFrom);
  const cliSessionId = normalizeNullableString(metadata?.cliSessionId);
  const externalId = normalizeNullableString(metadata?.externalId);
  let isImported = Boolean(importedFrom || cliSessionId || externalId);
  if (isImported) {
    const position = readRecord(metadata?.transcriptPosition);
    const source = normalizeNullableString(position?.source);
    const seq = position?.rawSeq;
    isImported =
      !source ||
      source.length > 128 ||
      typeof seq !== "number" ||
      !Number.isSafeInteger(seq) ||
      seq < 0;
  }
  const idempotencyKey =
    normalizeNullableString(metadata?.idempotencyKey) ??
    normalizeNullableString(record.idempotencyKey) ??
    normalizeNullableString(envelope?.idempotencyKey) ??
    normalizeNullableString(envelope?.clientRunId);
  const receiptId = !idempotencyKey && normalizeNullableString(metadata?.receiptId);
  const persistedRunId = normalizeSessionProjectionRunId(idempotencyKey);
  const envelopeRunId = normalizeSessionProjectionRunId(envelope?.runId);
  let runId = normalizeSessionProjectionRunId(metadata?.runId);
  if (role !== "assistant") {
    runId ??= persistedRunId ?? envelopeRunId;
  } else {
    runId ??=
      envelopeRunId ??
      normalizeSessionProjectionRunId(readRecord(record.openclawStreamFallback)?.runId);
    if (!runId) {
      const cli = normalizeNullableString(record.api)?.toLowerCase() === "cli";
      if (cli || !normalizeNullableString(metadata?.mirrorOrigin)) {
        runId =
          cli && persistedRunId?.startsWith("cli-assistant:")
            ? normalizeNullableString(persistedRunId.slice("cli-assistant:".length))
            : persistedRunId;
      }
    }
  }
  return {
    role,
    id: normalizeNullableString(metadata?.id) ?? normalizeNullableString(envelope?.messageId),
    sequence: messageSequence(metadata, envelope),
    idempotencyKey,
    ...(receiptId ? { receiptId } : {}),
    sendId: role === "user" ? (persistedRunId ?? runId) : null,
    runId,
    isImported,
    externalSource:
      isImported && importedFrom && cliSessionId && externalId
        ? JSON.stringify([importedFrom, cliSessionId, externalId])
        : null,
  };
}

export function readAssistantStreamSegmentIdentity(
  message: unknown,
): { itemId: string; runId?: string } | undefined {
  const record = readRecord(message);
  const fallback = readRecord(record?.openclawStreamFallback);
  const itemId = normalizeNullableString(fallback?.itemId);
  if (!itemId) {
    return undefined;
  }
  const identity = readSessionMessageIdentity(message);
  if (identity?.role !== "assistant") {
    return undefined;
  }
  const runId =
    identity.runId ??
    normalizeNullableString(record?.runId) ??
    normalizeNullableString(fallback?.runId);
  return { itemId, ...(runId ? { runId } : {}) };
}

export function isPersistedIdentity(identity: SessionMessageIdentity): boolean {
  return identity.id !== null || identity.sequence !== null;
}

export function sameTranscriptIdentity(
  left: SessionMessageIdentity | null,
  right: SessionMessageIdentity | null,
  allowPartial = false,
): boolean {
  if (!left || !right || left.role !== right.role || left.isImported !== right.isImported) {
    return false;
  }
  const leftId = left.isImported ? left.externalSource : left.id;
  const rightId = right.isImported ? right.externalSource : right.id;
  if (leftId && rightId) {
    return leftId === rightId;
  }
  return (
    (allowPartial || leftId === rightId) &&
    left.sequence !== null &&
    left.sequence === right.sequence
  );
}

export type SessionProjectionEntry = {
  message: unknown;
  identity: SessionMessageIdentity | null;
  afterSequence?: number | null;
  live: boolean;
  pending: boolean;
  pendingRunId: string | null;
};
