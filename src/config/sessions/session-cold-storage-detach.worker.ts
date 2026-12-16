import { isDeepStrictEqual } from "node:util";
import { requireDirectorySync, syncDirectorySync } from "../../infra/directory-durability.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db.js";
import {
  hashSessionArchiveBytes,
  publishEncodedSessionTranscriptArchive,
} from "./session-accessor.sqlite-archive-artifact.js";
import type { SessionColdArchive } from "./session-accessor.sqlite-archive-types.js";
import { deleteSessionEntryRows } from "./session-accessor.sqlite-entry-store.js";
import { deleteSqliteSessionStateRows } from "./session-accessor.sqlite-lifecycle-state.js";
import {
  readSessionColdChunks,
  readVerifiedSessionColdChunk,
} from "./session-cold-storage-chunks.js";
import {
  decodeSessionColdRecords,
  resolveSessionColdArchivePath,
  sessionColdFileRevision,
  verifyPublishedSessionColdArchive,
} from "./session-cold-storage-codec.js";
import { prepareArchivedSessionDetachment } from "./session-cold-storage-detach-prepare.worker.js";
import { detachedSessionManifestName } from "./session-cold-storage-detached-manifest.js";
import type { SessionDetachmentCandidate } from "./session-cold-storage-selection.js";
import type { SessionEntry } from "./types.js";

export function prepareColdDetachmentInWorker(
  options: OpenClawAgentDatabaseOptions & { path: string },
  candidate: SessionDetachmentCandidate,
  assertCurrent?: () => void,
) {
  const opened = withOpenClawAgentDatabaseReadOnly(
    (database) =>
      runSqliteReadSnapshotSync(database.db, () => {
        const selected = prepareArchivedSessionDetachment(
          database,
          options.path,
          candidate,
          [],
          false,
          assertCurrent,
        );
        if (!selected) {
          return undefined;
        }
        const fileRevisions = new Map<string, string>();
        const manifest = buildDetachedSessionManifest(
          database,
          options.path,
          {
            ...selected,
            archivedAt: candidate.archived_at,
          },
          (archiveName, verify) => {
            assertCurrent?.();
            const filename = resolveSessionColdArchivePath(options.path, archiveName);
            const revision = sessionColdFileRevision(filename);
            const result = verify();
            if (sessionColdFileRevision(filename) !== revision) {
              throw new Error("Cold transcript archive changed during detachment preparation");
            }
            fileRevisions.set(filename, revision);
            return result;
          },
        );
        return { selected, manifest, fileRevisions };
      }),
    options,
  );
  return opened.found ? opened.value : undefined;
}

export type PreparedColdDetachment = ReturnType<typeof prepareColdDetachmentInWorker>;

export function detachArchivedSessionInTransaction(
  database: OpenClawAgentDatabase,
  storePath: string,
  candidate: SessionDetachmentCandidate,
  prepared: PreparedColdDetachment,
  authorize: () => void,
  assertCurrent?: () => void,
): boolean {
  const current =
    prepared &&
    prepareArchivedSessionDetachment(database, storePath, candidate, [], true, assertCurrent);
  if (!prepared || !current || !isDeepStrictEqual(current, prepared.selected)) {
    authorize();
    return false;
  }
  for (const [index, archive] of current.windows.entries()) {
    assertCurrent?.();
    if (
      readSessionColdChunks(database.db, archive).length !== prepared.manifest.chunkCounts[index]
    ) {
      authorize();
      return false;
    }
  }
  for (const [filename, revision] of prepared.fileRevisions) {
    assertCurrent?.();
    if (sessionColdFileRevision(filename) !== revision) {
      authorize();
      return false;
    }
  }
  authorize();
  publishPreparedDetachedManifest(prepared.manifest);
  for (const archive of current.windows) {
    deleteSqliteSessionStateRows(database, archive.session_id);
  }
  deleteSessionEntryRows(database, current.sessionKey, {
    deleteOwnedWindows: true,
    validatedEntry: current.entry,
  });
  return true;
}

type DetachedSessionManifestInput = {
  entry: SessionEntry;
  sessionKey: string;
  lastActivityAt: number;
  archivedAt: number;
  windows: readonly Omit<SessionColdArchive, "archive_blob">[];
  archiveDirectory: string;
};

function buildDetachedSessionManifest(
  database: Pick<OpenClawAgentDatabase, "db" | "agentId">,
  storePath: string,
  {
    entry,
    sessionKey,
    lastActivityAt,
    archivedAt,
    windows,
    archiveDirectory,
  }: DetachedSessionManifestInput,
  verifyFile: <T>(archiveName: string, verify: () => T) => T,
) {
  const chunkCounts: number[] = [];
  const manifestWindows = windows.map((archive) => {
    const chunks = readSessionColdChunks(database.db, archive);
    chunkCounts.push(chunks.length);
    if (
      (chunks.length ? chunks : [archive]).some(
        (file) => file.archive_name !== file.archive_sha256 + ".jsonl.zst",
      )
    ) {
      throw new Error("Cannot verify a cold transcript filename for detachment");
    }
    const files = chunks.map((chunk) => {
      verifyFile(chunk.archive_name, () => verifyPublishedSessionColdArchive(storePath, chunk));
      return { sha256: chunk.archive_sha256, firstSeq: chunk.first_seq, lastSeq: chunk.last_seq };
    });
    if (files.length === 0) {
      const verified = verifyFile(archive.archive_name, () =>
        readVerifiedSessionColdChunk(database.db, storePath, archive),
      );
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
  return {
    archiveDirectory,
    archiveName,
    bytes,
    sha256: hashSessionArchiveBytes(bytes),
    chunkCounts,
  };
}

function publishPreparedDetachedManifest(
  manifest: ReturnType<typeof buildDetachedSessionManifest>,
) {
  publishEncodedSessionTranscriptArchive(manifest);
  requireDirectorySync(
    syncDirectorySync(manifest.archiveDirectory),
    "Cold detachment manifest directory",
  );
}

export function publishDetachedSessionManifest(
  database: OpenClawAgentDatabase,
  storePath: string,
  input: DetachedSessionManifestInput,
  authorize: () => void,
): void {
  if (input.windows.length === 0) {
    return;
  }
  const manifest = buildDetachedSessionManifest(database, storePath, input, (_name, verify) =>
    verify(),
  );
  authorize();
  publishPreparedDetachedManifest(manifest);
}
