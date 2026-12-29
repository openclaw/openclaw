import type { TranscriptEntryAnchor } from "../../config/sessions/session-accessor.js";
import type {
  SessionTranscriptContextVersion,
  TranscriptMessageAppendResult,
  TranscriptWriteSnapshot,
} from "../../config/sessions/session-accessor.sqlite-contract.js";
import type { SessionActorAppendCommitted } from "../../config/sessions/session-actor-contract.js";
import { normalizeTranscriptJsonValue } from "../../config/sessions/transcript-json-normalize.js";
import { isIndexedSessionEntry } from "./session-manager-codec.js";
import type {
  AppendPersistenceOptions,
  SessionEntry,
  SessionMessageEntry,
} from "./session-manager-types.js";
import type { PreparedSessionTranscriptReload } from "./session-manager-view-types.js";
import { shareSessionSystemPrompt } from "./system-prompt-pool.js";

export type PersistRecordResult =
  | undefined
  | {
      anchor?: TranscriptEntryAnchor;
      lifecycleRevision?: string;
      appended: boolean;
      adoptedMessageId?: string;
      effectiveParentId: string | null;
      reloadAfterAppend?: boolean;
    };

export type PersistWorkerRecordResult = {
  result: PersistRecordResult;
  reload?: PreparedSessionTranscriptReload;
  committedVersion: SessionTranscriptContextVersion;
  viewFailure?: Error;
  modelPromptProjection?: NonNullable<
    SessionActorAppendCommitted["modelPromptProjection"]
  >["result"];
};

export type PersistRecordOptions = AppendPersistenceOptions & {
  expectedMutationAt?: number | null;
};

export function transcriptAppendNeedsReload(
  before: SessionTranscriptContextVersion,
  loaded: SessionTranscriptContextVersion | undefined,
  adoptedMessage = false,
): boolean {
  return (
    loaded !== undefined &&
    (before.generation !== loaded.generation ||
      before.rawSeq !== loaded.rawSeq ||
      (adoptedMessage && before.updatedAt !== loaded.updatedAt))
  );
}

export function adoptCommittedMessagePayload(
  entry: SessionMessageEntry,
  receipt: TranscriptMessageAppendResult<SessionMessageEntry["message"]>,
  idempotencyLookup: AppendPersistenceOptions["idempotencyLookup"],
): string | null {
  if (receipt.effectiveParentId === undefined) {
    throw new Error(`Session transcript parent entry was not persisted: ${entry.id}`);
  }
  entry.message = receipt.message;
  if (
    receipt.messageId !== entry.id &&
    !(
      entry.message.role === "user" &&
      "idempotencyKey" in entry.message &&
      typeof entry.message.idempotencyKey === "string" &&
      entry.message.idempotencyKey.length > 0 &&
      idempotencyLookup !== "caller-checked"
    )
  ) {
    throw new Error(`Session transcript parent entry was not persisted: ${entry.id}`);
  }
  if (idempotencyLookup === "caller-checked" && !receipt.appended) {
    throw new Error(`Session transcript append was not persisted: ${entry.id}`);
  }
  return receipt.effectiveParentId;
}

export function canonicalizeSessionEntry<T extends SessionEntry>(entry: T): T {
  const canonicalEntry = normalizeTranscriptJsonValue(entry, "");
  if (!isIndexedSessionEntry(canonicalEntry) || canonicalEntry.type !== entry.type) {
    throw new Error(`Invalid session transcript entry: ${entry.type}`);
  }
  // SAFETY: Manager-built envelopes retain T's checked discriminant; the codec validates their JSON storage shape.
  return shareSessionSystemPrompt(canonicalEntry) as T;
}

export function adoptPersistedMessage(
  entry: SessionMessageEntry,
  snapshot: TranscriptWriteSnapshot<
    TranscriptMessageAppendResult<SessionMessageEntry["message"]> | undefined
  >,
  idempotencyLookup: AppendPersistenceOptions["idempotencyLookup"],
  loadedVersion: SessionTranscriptContextVersion | undefined,
): Exclude<PersistRecordResult, undefined> {
  const { result } = snapshot;
  if (!result) {
    throw new Error(`Session transcript message was not persisted: ${entry.id}`);
  }
  const effectiveParentId = adoptCommittedMessagePayload(entry, result, idempotencyLookup);
  const adoptedMessageId = result.messageId === entry.id ? undefined : result.messageId;
  if (adoptedMessageId && !result.anchor) {
    throw new Error(`Session transcript anchor was not returned: ${adoptedMessageId}`);
  }
  const reloadAfterAppend =
    result.appended &&
    transcriptAppendNeedsReload(snapshot.before, loadedVersion, adoptedMessageId !== undefined);
  return {
    ...(adoptedMessageId ? { adoptedMessageId } : {}),
    ...(result.anchor ? { anchor: result.anchor } : {}),
    lifecycleRevision: snapshot.lifecycleRevision,
    appended: result.appended,
    effectiveParentId,
    ...(reloadAfterAppend ? { reloadAfterAppend: true } : {}),
  };
}
