import fs from "node:fs";
import path from "node:path";
import { root } from "@openclaw/fs-safe/root";
import {
  isEmptyLegacySessionIndex,
  listLegacySessionTranscriptFiles,
} from "../config/sessions/legacy-store-inspection.js";
import { shouldSkipDiscoveryError } from "../config/sessions/targets-path-validation.js";
import type { SessionStoreTarget } from "../config/sessions/targets.js";
import { formatDiskSpaceBytes, tryReadDiskSpace } from "../infra/disk-space.js";
import {
  readMigrationArtifactIdentity,
  sameSourceContent,
} from "../infra/session-sqlite-migration-artifact.js";
import { assertSafeSessionSqliteMigrationDirectory } from "../infra/session-sqlite-migration-manifest.js";
import { readLegacySessionRecords } from "./doctor-session-sqlite-discovery.js";
import type { DoctorSqliteMaintenanceAuthority } from "./doctor-sqlite-maintenance-lock.js";

const OFFLINE_IMPORT_THRESHOLD = 60_000;
const BACKUP_DIRECTORY = "before-import";

export function bulkSessionSources(
  targets: readonly SessionStoreTarget[],
  purpose: "estimate" | "preflight" | "import" = "estimate",
  retained?: ReadonlySet<string>,
) {
  const directories = new Map<string, Set<string>>();
  let unreadable: string | undefined;
  let count = 0;
  let resuming = false;
  for (const store of new Set(targets.map((target) => target.storePath))) {
    if (store.endsWith(".sqlite")) {
      continue;
    }
    const directory = path.dirname(store);
    let sources = directories.get(directory);
    if (!sources) {
      try {
        const files = listLegacySessionTranscriptFiles(directory);
        sources = new Set(retained ? files.filter((file) => !retained.has(file)) : files);
      } catch (error) {
        if (purpose === "import" || !shouldSkipDiscoveryError(error)) {
          throw error;
        }
        unreadable ??= directory;
        sources = new Set();
      }
      count += sources.size;
      directories.set(directory, sources);
    }
    if (fs.existsSync(store)) {
      sources.add(store);
    }
    resuming ||=
      sources.size > 0 &&
      fs.existsSync(path.join(directory, BACKUP_DIRECTORY)) &&
      (sources.size > 1 || !sources.has(store) || !isEmptyLegacySessionIndex(store));
  }
  if (!resuming && count < OFFLINE_IMPORT_THRESHOLD) {
    return undefined;
  }
  if (purpose === "preflight" && unreadable) {
    throw new Error(
      `Doctor needs access to ${unreadable} to import your chat history. Keep OpenClaw running, restore access for the service account and retry the update.`,
    );
  }
  return directories;
}

export async function backupBulkSessionSources(
  directories: Map<string, Set<string>>,
  targets: readonly SessionStoreTarget[],
  authority: DoctorSqliteMaintenanceAuthority,
) {
  for (const target of targets) {
    const directory = path.dirname(target.storePath);
    const sources = directories.get(directory);
    if (!sources?.has(target.storePath)) {
      continue;
    }
    for (const { transcriptPath } of readLegacySessionRecords(target, [])) {
      if (transcriptPath && !sources.has(transcriptPath) && fs.existsSync(transcriptPath)) {
        if (path.dirname(transcriptPath) !== directory) {
          throw new Error(`Cannot back up a chat outside its sessions folder: ${transcriptPath}`);
        }
        sources.add(transcriptPath);
      }
    }
  }
  for (const [directory, sources] of directories) {
    if (!sources.size) {
      continue;
    }
    authority.assertCurrent();
    const backup = path.join(directory, BACKUP_DIRECTORY);
    assertSafeSessionSqliteMigrationDirectory(directory);
    const missing = [...sources].filter(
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
