import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { readBackupEngineInProcess } from "../infra/database-engine/physical-store-inspection.js";
import type { DatabaseEngineInput } from "../infra/database-engine/types.js";
import { extractErrorCode, formatErrorMessage } from "../infra/errors.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import {
  type DoctorPostgresRetention,
  ensureDoctorPostgresRetention,
  updateDoctorMigrationContext,
} from "../infra/update-doctor-migration-context.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import type { PostgresCleanupRetry } from "../snapshot/database-backup-core.worker.js";
import {
  capturePostgresBackup,
  fingerprintPostgresBackup,
  PostgresRetirementDeferredError,
  prunePostgresSchemaCaptures,
  syncPostgresCaptureParent,
  verifyMatchedPostgresBackup,
  verifyPostgresCaptureRows,
} from "../snapshot/database-backup.js";
import { readSnapshotExportEnvelope } from "../snapshot/export-envelope.js";
import {
  classifyDoctorMigrationBackupPath,
  doctorMigrationBackupPath,
} from "./doctor-migration-backup-names.js";
import { isUpdateDoctorLintPass } from "./doctor/shared/update-phase.js";

const DAY_MS = 86_400_000;
const reportedUpdateDeferrals = new WeakMap<object, Set<string>>();

function retirementDeferral(error: unknown) {
  if (error instanceof PostgresRetirementDeferredError) {
    return error.message;
  }
  return extractErrorCode(error) === "53300"
    ? "Automatic PostgreSQL retirement deferred: no connection is available"
    : undefined;
}

async function selectExpiredServerCaptures(params: {
  sourcePath: string;
  newest: string;
  config: Parameters<typeof verifyPostgresCaptureRows>[0];
  storeId: string;
  retained: Map<string, { schema: string; excluded: boolean }>;
  retention: DoctorPostgresRetention;
  signal?: AbortSignal;
  warn: (target: string, error: unknown) => void;
}) {
  const { sourcePath, newest, storeId, retention, signal, warn } = params;
  signal?.throwIfAborted();
  const folder = path.dirname(sourcePath);
  await syncPostgresCaptureParent(folder);
  const { protectedCopies, limits = {} } = retention;
  const first = protectedCopies.get(storeId);
  if (!first) {
    throw new Error("Missing original recovery capture.");
  }
  if (first.directory !== newest) {
    const original = await verifyMatchedPostgresBackup(first.directory, "exact");
    if (
      original.schema !== first.schema ||
      original.source.storeId !== storeId ||
      params.retained.get(first.directory)?.schema !== first.schema
    ) {
      throw new Error("The protected original recovery capture changed.");
    }
    await verifyPostgresCaptureRows(params.config, original, signal);
  }
  const protectedNames = new Set([path.basename(first.directory), path.basename(newest)]);
  const captures: { directory: string; schema: string; createdAt: number }[] = [];
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    signal?.throwIfAborted();
    const directory = path.join(folder, entry.name);
    if (
      protectedNames.has(entry.name) ||
      params.retained.get(directory)?.excluded ||
      classifyDoctorMigrationBackupPath(sourcePath, directory) !== "postgres"
    ) {
      continue;
    }
    if (!entry.isDirectory()) {
      if (params.retained.has(directory)) {
        warn(directory, new Error("Expected a PostgreSQL recovery capture directory."));
      }
      continue;
    }
    try {
      const envelope = await readSnapshotExportEnvelope(directory);
      if (
        envelope.engine !== "postgres" ||
        envelope.manifest.carrier !== "postgres-schema" ||
        envelope.manifest.source.storeId !== storeId
      ) {
        if (params.retained.has(directory)) {
          throw new Error("PostgreSQL recovery manifest does not match its marked server copy.");
        }
        continue;
      }
      const verified = await verifyMatchedPostgresBackup(directory, "exact");
      if (
        !verified.schema ||
        verified.source.storeId !== storeId ||
        params.retained.get(directory)?.schema !== verified.schema
      ) {
        throw new Error(
          "The marked PostgreSQL recovery schema is missing or does not match this capture.",
        );
      }
      await verifyPostgresCaptureRows(params.config, verified, signal);
      captures.push({
        directory,
        schema: verified.schema,
        createdAt: Date.parse(verified.createdAt),
      });
    } catch (error) {
      warn(directory, error);
      if (retirementDeferral(error)) {
        return undefined;
      }
    }
  }
  const now = Date.now();
  captures.sort((a, b) => b.createdAt - a.createdAt || a.directory.localeCompare(b.directory));
  const selected = new Map<string, string>();
  let slots = (limits.maxEntries ?? Infinity) - protectedNames.size;
  for (const { directory, schema, createdAt } of captures) {
    signal?.throwIfAborted();
    try {
      const files = await fs.readdir(directory);
      if (
        files.length !== 2 ||
        !files.includes("manifest.json") ||
        !files.includes("anchor.sqlite")
      ) {
        throw new Error("Unexpected files in PostgreSQL recovery capture.");
      }
      const expired =
        limits.maxAgeDays !== undefined && now - createdAt > limits.maxAgeDays * DAY_MS;
      if (!expired && slots > 0) {
        slots--;
        continue;
      }
      selected.set(directory, schema);
    } catch (error) {
      warn(directory, error);
    }
  }
  return selected;
}

