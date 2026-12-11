import fs from "node:fs";
import path from "node:path";
import { requireDirectorySync, syncDirectorySync } from "../../infra/directory-durability.js";
import { ignoreMissingPath } from "../../infra/errno.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { readRegisteredAgentDatabases } from "../../state/openclaw-agent-db-registry-listing.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { resolveSessionArtifactDirectory } from "./paths.js";
import { resolveSessionColdArchivePath } from "./session-cold-storage-codec.js";
import { readDetachedSessionColdFileNames } from "./session-cold-storage-detached-manifest.js";
import {
  readRetainedSessionColdFiles,
  SESSION_PURGE_COLD_FILES_SCOPE,
  SESSION_RESET_COLD_FILES_SCOPE,
  sessionColdResetStoreBinding,
} from "./session-cold-storage-reset-files.js";

export function hasSessionColdResetCustody(
  database: OpenClawAgentDatabase,
  archiveName?: string,
): boolean {
  const rows = getNodeSqliteKysely<DB>(database.db)
    .selectFrom("cache_entries")
    .select("key")
    .where("scope", "=", SESSION_RESET_COLD_FILES_SCOPE)
    .limit(1);
  return Boolean(
    executeSqliteQueryTakeFirstSync(
      database.db,
      archiveName === undefined ? rows : rows.where("key", "=", archiveName),
    ),
  );
}

function ownsColdDirectory(databasePath: string, cold: string, env?: NodeJS.ProcessEnv): boolean {
  const registry = readRegisteredAgentDatabases(
    { env, includeIncompatibleSchemaVersions: true },
    false,
  );
  const registered = registry.filter(({ path: store }) => {
    const directory = path.join(resolveSessionArtifactDirectory(store), "cold");
    try {
      return fs.realpathSync(directory) === cold;
    } catch (error) {
      ignoreMissingPath(error);
      return false;
    }
  });
  if (registered.length !== 1 || path.resolve(registered[0]!.path) !== databasePath) {
    return false;
  }
  const storeDirectory = path.dirname(databasePath);
  const artifactDirectory = path.dirname(cold);
  const databaseName = path.basename(databasePath);
  const candidates = new Set([storeDirectory, artifactDirectory]);
  if (path.basename(artifactDirectory) === "sessions") {
    candidates.add(path.join(path.dirname(artifactDirectory), "agent"));
  }
  for (const directory of candidates) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      ignoreMissingPath(error);
      continue;
    }
    for (const entry of entries) {
      if (!entry.name.endsWith(".sqlite") || path.join(directory, entry.name) === databasePath) {
        continue;
      }
      if (
        directory === storeDirectory &&
        entry.isFile() &&
        [
          `${databaseName}.generation-lock.sqlite`,
          `${databaseName}.generation-writer.sqlite`,
          `${databaseName}.reindex-lock.sqlite`,
        ].includes(entry.name)
      ) {
        continue;
      }
      return false;
    }
  }
  return true;
}

export function drainSessionColdPurgeInTransaction(
  database: OpenClawAgentDatabase,
  env: NodeJS.ProcessEnv | undefined,
  authorize: () => void,
): void {
  const pending = readRetainedSessionColdFiles(database, { purgeOnly: true, limit: 32 });
  if (pending.length === 0 || isPostgresSqlConnection(database.db)) {
    authorize();
    return;
  }
  const databasePath = path.resolve(database.path);
  const directory = path.join(resolveSessionArtifactDirectory(databasePath), "cold");
  const db = getNodeSqliteKysely<DB>(database.db);
  const binding = sessionColdResetStoreBinding(database);
  authorize();
  try {
    if (
      fs.realpathSync(directory) !== directory ||
      !ownsColdDirectory(databasePath, directory, env)
    ) {
      return;
    }
    const deferredAt = Date.now();
    for (const file of pending) {
      const name = file.archive_name;
      if (name !== `${file.archive_sha256}.jsonl.zst`) {
        continue;
      }
      const archivePath = resolveSessionColdArchivePath(databasePath, name);
      const referenced = [
        "session_transcript_cold_archives",
        "session_transcript_cold_archive_chunks",
      ] as const;
      const custody = db
        .updateTable("cache_entries")
        .where("scope", "=", SESSION_PURGE_COLD_FILES_SCOPE)
        .where("value_json", "=", binding)
        .where("key", "=", name);
      if (
        hasSessionColdResetCustody(database, name) ||
        referenced.some((table) =>
          executeSqliteQueryTakeFirstSync(
            database.db,
            db.selectFrom(table).select("archive_name").where("archive_name", "=", name),
          ),
        )
      ) {
        executeSqliteQuerySync(database.db, custody.set({ updated_at: deferredAt }));
        continue;
      }
      if (readDetachedSessionColdFileNames(directory).has(name)) {
        executeSqliteQuerySync(database.db, custody.set({ updated_at: deferredAt }));
        continue;
      }
      try {
        fs.unlinkSync(archivePath);
      } catch (error) {
        ignoreMissingPath(error);
      }
      requireDirectorySync(syncDirectorySync(directory), "Cold archive directory");
      executeSqliteQuerySync(
        database.db,
        db
          .deleteFrom("cache_entries")
          .where("scope", "=", SESSION_PURGE_COLD_FILES_SCOPE)
          .where("value_json", "=", binding)
          .where("key", "=", name),
      );
    }
  } catch (error) {
    ignoreMissingPath(error);
  }
}
