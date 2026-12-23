import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseEngineInput } from "../infra/database-engine/types.js";
import { formatErrorMessage } from "../infra/errors.js";
import { hasUpdateDoctorMigrationCapture } from "../infra/update-doctor-migration-context.js";
import {
  capturePostgresBackup,
  fingerprintPostgresBackup,
  prunePostgresSchemaCaptures,
} from "../snapshot/database-backup.js";
import { readSnapshotExportEnvelope } from "../snapshot/export-envelope.js";
import {
  classifyDoctorMigrationBackupPath,
  doctorMigrationBackupPath,
} from "./doctor-migration-backup-names.js";

const DAY_MS = 86_400_000;

async function retireExpiredServerCaptures(
  sourcePath: string,
  newest: string,
  storeId: string,
  retention: NonNullable<NonNullable<DatabaseEngineInput>["recoveryCaptureRetention"]>,
  removed: string[],
): Promise<void> {
  const folder = path.dirname(sourcePath);
  const captures: { directory: string; createdAt: number }[] = [];
  for (const name of await fs.readdir(folder)) {
    const directory = path.join(folder, name);
    if (
      directory === newest ||
      classifyDoctorMigrationBackupPath(sourcePath, directory) !== "postgres" ||
      !(await fs.lstat(directory)).isDirectory()
    ) {
      continue;
    }
    const envelope = await readSnapshotExportEnvelope(directory).catch(() => undefined);
    if (
      envelope?.engine === "postgres" &&
      envelope.manifest.carrier === "postgres-schema" &&
      envelope.manifest.source.storeId === storeId
    ) {
      captures.push({ directory, createdAt: Date.parse(envelope.manifest.createdAt) });
    }
  }
  const now = Date.now();
  const expired = captures
    .toSorted((a, b) => b.createdAt - a.createdAt)
    .filter(
      ({ createdAt }, index) =>
        (retention.maxEntries !== undefined && index + 1 >= retention.maxEntries) ||
        (retention.maxAgeDays !== undefined && now - createdAt > retention.maxAgeDays * DAY_MS),
    )
    .map(({ directory }) => directory);
  for (const directory of expired) {
    await fs.rm(directory, { recursive: true });
    removed.push(directory);
  }
}

export async function backupDoctorPostgresMigration(
  sourcePath: string,
  input: NonNullable<DatabaseEngineInput>,
  maintenance: { assertAdmission(): void },
): Promise<{ changes: string[]; warnings: string[]; generation?: string }> {
  maintenance.assertAdmission();
  const prefix = `${sourcePath}.pre-startup-migration-`;
  const captureId = randomUUID();
  const directory = doctorMigrationBackupPath(sourcePath, captureId, "postgres");
  const config = { database: { engine: "postgres" as const, postgres: input } };
  maintenance.assertAdmission();
  const pruned = await prunePostgresSchemaCaptures(sourcePath, config, prefix);
  maintenance.assertAdmission();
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
  maintenance.assertAdmission();
  if (before !== undefined && before !== generation) {
    throw new Error(`PostgreSQL changed during its pre-migration backup: ${sourcePath}`);
  }
  const warnings: string[] = [];
  const retired: string[] = [];
  if (input.serverRecoveryCaptures && input.recoveryCaptureRetention) {
    try {
      await retireExpiredServerCaptures(
        sourcePath,
        directory,
        manifest.source.storeId,
        input.recoveryCaptureRetention,
        retired,
      );
      if (retired.length > 0) {
        pruned.push(...(await prunePostgresSchemaCaptures(sourcePath, config, prefix)));
      }
    } catch (error) {
      warnings.push(
        `Could not apply database.postgres.recoveryCaptureRetention to ${sourcePath}: ${formatErrorMessage(error)}. The next Doctor capture of this store retries it.`,
      );
    }
  }
  return {
    warnings,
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
