import type {
  SessionEntry,
  SessionLeafControl,
  SessionMessageEntry,
} from "../../agents/sessions/session-manager-types.js";
import { carriesCompactionSummaryUsage } from "../../sessions/compaction-attempt-receipt.js";
import {
  deferOpenClawAgentPostCommitPublication,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import type {
  SessionTranscriptContextVersion,
  SessionTranscriptWriteScope,
} from "./session-accessor.sqlite-contract.js";
import { readSessionEntryRow } from "./session-accessor.sqlite-entry-store.js";
import {
  moveCopiedCollectionReceipts,
  type ReadCopiedReceiptCounts,
} from "./session-accessor.sqlite-pending-input-receipts.js";
import { withSessionPendingInputRelocation } from "./session-accessor.sqlite-pending-inputs.js";
import { preparePriorWorkspaceRewriteInTransaction } from "./session-accessor.sqlite-prior-workspace.js";
import { createTranscriptIdentityReader } from "./session-accessor.sqlite-read.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { appendTranscriptMessageInTransaction } from "./session-accessor.sqlite-transcript-message-append.js";
import { readTranscriptContextVersionInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import {
  appendTranscriptEventInTransaction,
  sanitizeTranscriptMessageForStorage,
} from "./session-accessor.sqlite-transcript-store.js";
import { resolveTranscriptAppendRefusal } from "./session-accessor.sqlite-transcript-write-guard.js";
import { readMessageIdempotencyKey } from "./transcript-message-identity.js";
import {
  assertOwnedTranscriptWriteCommit,
  SessionTranscriptWriterClaimReboundError,
  withOwnedSessionTranscriptWriterFence,
} from "./transcript-write-context.js";

/** The session owner prepares payloads; the transaction checks their source version once. */
export function prepareTranscriptRewriteSync(
  scope: SessionTranscriptWriteScope,
  assertActive: () => void,
  loadedVersion: SessionTranscriptContextVersion | undefined,
  admit?: (stage: "transaction" | "commit") => void,
  preparation?: {
    messagesAlreadyRedacted: true;
    readReceiptCounts: ReadCopiedReceiptCounts;
    scheduleProjectionReconcile?: boolean;
    onProjectionReconcileNeeded?: () => void;
  },
): (
  entries: Array<SessionEntry | SessionLeafControl>,
  sources: ReadonlyMap<string, SessionEntry>,
  adopt: (version: SessionTranscriptContextVersion) => void,
) => void {
  const fencedScope = withOwnedSessionTranscriptWriterFence(scope);
  const resolved = resolveSqliteTranscriptScope(fencedScope);
  const options = toDatabaseOptions(resolved);
  const database = openOpenClawAgentDatabase(options);
  if (database.db.isTransaction) {
    throw new Error(
      "Transcript rewrite must own its commit; run it outside the active transaction",
    );
  }
  assertActive();
  assertOwnedTranscriptWriteCommit(fencedScope);
  const conflict = () => new Error("Session transcript changed before rewrite publication");
  if (!loadedVersion) {
    throw conflict();
  }
  return (entries, sources, adopt) => {
    // A savepoint cannot own admission validation or publication at a later outer commit.
    if (openOpenClawAgentDatabase(options).db.isTransaction) {
      throw new Error(
        "Transcript rewrite must own its commit; run it outside the active transaction",
      );
    }
    // Worker rewrites retain the host's prepared bytes; diagnostic redaction is not idempotent.
    if (!preparation?.messagesAlreadyRedacted) {
      for (const entry of entries) {
        if (entry.type === "message") {
          entry.message = sanitizeTranscriptMessageForStorage(entry.message);
        }
      }
    }
    let committedVersion: SessionTranscriptContextVersion;
    runOpenClawAgentWriteTransaction(
      (current) => {
        admit?.("transaction");
        // Custody stages commit first; insert observers must also see the committed manager view.
        // The version is assigned before COMMIT; rollback discards this publication.
        if (!deferOpenClawAgentPostCommitPublication(current, () => adopt(committedVersion))) {
          throw new Error("Transcript rewrite requires a commit publication");
        }
        assertActive();
        assertOwnedTranscriptWriteCommit(fencedScope);
        const fresh = readSessionEntryRow(current, resolved.sessionKey);
        const refusal = resolveTranscriptAppendRefusal(fresh?.entry, resolved, fencedScope);
        if (refusal) {
          throw new SessionTranscriptWriterClaimReboundError(refusal);
        }
        const currentVersion = readTranscriptContextVersionInTransaction(
          current,
          resolved.sessionId,
        );
        if (
          currentVersion.generation !== loadedVersion.generation ||
          currentVersion.rawSeq !== loadedVersion.rawSeq ||
          currentVersion.updatedAt !== loadedVersion.updatedAt
        ) {
          throw conflict();
        }
        const priorWorkspace =
          fresh?.entry?.priorWorkspace &&
          preparePriorWorkspaceRewriteInTransaction(current, resolved);
        const copies: { sourceId: string; copyId: string }[] = [];
        const userCopies = new Map<string, SessionMessageEntry>();
        // The existing append/relocation owners participate in the same transaction.
        // Interruption rolls back entries, key ownership, and receipt publications together.
        for (const entry of entries) {
          assertActive();
          assertOwnedTranscriptWriteCommit(fencedScope);
          if (entry.type === "message") {
            const source = sources.get(entry.id);
            if (!source) {
              throw new Error("Transcript rewrite message has no source entry");
            }
            const result = withSessionPendingInputRelocation(
              source.id,
              entry.message,
              () =>
                appendTranscriptMessageInTransaction(
                  current,
                  resolved,
                  {
                    eventId: entry.id,
                    parentId: entry.parentId,
                    now: Date.parse(entry.timestamp),
                    message: entry.message,
                    appendMode: entry.appendMode,
                    supersedesEntryId: source.id,
                    idempotencyLookup: "caller-checked",
                  },
                  undefined,
                  preparation,
                )?.result,
            );
            if (!result?.appended || result.messageId !== entry.id) {
              throw new Error("Transcript rewrite message was not appended");
            }
            entry.message = result.message;
            // The loaded view must match the committed row for later source comparisons.
            entry.supersedesEntryId = source.id;
            copies.push({ sourceId: source.id, copyId: entry.id });
            if (entry.message.role === "user" && readMessageIdempotencyKey(entry.message)) {
              userCopies.set(source.id, entry);
            }
          } else {
            const source = sources.get(entry.id);
            if (source && carriesCompactionSummaryUsage(source)) {
              Object.assign(entry, { supersedesEntryId: source.id });
            }
            if (!appendTranscriptEventInTransaction(current, resolved, entry, preparation)) {
              throw new Error("Transcript rewrite entry was not appended");
            }
          }
        }
        moveCopiedCollectionReceipts(current, resolved, userCopies, preparation?.readReceiptCounts);
        if (priorWorkspace) {
          const identity = createTranscriptIdentityReader(current, resolved.sessionId);
          priorWorkspace.commitCopies(
            copies.flatMap(({ sourceId, copyId }) => {
              const source = identity(sourceId);
              const copy = identity(copyId);
              return source && copy ? [{ sourceSeq: source.seq, seq: copy.seq }] : [];
            }),
          );
        }
        assertActive();
        assertOwnedTranscriptWriteCommit(fencedScope);
        committedVersion = readTranscriptContextVersionInTransaction(current, resolved.sessionId);
        admit?.("commit");
      },
      options,
      { operationLabel: "session.transcript.prepare-rewrite" },
    );
  };
}
