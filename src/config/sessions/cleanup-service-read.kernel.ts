import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import {
  parseCleanupDirectSessionKey,
  shouldPreserveSessionCleanupEntry,
} from "./cleanup-service-read.policy.js";
import type {
  SessionCleanupReadInput,
  SessionCleanupReadResult,
} from "./cleanup-service-read.types.js";
import { readSessionStateDeleteSnapshot } from "./session-accessor.sqlite-delete-snapshot.js";
import { readSessionEntryStore } from "./session-accessor.sqlite-entry-inventory.js";
import { listSqliteSessionEntriesForCleanup } from "./session-accessor.sqlite-entry-list.read.js";
import { findTranscriptEventInDatabase } from "./session-accessor.sqlite-read.js";
import { readWithCanonicalSessionReaderContinuation } from "./session-canonical-key.js";

function isTranscriptMessageRole(role: unknown): boolean {
  return (
    role === "user" ||
    role === "assistant" ||
    role === "tool" ||
    role === "toolResult" ||
    role === "system"
  );
}

function isTranscriptMessageRecord(entry: unknown): boolean {
  if (!isRecord(entry)) {
    return false;
  }
  const record = entry;
  if (record.type === "message") {
    return true;
  }
  if (
    record.type === undefined &&
    isRecord(record.message) &&
    isTranscriptMessageRole(record.message.role)
  ) {
    return true;
  }
  return record.type === undefined && isTranscriptMessageRole(record.role);
}

export function readSessionCleanupSnapshotInDatabase(
  database: Parameters<typeof listSqliteSessionEntriesForCleanup>[0],
  request: Pick<SessionCleanupReadInput, "removal" | "target" | "fixMissing" | "continuation">,
): Omit<SessionCleanupReadResult, "retainedArtifactPaths"> {
  const read = () => {
    const entries = listSqliteSessionEntriesForCleanup(database, request.removal !== undefined);
    const missing: SessionCleanupReadResult["missing"] = [];
    if (request.fixMissing) {
      for (const { sessionKey, entry } of entries) {
        if (shouldPreserveSessionCleanupEntry(sessionKey, entry)) {
          continue;
        }
        if (!entry.sessionId) {
          if (!parseAgentSessionKey(sessionKey)) {
            missing.push({
              sessionKey,
              expectedEntry: entry,
              archiveRemovedTranscript: true,
            });
          }
          continue;
        }
        try {
          if (
            findTranscriptEventInDatabase(
              database,
              entry.sessionId,
              isTranscriptMessageRecord,
              undefined,
              { malformed: "throw" },
            )
          ) {
            continue;
          }
          missing.push({
            sessionKey,
            expectedEntry: entry,
            archiveRemovedTranscript: true,
            expectedTranscriptSnapshot: readSessionStateDeleteSnapshot(
              database.db,
              entry.sessionId,
            ),
          });
        } catch {
          continue;
        }
      }
    }
    if (request.removal) {
      const keys = new Set(missing.map(({ sessionKey }) => sessionKey));
      if (request.removal.fixDmScope) {
        for (const { sessionKey, entry } of entries) {
          if (
            entry.archivedAt === undefined &&
            parseCleanupDirectSessionKey(sessionKey, request.target.agentId)
          ) {
            keys.add(sessionKey);
          }
        }
      }
      const store = keys.size ? readSessionEntryStore(database, { sessionKeys: [...keys] }) : {};
      for (const removal of missing) {
        const expected = store[removal.sessionKey];
        if (!expected) {
          throw new Error("Session cleanup lost a selected entry");
        }
        removal.expectedEntry = expected;
      }
      return { kind: "session-cleanup" as const, store, missing };
    }
    const store = Object.fromEntries(entries.map(({ sessionKey, entry }) => [sessionKey, entry]));
    return { kind: "session-cleanup" as const, store, missing };
  };
  return readWithCanonicalSessionReaderContinuation(database, request.continuation, () =>
    (request.fixMissing || request.removal) && !database.db.isTransaction
      ? runSqliteReadSnapshotSync(database.db, read)
      : read(),
  );
}
