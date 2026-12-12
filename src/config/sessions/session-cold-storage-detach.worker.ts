import { requireDirectorySync, syncDirectorySync } from "../../infra/directory-durability.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import {
  hashSessionArchiveBytes,
  publishEncodedSessionTranscriptArchive,
} from "./session-accessor.sqlite-archive-artifact.js";
import type { SessionColdArchive } from "./session-accessor.sqlite-archive-types.js";
import { deleteSessionEntryRows } from "./session-accessor.sqlite-entry-store.js";
import { deleteMaterializedSessionStatePlans } from "./session-accessor.sqlite-lifecycle-state.js";
import { readSessionGenerationIdsForKeys } from "./session-accessor.sqlite-references.js";
import {
  readSessionColdChunks,
  readVerifiedSessionColdChunk,
} from "./session-cold-storage-chunks.js";
import {
  decodeSessionColdRecords,
  verifyPublishedSessionColdArchive,
} from "./session-cold-storage-codec.js";
import { prepareArchivedSessionDetachment } from "./session-cold-storage-detach-prepare.worker.js";
import { detachedSessionManifestName } from "./session-cold-storage-detached-manifest.js";
import type { SessionDetachmentCandidate } from "./session-cold-storage-selection.js";
import type { SessionEntry } from "./types.js";

export function detachArchivedSessionInTransaction(
  database: OpenClawAgentDatabase,
  storePath: string,
  candidate: SessionDetachmentCandidate,
  admissionIdentities: readonly string[],
  authorize: () => void,
): boolean {
  const prepared = prepareArchivedSessionDetachment(
    database,
    storePath,
    candidate,
    admissionIdentities,
  );
  if (!prepared) {
    authorize();
    return false;
  }
  const {
    entry,
    sessionKey,
    lastActivityAt,
    windows,
    archiveDirectory,
    plans,
    protectedIds,
    keys,
  } = prepared;
  deleteMaterializedSessionStatePlans(database, plans, protectedIds, keys, undefined, () =>
    publishDetachedSessionManifest(
      database,
      storePath,
      {
        entry,
        sessionKey,
        lastActivityAt,
        archivedAt: candidate.archived_at,
        windows,
        archiveDirectory,
      },
      authorize,
    ),
  );
  if (readSessionGenerationIdsForKeys(database, keys, { exactStoredKeys: true }).length > 0) {
    throw new Error("Archived session changed before detachment");
  }
  deleteSessionEntryRows(database, sessionKey, { deleteOwnedWindows: true, validatedEntry: entry });
  return true;
}

export function publishDetachedSessionManifest(
  database: OpenClawAgentDatabase,
  storePath: string,
  {
    entry,
    sessionKey,
    lastActivityAt,
    archivedAt,
    windows,
    archiveDirectory,
  }: {
    entry: SessionEntry;
    sessionKey: string;
    lastActivityAt: number;
    archivedAt: number;
    windows: readonly Omit<SessionColdArchive, "archive_blob">[];
    archiveDirectory: string;
  },
  authorize: () => void,
): void {
  if (windows.length === 0) {
    return;
  }
  const manifestWindows = windows.map((archive) => {
    const chunks = readSessionColdChunks(database.db, archive);
    if (
      (chunks.length ? chunks : [archive]).some(
        (file) => file.archive_name !== file.archive_sha256 + ".jsonl.zst",
      )
    ) {
      throw new Error("Cannot verify a cold transcript filename for detachment");
    }
    const files = chunks.map((chunk) => {
      verifyPublishedSessionColdArchive(storePath, chunk);
      return { sha256: chunk.archive_sha256, firstSeq: chunk.first_seq, lastSeq: chunk.last_seq };
    });
    if (files.length === 0) {
      const verified = readVerifiedSessionColdChunk(database.db, storePath, archive);
      let firstSeq: number | undefined;
      for (const record of decodeSessionColdRecords(verified.bytes, verified.archive)) {
        if (record.kind === "event") {
          firstSeq = record.row.seq;
          break;
        }
      }
      if (firstSeq === undefined) {
        throw new Error("Cold detachment requires a transcript event sequence");
      }
      files.push({ sha256: archive.archive_sha256, firstSeq, lastSeq: archive.last_seq });
    }
    return { sessionId: archive.session_id, coldArchivedAt: archive.archived_at, chunks: files };
  });
  const bytes = Buffer.from(
    JSON.stringify({
      version: 1,
      agentId: database.agentId,
      sessionKey,
      sessionId: entry.sessionId,
      createdAt: entry.createdAt,
      archivedAt,
      lastActivityAt,
      label: entry.label,
      displayName: entry.displayName,
      parentSessionKey: entry.parentSessionKey,
      windows: manifestWindows,
    }) + "\n",
  );
  const archiveName = detachedSessionManifestName(entry.sessionId);
  authorize();
  publishEncodedSessionTranscriptArchive({
    archiveDirectory,
    archiveName,
    bytes,
    sha256: hashSessionArchiveBytes(bytes),
  });
  requireDirectorySync(syncDirectorySync(archiveDirectory), "Cold detachment manifest directory");
}
