import fs from "node:fs";
import path from "node:path";
import { root } from "@openclaw/fs-safe/root";
import { listLegacySessionTranscriptFiles } from "../config/sessions/legacy-store-inspection.js";
import { formatDiskSpaceBytes, tryReadDiskSpace } from "../infra/disk-space.js";
import {
  readMigrationArtifactIdentity,
  sameSourceContent,
} from "../infra/session-sqlite-migration-artifact.js";
import { assertSafeSessionSqliteMigrationDirectory } from "../infra/session-sqlite-migration-manifest.js";
import type { DoctorSqliteMaintenanceAuthority } from "./doctor-sqlite-maintenance-lock.js";

const OFFLINE_IMPORT_THRESHOLD = 60_000;
const BACKUP_DIRECTORY = "before-import";

export function bulkSessionSources(targets: readonly { storePath: string }[]) {
  const directories = new Map<string, string[]>();
  let count = 0;
  let resuming = false;
  for (const store of new Set(targets.map((target) => target.storePath))) {
    if (store.endsWith(".sqlite")) {
      continue;
    }
    const directory = path.dirname(store);
    let sources = directories.get(directory);
    if (!sources) {
      sources = listLegacySessionTranscriptFiles(directory);
      count += sources.length;
      const backup = path.join(directory, BACKUP_DIRECTORY);
      resuming ||=
        sources.length > 0 &&
        fs.existsSync(backup) &&
        sources.some((source) => fs.existsSync(path.join(backup, path.basename(source))));
      directories.set(directory, sources);
    }
    if (fs.existsSync(store)) {
      sources.push(store);
    }
  }
  return resuming || count >= OFFLINE_IMPORT_THRESHOLD ? directories : undefined;
}

export async function backupBulkSessionSources(
  directories: Map<string, string[]>,
  authority: DoctorSqliteMaintenanceAuthority,
) {
  for (const [directory, sources] of directories) {
    if (!sources.length) {
      continue;
    }
    authority.assertCurrent();
    const backup = path.join(directory, BACKUP_DIRECTORY);
    assertSafeSessionSqliteMigrationDirectory(directory);
    const missing = sources.filter(
      (source) => !fs.existsSync(path.join(backup, path.basename(source))),
    );
    const bytes = missing.reduce((sum, source) => sum + fs.lstatSync(source).size, 0);
    const space = tryReadDiskSpace(directory);
    if (space && space.availableBytes < bytes) {
      throw new Error(
        `Not enough disk space to import chat history. Free at least ${formatDiskSpaceBytes(bytes - space.availableBytes)} near ${directory} and run Doctor again. The original files are still in place.`,
      );
    }
    fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
    assertSafeSessionSqliteMigrationDirectory(backup);
    const destination = await root(backup);
    for (const source of sources) {
      authority.assertCurrent();
      const expected = readMigrationArtifactIdentity(source);
      const name = path.basename(source);
      const copy = path.join(backup, name);
      if (!fs.existsSync(copy)) {
        await destination.copyIn(name, source, {
          durable: true,
          overwrite: false,
          mode: 0o600,
          maxBytes: expected.size,
          sourceHardlinks: "reject",
          assertBeforeMutation: () => authority.assertCurrent(),
        });
      }
      if (!sameSourceContent(expected, readMigrationArtifactIdentity(copy))) {
        throw new Error(
          `The chat backup at ${copy} differs from the original. Keep both files and move the backup aside before running Doctor again.`,
        );
      }
    }
  }
}
