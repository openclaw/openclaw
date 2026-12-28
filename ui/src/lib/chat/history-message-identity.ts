import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { readTranscriptDisplayPosition } from "../../../../src/chat/transcript-display-position.js";
import { previewCachedSender } from "./sender-label.ts";

export function readChatThreadMessageIdentity(message: unknown) {
  const record = asNullableRecord(message);
  const surfaceId =
    typeof record?.messageId === "string" && record.messageId.trim()
      ? record.messageId
      : record?.id;
  return readSessionMessageIdentity(message, { messageId: surfaceId });
}

/** Causal boundaries follow execution ownership, which can differ from the submit key. */
export function userTurnRunId(message: unknown): string | null {
  const identity = readChatThreadMessageIdentity(message);
  return identity?.role === "user" ? identity.runId : null;
}

/** Submission proof uses the recorded key, never execution correlation. */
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
      // A durable user receipt supersedes a local display copy in the same batch.
      if (identity.id !== null || identity.sequence !== null) {
        return identity;
      }
    }
  }
  return match;
}

/** Gateway anchor IDs also belong to roleless status and compaction rows. */
export function nativeHistoryMessageSourceId(message: unknown): string | null {
  const id = asNullableRecord(asNullableRecord(message)?.["__openclaw"])?.id;
  return typeof id === "string" && id ? id : null;
}

/** Raw loaded rows retain the sources rendered inside activity summaries. */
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
  // History timestamps and provider replay data are not display identity.
  // Keep every other projection byte so siblings from one transcript row stay distinct.
  return `${sourceIdentity}:${JSON.stringify(projection)}`;
}

// Exact anchor reads sit outside the contiguous cursor window. Remember only
// those row objects until an older page supplies their canonical placement.
const detachedRows = new WeakSet<object>();

// Only the exact preview object can recover its original, and only under the
// full generation + presentation receipt of the saved page.
const previewSources = new WeakMap<object, { revision: string; original: unknown }>();
export function previewHistoryRow(row: unknown, revision?: string): unknown {
  const preview = previewCachedSender(row);
  if (preview !== row && preview && typeof preview === "object") {
    if (revision) {
      previewSources.set(preview, { revision, original: row });
    }
    if (row && typeof row === "object" && detachedRows.has(row)) {
      detachedRows.add(preview);
    }
  }
  return preview;
}

export function historyRowForRevision(row: unknown, revision?: string): unknown {
  const saved = revision && row && typeof row === "object" ? previewSources.get(row) : undefined;
  return saved && saved.revision === revision ? saved.original : row;
}

export function detachedHistoryPrefix(messages: unknown[]): number {
  let start = 0;
  for (const row of messages) {
    const record = asNullableRecord(row);
    if (!record || !detachedRows.has(record)) {
      break;
    }
    start++;
  }
  return start;
}

export function prependRecoveredHistory(rows: unknown[], tail: unknown[]): unknown[] {
  for (const row of rows) {
    const record = asNullableRecord(row);
    if (record) {
      detachedRows.add(record);
    }
  }
  return [...rows, ...tail];
}

function placement(row: unknown) {
  return readTranscriptDisplayPosition(
    asNullableRecord(asNullableRecord(row)?.["__openclaw"])?.transcriptPosition,
  );
}

/** A duplicate live envelope replaces the object, not the recovered occurrence. */
export function retainRecoveredPlacement(current: unknown[], incoming: object): void {
  const count = detachedHistoryPrefix(current);
  if (!count) {
    return;
  }
  const live = placement(incoming);
  if (!live) {
    return;
  }
  for (let i = 0; i < count; i++) {
    const held = placement(current[i]);
    if (held?.source === live.source && held.rawSeq === live.rawSeq) {
      detachedRows.add(incoming);
      return;
    }
  }
}

/** A contiguous page owns every projection of a recovered source, including
 * activity resolved only on this wider page. Ordinary overlaps match by occurrence. */
export function mergeOlderHistory(messages: unknown[], current: unknown[]) {
  const incoming = new Set(messages.map(nativeHistoryMessageSourceIdentity));
  const detached = detachedHistoryPrefix(current);
  const held: unknown[] = [];
  const replaced = new Set<string>();
  const overlapping = new Set<string>();
  const matches = new Map<string, number>();
  for (const [index, message] of current.entries()) {
    const source = nativeHistoryMessageSourceIdentity(message);
    if (index < detached) {
      if (source && incoming.has(source)) {
        replaced.add(source);
      } else {
        held.push(message);
      }
    } else if (source && incoming.has(source)) {
      overlapping.add(source);
      const identity = nativeHistoryMessageIdentity(message);
      if (identity) {
        matches.set(identity, (matches.get(identity) ?? 0) + 1);
      }
    }
  }
  const added: unknown[] = [];
  const page = messages.filter((row) => {
    const source = nativeHistoryMessageSourceIdentity(row);
    if (source && replaced.has(source)) {
      return true;
    }
    if (source && overlapping.has(source)) {
      const key = nativeHistoryMessageIdentity(row);
      const remaining = key && matches.get(key);
      if (key && remaining) {
        matches.set(key, remaining - 1);
        return false;
      }
    }
    added.push(row);
    return true;
  });
  const tail = detached ? current.slice(detached) : current;
  return { messages: [...held, ...page, ...tail], added };
}

export function prependUniqueNativeMessages(messages: unknown[], current: unknown[]): unknown[] {
  return mergeOlderHistory(messages, current).messages;
}