class CaptureCustodyError extends Error {}

export function createDoctorPostgresLiveSchemaReader(env: NodeJS.ProcessEnv) {
  let inventory: Promise<ReadonlySet<string>> | undefined;
  return () => {
    inventory ??= import("./doctor-postgres-stores.js").then(
      async ({ readDoctorPostgresStores }) => (await readDoctorPostgresStores(env)).live,
    );
    return inventory;
  };
}

export async function backupDoctorPostgresMigration(
  sourcePath: string,
  input: NonNullable<DatabaseEngineInput>,
  maintenance: { assertAdmission(): void },
  env: NodeJS.ProcessEnv = process.env,
  mode: "capture" | "resume" = "capture",
  readLiveSchemas = createDoctorPostgresLiveSchemaReader(env),
): Promise<{ changes: string[]; cleanupWarnings: string[]; generation?: string }> {
  const signal = resolveSqliteInspectionSignal(getAsyncWorkSignal());
  signal?.throwIfAborted();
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
    signal?.throwIfAborted();
  };
  const prefix = `${sourcePath}.pre-startup-migration-`;
  const config = { database: { engine: "postgres" as const, postgres: input } };
  const context = updateDoctorMigrationContext.getStore();
  const update = Boolean(context?.capture) || isUpdateDoctorLintPass(env);
  const retention = input.serverRecoveryCaptures ? ensureDoctorPostgresRetention() : undefined;
  const limits = update ? undefined : retention?.limits;
  const cleanupWarnings: string[] = [];
  const pruned: string[] = [];
  let deferred = false;
  const retired: string[] = [];
  const warn = (
    target: string,
    error: unknown,
    retry: PostgresCleanupRetry = mode === "resume" ? "retirement" : "capture",
  ) => {
    signal?.throwIfAborted();
    if (error instanceof CaptureCustodyError) {
      throw error;
    }
    const deferral = retirementDeferral(error);
    deferred ||= deferral !== undefined;
    if (update && error instanceof PostgresRetirementDeferredError) {
      const run = context?.capture ?? context?.fullBackups ?? maintenance;
      const reported = reportedUpdateDeferrals.get(run) ?? new Set<string>();
      if (reported.has(anchor.storeId)) {
        return;
      }
      reported.add(anchor.storeId);
      reportedUpdateDeferrals.set(run, reported);
    }
    const advice = [];
    if (retry !== "capture") {
      advice.push("Run standalone Doctor (openclaw doctor --fix) to finish interrupted cleanup.");
    }
    if (retry !== "retirement") {
      advice.push(
        retry === "both"
          ? "Published copies are reconsidered at the next standalone Doctor capture of this store."
          : "The next standalone Doctor capture of this store retries it.",
      );
    }
    cleanupWarnings.push(
      `PostgreSQL recovery cleanup pending for ${target}: ${deferral ?? formatErrorMessage(error)}. ${advice.join(" ")}`,
    );
  };
  const retained =
    mode === "capture" &&
    retention &&
    limits &&
    (limits.maxEntries !== undefined || limits.maxAgeDays !== undefined)
      ? new Map<string, { schema: string; excluded: boolean }>()
      : undefined;
  const prune = async (selected?: ReadonlyMap<string, string>) => {
    const protectedCopies = retention?.protectedCopies.get(anchor.storeId);
    try {
      if (!input.serverRecoveryCaptures) {
        const { withDatabasePortConnection } =
          await import("../infra/database-engine/port-provider.js");
        const { listDoctorPostgresCaptures } =
          await import("../snapshot/database-backup-core.worker.js");
        const hasCaptures = await withDatabasePortConnection(
          config,
          async (client) => (await listDoctorPostgresCaptures(client, [prefix])).length > 0,
          env,
          { signal, deferControl: true },
        );
        if (!hasCaptures) {
          await assertCurrent();
          return;
        }
      }
      await prunePostgresSchemaCaptures(config, {
        liveSchemas: await readLiveSchemas(),
        ...anchor,
        directoryPrefix: prefix,
        signal,
        assertCurrent,
        manualOnly: update ? "update" : limits ? undefined : "startup",
        pendingOnly: mode === "resume",
        dropped: pruned,
        retired,
        retained: selected ? undefined : retained,
        selected,
        protectedSchemas: protectedCopies && [protectedCopies.schema, protectedCopies.latestSchema],
        warn,
      });
    } catch (error) {
      retained?.clear();
      if (error instanceof PostgresRetirementDeferredError && error.retirementPath) {
        warn(error.retirementPath, error, "retirement");
      } else {
        warn(sourcePath, error);
      }
    }
    await assertCurrent();
  };
  await prune();
  const removals = () =>
    retired.map(
      (retiredDirectory) =>
        `Removed pre-migration PostgreSQL backup ${retiredDirectory} (database.postgres.recoveryCaptureRetention).`,
    );
  if (mode === "resume") {
    return { changes: removals(), cleanupWarnings };
  }
  const captureId = randomUUID();
  const directory = doctorMigrationBackupPath(sourcePath, captureId, "postgres");
  const before = context?.capture ? undefined : await fingerprintPostgresBackup(sourcePath, config);
  const manifest = await capturePostgresBackup({
    sourcePath,
    directory,
    profile: "exact",
    ...(input.serverRecoveryCaptures
      ? {
          carrier: "postgres-schema" as const,
          prune: {
            directoryPrefix: prefix,
            captureId,
            origin: update ? "update" : limits ? "standalone" : "startup",
          },
        }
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
  if (manifest.carrier === "postgres-schema" && retention) {
    const verified = await verifyMatchedPostgresBackup(directory, "exact", anchor);
    if (!verified.schema || verified.schema !== manifest.schema) {
      throw new Error("PostgreSQL recovery capture changed after backup.");
    }
    await assertCurrent();
    const original = retention.protectedCopies.get(anchor.storeId);
    retention.protectedCopies.set(anchor.storeId, {
      directory: original?.directory ?? directory,
      schema: original?.schema ?? verified.schema,
      latestSchema: verified.schema,
    });
  }
  if (manifest.carrier === "postgres-schema" && retention && retained && !deferred) {
    const selected = await selectExpiredServerCaptures({
      sourcePath,
      newest: directory,
      config,
      storeId: anchor.storeId,
      retained,
      retention,
      signal,
      warn,
    }).catch((error: unknown) => warn(sourcePath, error));
    await assertCurrent();
    if (selected && selected.size > 0) {
      await prune(selected);
    }
  }
  return {
    cleanupWarnings,
    changes: [
      ...pruned.map(
        (schema) =>
          `Dropped PostgreSQL capture schema ${schema}; its pre-migration backup was removed.`,
      ),
      ...removals(),
      `Saved pre-migration PostgreSQL backup: ${directory}`,
    ],
    generation,
  };
}
