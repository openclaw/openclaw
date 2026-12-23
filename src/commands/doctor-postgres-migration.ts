import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { readBackupEngineInProcess } from "../infra/database-engine/physical-store-inspection.js";
import type { DatabaseEngineInput } from "../infra/database-engine/types.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  type DoctorPostgresRetention,
  hasUpdateDoctorMigrationCapture,
  updateDoctorMigrationContext,
} from "../infra/update-doctor-migration-context.js";
import {
  capturePostgresBackup,
  fingerprintPostgresBackup,
  prunePostgresSchemaCaptures,
  verifyMatchedPostgresBackup,
} from "../snapshot/database-backup.js";
import {
  classifyDoctorMigrationBackupPath,
  doctorMigrationBackupPath,
} from "./doctor-migration-backup-names.js";

const DAY_MS = 86_400_000;

async function retireExpiredServerCaptures(params: {
  sourcePath: string;
  newest: string;
  storeId: string;
  retention: DoctorPostgresRetention;
  assertCurrent: () => Promise<void>;
  removed: string[];
  warn: (target: string, error: unknown) => void;
}) {
  const { sourcePath, newest, storeId, retention, warn } = params;
  const { originals, limits } = retention;
  const first = originals.get(storeId) ?? newest;
  if (first !== newest) {
    const original = await verifyMatchedPostgresBackup(first, "exact");
    if (original.carrier !== "postgres-schema" || original.source.storeId !== storeId) {
      throw new Error("The protected original recovery capture changed.");
    }
  }
  originals.set(storeId, first);
  const protectedNames = new Set([path.basename(first), path.basename(newest)]);
  const folder = path.dirname(sourcePath);
  const captures: { directory: string; createdAt: number }[] = [];
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    const directory = path.join(folder, entry.name);
    if (
      !entry.isDirectory() ||
      protectedNames.has(entry.name) ||
      classifyDoctorMigrationBackupPath(sourcePath, directory) !== "postgres"
    ) {
      continue;
    }
    try {
      const verified = await verifyMatchedPostgresBackup(directory, "exact");
      if (verified.carrier === "postgres-schema" && verified.source.storeId === storeId) {
        captures.push({ directory, createdAt: Date.parse(verified.createdAt) });
      }
    } catch (error) {
      warn(directory, error);
    }
  }
  const now = Date.now();
  captures.sort((a, b) => b.createdAt - a.createdAt || a.directory.localeCompare(b.directory));
  for (const [index, { directory, createdAt }] of captures.entries()) {
    if (
      (limits.maxEntries === undefined || index + protectedNames.size < limits.maxEntries) &&
      (limits.maxAgeDays === undefined || now - createdAt <= limits.maxAgeDays * DAY_MS)
    ) {
      continue;
    }
    await params.assertCurrent();
    try {
      await fs.rm(directory, { recursive: true });
      params.removed.push(directory);
    } catch (error) {
      warn(directory, error);
    }
  }
}

class CaptureCustodyError extends Error {}

export async function backupDoctorPostgresMigration(
  sourcePath: string,
  input: NonNullable<DatabaseEngineInput>,
  maintenance: { assertAdmission(): void },
): Promise<{ changes: string[]; cleanupWarnings: string[]; generation?: string }> {
  maintenance.assertAdmission();
  const anchor = await readBackupEngineInProcess(sourcePath, true);
  if (anchor.engine !== "postgres") {
    throw new Error("PostgreSQL anchor disappeared.");
  }
  const assertCurrent = async () => {
    try {
      const current = await readBackupEngineInProcess(sourcePath, true);
      if (
        current.engine !== "postgres" ||
        current.storeId !== anchor.storeId ||
        current.namespace !== anchor.namespace
      ) {
        throw new Error(`PostgreSQL anchor changed: ${sourcePath}`);
      }
      maintenance.assertAdmission();
    } catch (cause) {
      throw new CaptureCustodyError(formatErrorMessage(cause), { cause });
    }
  };
  const prefix = `${sourcePath}.pre-startup-migration-`;
  const captureId = randomUUID();
  const directory = doctorMigrationBackupPath(sourcePath, captureId, "postgres");
  const config = { database: { engine: "postgres" as const, postgres: input } };
  const cleanupWarnings: string[] = [];
  const pruned: string[] = [];
  const retired: string[] = [];
  const warn = (target: string, error: unknown) => {
    if (error instanceof CaptureCustodyError) {
      throw error;
    }
    cleanupWarnings.push(
      `Could not clean up PostgreSQL recovery captures for ${target}: ${formatErrorMessage(error)}. The next Doctor capture of this store retries it.`,
    );
  };
  const prune = async () => {
    await prunePostgresSchemaCaptures(config, {
      ...anchor,
      directoryPrefix: prefix,
      assertCurrent,
      dropped: pruned,
    }).catch((error: unknown) => warn(sourcePath, error));
    await assertCurrent();
  };
  await prune();
  const before = hasUpdateDoctorMigrationCapture()
    ? undefined
    : await fingerprintPostgresBackup(sourcePath, config);
  const manifest = await capturePostgresBackup({
    sourcePath,
    directory,
    profile: "exact",
    ...(input.serverRecoveryCaptures
      ? { carrier: "postgres-schema" as const, prune: { directoryPrefix: prefix, captureId } }
      : {}),
    config,
    assertCurrent: () => maintenance.assertAdmission(),
  });
  const generation =
    before === undefined ? undefined : await fingerprintPostgresBackup(sourcePath, config);
  await assertCurrent();
  if (
    manifest.source.storeId !== anchor.storeId ||
    manifest.source.namespace !== anchor.namespace ||
    (before !== undefined && before !== generation)
  ) {
    throw new Error(`PostgreSQL changed during its pre-migration backup: ${sourcePath}`);
  }
  const retention = updateDoctorMigrationContext.getStore()?.postgresRetention;
  if (manifest.carrier === "postgres-schema" && retention) {
    await verifyMatchedPostgresBackup(directory, "exact", anchor);
    await assertCurrent();
    await retireExpiredServerCaptures({
      sourcePath,
      newest: directory,
      storeId: anchor.storeId,
      retention,
      assertCurrent,
      removed: retired,
      warn,
    }).catch((error: unknown) => warn(sourcePath, error));
    await assertCurrent();
    if (retired.length > 0) {
      await prune();
    }
  }
  return {
    cleanupWarnings,
    changes: [
      ...pruned.map(
        (schema) =>
          `Dropped PostgreSQL capture schema ${schema}; its pre-migration backup was removed.`,
      ),
      ...retired.map(
        (retiredDirectory) =>
          `Removed pre-migration PostgreSQL backup ${retiredDirectory} (database.postgres.recoveryCaptureRetention).`,
      ),
      `Saved pre-migration PostgreSQL backup: ${directory}`,
    ],
    generation,
  };
}
