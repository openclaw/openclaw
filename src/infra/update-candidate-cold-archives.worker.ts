import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resolveSessionColdArchivePath } from "../config/sessions/session-cold-storage-codec.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import { isHardlinkFallbackError } from "./directory-durability.js";
import { isMissingPathError } from "./errno.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "./kysely-sync.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import { tryInspectSqliteReadOnlyInProcess } from "./sqlite-readonly-inspection.js";
import { withPreparedSqliteSnapshot } from "./sqlite-readonly-location-cleanup.js";
import { prepareSqliteReadOnlyLocationInProcess } from "./sqlite-readonly-location.js";
import type { StateDatabaseDiscovery } from "./update-candidate-paths.js";
import { updateStateDatabaseExists } from "./update-candidate-state.sizes.js";

function readColdArchiveNames(database: DatabaseSync): string[] {
  if (!tableExists(database, "session_transcript_cold_archives")) {
    return [];
  }
  const db =
    getNodeSqliteKysely<
      Pick<DB, "session_transcript_cold_archives" | "session_transcript_cold_archive_chunks">
    >(database);
  let query = db
    .selectFrom("session_transcript_cold_archives as archive")
    .select("archive.archive_name")
    .where("archive.storage", "=", "file");
  if (tableExists(database, "session_transcript_cold_archive_chunks")) {
    query = query
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("session_transcript_cold_archive_chunks as chunk")
              .select("chunk.session_id")
              .whereRef("chunk.session_id", "=", "archive.session_id"),
          ),
        ),
      )
      .unionAll(
        db
          .selectFrom("session_transcript_cold_archive_chunks as chunk")
          .innerJoin(
            "session_transcript_cold_archives as archive",
            "archive.session_id",
            "chunk.session_id",
          )
          .select("chunk.archive_name")
          .where("archive.storage", "=", "file"),
      );
  }
  return [...new Set(executeSqliteQuerySync(database, query).rows.map((row) => row.archive_name))];
}

export async function measureColdArchiveBytes(
  databases: ReadonlyMap<string, StateDatabaseDiscovery>,
  stagingRoot: string,
): Promise<{ bytes: number; warnings: string[] }> {
  const measured = new Set<string>();
  const missing: string[] = [];
  let bytes = 0;
  for (const { spellings } of databases.values()) {
    const file = spellings[0];
    if (!(await updateStateDatabaseExists(file))) {
      continue;
    }
    let names = tryInspectSqliteReadOnlyInProcess(file, readColdArchiveNames)?.value;
    if (!names) {
      const prepared = await prepareSqliteReadOnlyLocationInProcess(file, stagingRoot);
      names = await withPreparedSqliteSnapshot(
        prepared,
        (location) => {
          using database = openNodeSqliteDatabase(location, { readOnly: true });
          return readColdArchiveNames(database);
        },
        { cleanupFailure: "warn" },
      );
    }
    for (const name of names) {
      const payload = resolveSessionColdArchivePath(file, name);
      if (measured.has(payload)) {
        continue;
      }
      measured.add(payload);
      try {
        bytes += (await fs.stat(payload)).size;
      } catch (error) {
        if (!isMissingPathError(error)) {
          throw error;
        }
        missing.push(payload);
      }
    }
  }
  const warnings = missing.length
    ? [
        `${missing.length} referenced cold transcript archive file(s) are missing (first: ${missing[0]}); the update rehearsal keeps them missing, so only a repair that reads them fails.`,
      ]
    : [];
  return { bytes, warnings };
}

export async function copyColdArchives(
  database: DatabaseSync,
  sourceStorePath: string,
  targetStorePath: string,
): Promise<void> {
  for (const name of readColdArchiveNames(database)) {
    try {
      await projectColdArchive(
        resolveSessionColdArchivePath(sourceStorePath, name),
        resolveSessionColdArchivePath(targetStorePath, name),
      );
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw error;
      }
    }
  }
}

async function projectColdArchive(source: string, target: string): Promise<void> {
  const regularFile = (await fs.lstat(source)).isFile();
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32" && regularFile) {
    try {
      await fs.link(source, target);
      return;
    } catch (error) {
      if (!isHardlinkFallbackError(error)) {
        throw error;
      }
    }
  }
  await fs.copyFile(source, target, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL);
}
