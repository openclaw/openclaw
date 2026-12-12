import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { syncDirectoryIfSupported } from "../../infra/directory-durability.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import {
  isOpenClawAgentDatabasePathCurrent,
  readOpenClawAgentDatabaseIdentity,
} from "../../state/openclaw-agent-db-identity.js";
import {
  retainOpenClawAgentDatabaseReadOnly,
  withOpenClawAgentDatabaseReadOnly,
  type OpenClawAgentReadOnlyDatabase,
} from "../../state/openclaw-agent-db-readonly.js";
import { resolveSessionArtifactDirectory } from "./paths.js";
import { hashSessionArchiveBytes } from "./session-accessor.sqlite-archive-artifact.js";
import {
  deleteAllSessionTranscriptArchivesInTransaction,
  readSessionTranscriptArchiveResetInventory,
} from "./session-accessor.sqlite-archive-store-kernel.js";
import type { SessionColdArchive } from "./session-accessor.sqlite-archive-types.js";
import { runExclusiveSqliteTranscriptArchiveWorker } from "./session-accessor.sqlite-archive.js";
import { readSessionStateDeleteSnapshot } from "./session-accessor.sqlite-delete-snapshot.js";
import {
  runSqliteSessionDeletionTransaction,
  withSqliteSessionDeletions,
} from "./session-accessor.sqlite-deletion.js";
import { deleteSessionEntryRows } from "./session-accessor.sqlite-entry-store.js";
import { publishCommittedSessionEntryRemoval } from "./session-accessor.sqlite-identity.js";
import {
  captureLifecycleDatabaseScope,
  getSessionKysely,
  resolveSqliteReadScope,
  runExclusiveSqliteSessionWrite,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { parseSessionEntryJson } from "./session-accessor.sqlite-status.js";
import { readSessionColdChunks } from "./session-cold-storage-chunks.js";
import { resolveSessionColdArchivePath } from "./session-cold-storage-codec.js";
import { readDetachedSessionColdFileNames } from "./session-cold-storage-detached-manifest.js";
import {
  clearRetainedSessionColdFiles,
  readRetainedSessionColdFiles,
  retainSessionColdFilesForReset,
} from "./session-cold-storage-reset-files.js";
import {
  findSiblingColdFiles,
  type SessionResetStorePaths,
} from "./session-cold-storage-reset-siblings.js";
import { sessionColdArchiveMetadataColumns } from "./session-cold-storage-state.js";
import { collectAdmissionProtectedSessionIds } from "./session-history-eviction.js";
import { deleteSessionTranscriptIndexInTransaction } from "./session-transcript-index.js";
import type { SessionStoreTarget } from "./targets-collision.js";

type SessionStoreResetScope = SessionStoreTarget & { database?: { agentId: string; path: string } };

function readResetInventory(database: OpenClawAgentReadOnlyDatabase) {
  const db = getSessionKysely(database.db);
  const cold = [];
  const retained = new Map<string, Pick<SessionColdArchive, "archive_name" | "archive_sha256">>();
  const legacyPurgeColdNames: string[] = [];
  for (const file of readRetainedSessionColdFiles(database)) {
    if (file.legacyPurge) {
      legacyPurgeColdNames.push(file.archive_name);
    } else {
      retained.set(file.archive_name, file);
    }
  }
  for (const archive of executeSqliteQuerySync(
    database.db,
    db
      .selectFrom("session_transcript_cold_archives")
      .select(sessionColdArchiveMetadataColumns)
      .orderBy("session_id"),
  ).rows) {
    const chunks = readSessionColdChunks(database.db, archive);
    cold.push({ ...archive, chunks });
    if (archive.storage === "file") {
      for (const file of chunks.length ? chunks : [archive]) {
        if (retained.get(file.archive_name)?.archive_sha256 === file.archive_sha256) {
          retained.delete(file.archive_name);
        }
      }
    }
  }
  return {
    nodes: executeSqliteQuerySync(
      database.db,
      db.selectFrom("session_nodes").selectAll().orderBy("session_key"),
    ).rows,
    transcripts: executeSqliteQuerySync(
      database.db,
      db.selectFrom("session_windows").select("session_id").orderBy("session_id"),
    ).rows.map(({ session_id }) => ({
      sessionId: session_id,
      snapshot: readSessionStateDeleteSnapshot(database.db, session_id),
    })),
    cold,
    retainedColdFiles: [...retained.values()],
    legacyPurgeColdNames,
    archives: readSessionTranscriptArchiveResetInventory(database),
  };
}

function listResetArtifacts(
  databasePath: string,
  inventory: ReturnType<typeof readResetInventory> | undefined,
  stores: SessionResetStorePaths,
) {
  const directory = resolveSessionArtifactDirectory(databasePath);
  const coldFiles = [
    ...(inventory?.retainedColdFiles ?? []),
    ...(inventory?.cold ?? [])
      .filter((archive) => archive.storage === "file")
      .flatMap<Pick<SessionColdArchive, "archive_name" | "archive_sha256">>((archive) =>
        archive.chunks.length ? archive.chunks : [archive],
      ),
  ];
  const { protectedNames, unverifiedSibling } = findSiblingColdFiles(
    databasePath,
    coldFiles.map((file) => file.archive_name),
    stores,
  );
  for (const name of inventory?.legacyPurgeColdNames ?? []) {
    protectedNames.add(name);
  }
  if (coldFiles.length > 0) {
    for (const name of readDetachedSessionColdFileNames(path.join(directory, "cold"))) {
      protectedNames.add(name);
    }
  }
  const paths = [
    ...(inventory?.archives ?? []).map(({ archive_name, archive_sha256 }) => {
      if (
        path.basename(archive_name) !== archive_name ||
        archive_name === "." ||
        archive_name === ".."
      ) {
        throw new Error(`Invalid session archive name: ${archive_name}`);
      }
      return { path: path.join(directory, archive_name), sha256: archive_sha256 };
    }),
    ...coldFiles
      .filter((file) => !unverifiedSibling && !protectedNames.has(file.archive_name))
      .map(({ archive_name, archive_sha256 }) => ({
        path: resolveSessionColdArchivePath(databasePath, archive_name),
        sha256: archive_sha256,
      })),
  ];
  const artifacts = paths
    .toSorted((a, b) => a.path.localeCompare(b.path))
    .flatMap(({ path: artifactPath, sha256 }) => {
      const artifact = fs.lstatSync(artifactPath, { throwIfNoEntry: false });
      if (!artifact) {
        return [];
      }
      if (!artifact.isFile()) {
        throw new Error(`Session reset requires an ordinary archive file: ${artifactPath}`);
      }
      const parent = fs.lstatSync(path.dirname(artifactPath));
      if (!parent.isDirectory()) {
        throw new Error(`Session reset requires an ordinary archive directory: ${artifactPath}`);
      }
      if (hashSessionArchiveBytes(fs.readFileSync(artifactPath)) !== sha256) {
        throw new Error(
          `Session archive ownership could not be verified; reset refused: ${artifactPath}`,
        );
      }
      return [
        {
          path: artifactPath,
          sha256,
          dev: artifact.dev,
          ino: artifact.ino,
          size: artifact.size,
          mtimeMs: artifact.mtimeMs,
          parentDev: parent.dev,
          parentIno: parent.ino,
        },
      ];
    });
  return { artifacts, unverifiedSibling };
}

/** Offline reset preview never creates or opens the agent database writable. */
export function previewSessionStoreReset(
  scope: SessionStoreResetScope,
  stores: SessionResetStorePaths = {},
) {
  const resolved = captureLifecycleDatabaseScope(
    resolveSqliteReadScope(scope, undefined, scope.database),
  );
  const opened = withOpenClawAgentDatabaseReadOnly(
    (database) => runSqliteReadSnapshotSync(database.db, () => readResetInventory(database)),
    toDatabaseOptions(resolved),
  );
  const inventory = opened.found ? opened.value : undefined;
  const { artifacts, unverifiedSibling } = listResetArtifacts(resolved.path, inventory, stores);
  return {
    databasePath: resolved.path,
    sessionKeys: inventory?.nodes.map((node) => node.session_key) ?? [],
    transcriptCount: inventory?.transcripts.length ?? 0,
    archiveCount:
      (inventory?.archives.length ?? 0) +
      (inventory?.cold.length ?? 0) +
      (inventory?.retainedColdFiles.length ?? 0),
    artifactPaths: artifacts.map((artifact) => artifact.path),
    unverifiedSibling,
  };
}

/** Offline full-history reset preserves auth, memory, and other agent database owners. */
export async function resetSessionStore(
  scope: SessionStoreResetScope,
  stores: Pick<SessionResetStorePaths, "configured"> = {},
): Promise<void> {
  const resolved = captureLifecycleDatabaseScope(
    resolveSqliteReadScope(scope, undefined, scope.database),
  );
  const options = toDatabaseOptions(resolved);
  const retained = retainOpenClawAgentDatabaseReadOnly(options);
  if (!retained.found) {
    return;
  }
  try {
    const inventory = runSqliteReadSnapshotSync(retained.database.db, () =>
      readResetInventory(retained.database),
    );
    const plan = listResetArtifacts(resolved.path, inventory, stores);
    const { artifacts, unverifiedSibling } = plan;
    const assertCurrent = () => {
      retained.claim.assertCurrent();
      if (!isOpenClawAgentDatabasePathCurrent(retained.database)) {
        throw new Error("Session reset database was replaced");
      }
    };
    const coldDirectory = path.join(resolveSessionArtifactDirectory(resolved.path), "cold");
    const removeArtifacts = () => {
      for (const [index, artifact] of artifacts.entries()) {
        try {
          assertCurrent();
          const current = fs.lstatSync(artifact.path, { throwIfNoEntry: false });
          if (!current) {
            continue;
          }
          const parent = fs.lstatSync(path.dirname(artifact.path));
          if (
            !current.isFile() ||
            !parent.isDirectory() ||
            parent.dev !== artifact.parentDev ||
            parent.ino !== artifact.parentIno ||
            current.dev !== artifact.dev ||
            current.ino !== artifact.ino ||
            current.size !== artifact.size ||
            current.mtimeMs !== artifact.mtimeMs ||
            hashSessionArchiveBytes(fs.readFileSync(artifact.path)) !== artifact.sha256
          ) {
            throw new Error(`Session archive changed during reset: ${artifact.path}`);
          }
          if (
            path.dirname(artifact.path) === coldDirectory &&
            readDetachedSessionColdFileNames(coldDirectory).has(path.basename(artifact.path))
          ) {
            continue;
          }
          fs.unlinkSync(artifact.path);
        } catch (cause) {
          throw new Error(
            `Session history was reset, but archive cleanup is incomplete. Remaining paths: ${artifacts
              .slice(index)
              .map((item) => item.path)
              .join(", ")}`,
            { cause },
          );
        }
      }
    };
    const entries = inventory.nodes.flatMap((row) => {
      const entry = parseSessionEntryJson(row);
      return entry ? [{ sessionKey: row.session_key, entry }] : [];
    });
    const identity = readOpenClawAgentDatabaseIdentity(retained.database).identity;
    await withSqliteSessionDeletions(
      resolved,
      entries,
      (assertDeletionCurrent) =>
        runExclusiveSqliteTranscriptArchiveWorker(() =>
          runExclusiveSqliteSessionWrite(
            resolved,
            async () => {
              assertCurrent();
              assertDeletionCurrent();
              if (!isDeepStrictEqual(listResetArtifacts(resolved.path, inventory, stores), plan)) {
                throw new Error(
                  "Session archives changed during reset; retry after other work stops",
                );
              }
              runSqliteSessionDeletionTransaction((database) => {
                assertCurrent();
                assertDeletionCurrent();
                if (
                  readOpenClawAgentDatabaseIdentity(database).identity !== identity ||
                  !isDeepStrictEqual(readResetInventory(database), inventory)
                ) {
                  throw new Error(
                    "Session history changed during reset; retry after other work stops",
                  );
                }
                if (
                  collectAdmissionProtectedSessionIds({ database, storePath: scope.storePath })
                    .size > 0
                ) {
                  throw new Error("Cannot reset session history while session work is in flight");
                }
                // Preserve live files as retryable cleanup before the window cascade removes their descriptors.
                for (const archive of inventory.cold) {
                  retainSessionColdFilesForReset(database, archive, archive.chunks);
                }
                for (const { sessionId } of inventory.transcripts) {
                  deleteSessionTranscriptIndexInTransaction(database.db, sessionId);
                }
                for (const row of inventory.nodes) {
                  deleteSessionEntryRows(database, row.session_key, { deleteOwnedWindows: true });
                }
                deleteAllSessionTranscriptArchivesInTransaction(database);
              }, options);
              for (const { sessionKey, entry } of entries) {
                publishCommittedSessionEntryRemoval(
                  parseAgentSessionKey(sessionKey)?.agentId ?? resolved.agentId,
                  identity,
                  entry.sessionId,
                  [sessionKey],
                );
              }
              removeArtifacts();
              if (unverifiedSibling) {
                throw new Error(
                  `Session history was reset. Cold files were kept for retry. ${unverifiedSibling}`,
                );
              }
              if (
                inventory.retainedColdFiles.length ||
                inventory.cold.some((archive) => archive.storage === "file")
              ) {
                // Retry the directory sync even when a previous attempt already unlinked the files.
                const directory = path.join(resolveSessionArtifactDirectory(resolved.path), "cold");
                if (fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
                  await syncDirectoryIfSupported(directory);
                }
              }
              runSqliteSessionDeletionTransaction(clearRetainedSessionColdFiles, options);
            },
            "session.agent-purge.commit",
          ),
        ),
      {
        additionalIdentities: [
          ...inventory.nodes.map((row) => row.session_key),
          ...inventory.transcripts.map(({ sessionId }) => sessionId),
        ],
      },
    );
  } finally {
    retained.claim.release();
  }
}
