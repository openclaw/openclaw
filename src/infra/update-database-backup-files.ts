import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { ignoreMissingPath } from "./errno.js";
import { sameFileMutationFingerprint } from "./file-descriptor.js";
import { openNodeSqliteDatabase, resolveExistingSqliteFileUri } from "./node-sqlite.js";
import { SqliteWalCheckpointBusyError, truncateSqliteWal } from "./sqlite-wal-checkpoint.js";

export async function prepareRestorableDatabaseFiles(
  databases: readonly string[],
  stopped = false,
) {
  const identities = await inspectRestorableDatabaseFiles(databases);
  const checkpointed = new Set<string>();
  if (!stopped) {
    return { identities, checkpointed };
  }
  const walSources = databases.filter(
    (file) => identities.has(`${file}-wal`) && !identities.has(`${file}-journal`),
  );
  for (const file of walSources) {
    using database = openNodeSqliteDatabase(resolveExistingSqliteFileUri(file));
    try {
      truncateSqliteWal(database, file);
      checkpointed.add(file);
    } catch (error) {
      if (!(error instanceof SqliteWalCheckpointBusyError)) {
        throw error;
      }
    }
  }
  return {
    identities: walSources.length ? await inspectRestorableDatabaseFiles(databases) : identities,
    checkpointed,
  };
}

export async function inspectRestorableDatabaseFiles(
  databases: readonly string[],
  previous?: ReadonlyMap<string, BigIntStats>,
  stopped = false,
) {
  const identities = new Map<string, BigIntStats>();
  for (const database of databases) {
    for (const suffix of ["", "-wal", "-journal"]) {
      const file = `${database}${suffix}`;
      const info = await fs
        .lstat(file, { bigint: true })
        .catch(suffix ? ignoreMissingPath : undefined);
      if (!info) {
        continue;
      }
      if (!info.isFile() || info.nlink !== 1n) {
        throw new Error(
          `Update database rollback requires a regular file with one link: ${file}. Resolve database aliases before retrying; the databases have not been migrated.`,
        );
      }
      const before = previous?.get(file);
      if (
        before &&
        !(stopped ? sameFileMutationFingerprint(before, info) : sameFileIdentity(before, info))
      ) {
        throw new Error(`Update database file changed during backup: ${file}.`);
      }
      if (suffix !== "-wal" || info.size !== 0n) {
        identities.set(file, info);
      }
    }
  }
  if (stopped && previous) {
    const changed = [...previous.keys(), ...identities.keys()].find(
      (file) => previous.has(file) !== identities.has(file),
    );
    if (changed) {
      throw new Error(`Update database journal state changed during stopped backup: ${changed}.`);
    }
  }
  return identities;
}
