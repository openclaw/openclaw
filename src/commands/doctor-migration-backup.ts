import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import nodePath from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { resolveStateDir } from "../config/paths.js";
import { requireDirectorySync, syncDirectorySync } from "../infra/directory-durability.js";
import { formatErrorMessage } from "../infra/errors.js";
import { sameFileMutationFingerprint } from "../infra/file-descriptor.js";
import { assertStateDatabaseAccessAllowed } from "../infra/gateway-state-owner.js";
import { openNodeSqliteDatabase, resolveImmutableSqliteFileUri } from "../infra/node-sqlite.js";
import { isPathInside } from "../infra/path-guards.js";
import type { MigrationArtifactVerification } from "../infra/session-sqlite-migration-artifact.js";
import { runSqliteIntegrityOperationInWorker } from "../infra/sqlite-integrity-operation.js";
import { withSqliteIntegrityWorkerScope } from "../infra/sqlite-integrity-worker.js";
import {
  assertSqliteIntegrity,
  isTerminalSqliteIntegrityError,
  sqliteIntegrityCheckSteps,
  type SqliteIntegrityCheckOptions,
} from "../infra/sqlite-integrity.js";
import {
  SqliteSnapshotCleanupError,
  throwSqliteLifecycleErrors,
} from "../infra/sqlite-lifecycle-errors.js";
import {
  createScopedMigrationSnapshot,
  createScopedMigrationSnapshotSync,
  inspectScopedMigrationSnapshot,
  inspectScopedMigrationTables,
  scopedMigrationTablesMatchFullBackup,
  ScopedMigrationSnapshotUnsupportedError,
  type ScopedMigrationInspection,
} from "../infra/sqlite-migration-scoped-snapshot.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import { hashPublishedFileSync } from "../infra/sqlite-snapshot-file.js";
import { prepareSqliteReadOnlyLocation } from "../infra/sqlite-snapshot-source.js";
import type { PublishedSqliteFileGuard } from "../infra/sqlite-snapshot.types.js";
import type { AgentDatabaseMigrationTarget } from "../infra/state-migrations.media-persistence-targets.js";
import type { MigrationMessages } from "../infra/state-migrations.types.js";
import {
  getDoctorMigrationFullBackup,
  recordDoctorMigrationFullBackup,
} from "../infra/update-doctor-migration-attribution.js";
import { hasUpdateDoctorMigrationCapture } from "../infra/update-doctor-migration-context.js";
import { DoctorMaintenanceRefusalError } from "../infra/update-doctor-result.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { agentEngineInput } from "../state/openclaw-agent-db-engine.js";
import { invalidateOpenClawAgentDatabaseIntegrityBeforeMutation } from "../state/openclaw-agent-db-lease.js";
import { AGENT_FTS_SCHEMAS } from "../state/openclaw-agent-fts-schema.js";
import {
  hasSessionWindowOrphans,
  sessionWindowOrphansBlockMigration,
} from "../state/openclaw-agent-session-window-repair.js";
import type { OpenClawDatabaseSchemaPreflight } from "../state/openclaw-database-preflight.types.js";
import { readOpenClawDatabaseQuarantineFailure } from "../state/openclaw-quarantine-store.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import {
  CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION,
  OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "../state/openclaw-state-db-contract.js";
import { stateEngineInput } from "../state/openclaw-state-db-engine-input.js";
import { isStatePostgres } from "../state/openclaw-state-db-engine.js";
import { needsOpenClawStateDatabaseSchemaRepair } from "../state/openclaw-state-db-fast-path.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import {
  resolveSchemaMigrationBackupTables,
  resolveSchemaMigrationIntegrityCheck,
} from "../state/schema-migration-backup-scope.js";
import { resolveRuntimeServiceBuildId, resolveRuntimeServiceCommit, VERSION } from "../version.js";
import type { BackupSqliteSnapshotFact } from "./backup-resource-inventory.js";
import { recordDoctorMigrationBackups } from "./doctor-migration-backup-artifacts.js";
import { doctorMigrationBackupPath } from "./doctor-migration-backup-names.js";
import { createDoctorRehearsalDatabaseCoverage } from "./doctor-rehearsal-databases.js";
import type { DoctorSqliteMaintenanceAuthority } from "./doctor-sqlite-maintenance-lock.js";
import { isUpdateDoctorLintPass } from "./doctor/shared/update-phase.js";

export function captureFreshDoctorMigrationTables(
  db: DatabaseSync,
  options: { path: string; env: NodeJS.ProcessEnv; tables: readonly string[] },
) {
  const maintenance = getOpenClawDatabaseMaintenanceScope();
  if (hasUpdateDoctorMigrationCapture()) {
    throw new Error("Updater migration requires its captured source generation.");
  }
  if (!maintenance?.ownsSchemaMaintenance || !db.isTransaction) {
    throw new Error(
      "Fresh migration backup requires schema maintenance and its source transaction.",
    );
  }
  const assertCurrent = () => {
    maintenance.assertAdmission();
    assertStateDatabaseAccessAllowed(options.path);
    if (!db.isOpen || !db.isTransaction) {
      throw new Error("Fresh migration backup lost its source transaction.");
    }
  };
  assertCurrent();
  const full = getDoctorMigrationFullBackup(options.path);
  if (full && scopedMigrationTablesMatchFullBackup(db, options.path, full.path, options.tables)) {
    assertCurrent();
    return {
      capture: {
        path: options.path,
        generation:
          full.generation ??
          hashPublishedFileSync(full.path, lstatSync(full.path, { bigint: true })).sha256,
        assertCurrent,
      },
      backupPath: full.path,
    };
  }
  const backupId = randomUUID();
  let backup: { path: string; generation: string };
  try {
    backup = createScopedMigrationSnapshotSync(db, {
      sourcePath: options.path,
      targetPath: doctorMigrationBackupPath(options.path, backupId, "scoped"),
      tables: options.tables,
      assertCurrent,
    });
  } catch (error) {
    if (error instanceof ScopedMigrationSnapshotUnsupportedError && full) {
      throw new DoctorMaintenanceRefusalError(
        `Pre-migration backup no longer contains current credentials: ${full.path}. Preserve the database and its backup before retrying.`,
        { kind: "data-at-risk", reason: "incomplete-migration" },
      );
    }
    throw error;
  }
  recordDoctorMigrationBackups(
    options.env,
    backupId,
    [
      {
        path: options.path,
        identity: statSync(options.path, { bigint: true }),
        archivePath: backup.path,
      },
    ],
    true,
  );
  return {
    capture: { path: options.path, generation: backup.generation, assertCurrent },
    backupPath: backup.path,
  };
}

export async function needsSharedStateMigrationBackup(sharedPath: string): Promise<boolean> {
  return (
    !isStatePostgres() &&
    existsSync(sharedPath) &&
    (await needsOpenClawStateDatabaseSchemaRepair(sharedPath))
  );
}

export async function backupDoctorMigrationDatabases(params: {
  env: NodeJS.ProcessEnv;
  pendingDatabasePaths: readonly string[];
  pendingMigrations?: OpenClawDatabaseSchemaPreflight["pendingMigrations"];
  agentDatabaseTargets?: readonly AgentDatabaseMigrationTarget[];
  databasePaths: readonly string[];
  verifiedSnapshots?: readonly BackupSqliteSnapshotFact[];
  versionMigrationsOnly?: boolean;
  check?: "quick" | "full";
  repair?: { key: string; validate?: (database: DatabaseSync) => void };
  sqliteAuthority?: DoctorSqliteMaintenanceAuthority;
}): Promise<
  MigrationMessages & {
    versionMigrations?: NonNullable<OpenClawDatabaseSchemaPreflight["pendingMigrations"]>;
    postgresGenerations?: Record<string, string>;
  }
> {
  const sharedPath = resolveOpenClawStateSqlitePath(params.env);
  const postgresPaths = new Map(
    [
      ...new Set([
        ...params.pendingDatabasePaths,
        ...params.databasePaths,
        ...(isStatePostgres() ? [sharedPath] : []),
      ]),
    ].flatMap((pathname) => {
      const input = pathname === sharedPath ? stateEngineInput() : agentEngineInput();
      return input ? [[pathname, input] as const] : [];
    }),
  );
  if (postgresPaths.size === 0 && params.sqliteAuthority) {
    return backupDoctorSqliteDatabases({
      env: params.env,
      pendingDatabasePaths: params.pendingDatabasePaths,
      databasePaths: params.databasePaths,
      authority: params.sqliteAuthority,
    });
  }
  const pending = new Set(params.pendingDatabasePaths);
  if (await needsSharedStateMigrationBackup(sharedPath)) {
    pending.add(sharedPath);
  }
  if (pending.size === 0) {
    return { changes: [], warnings: [] };
  }
  const maintenance = getOpenClawDatabaseMaintenanceScope();
  if (!maintenance?.ownsSchemaMaintenance) {
    throw new Error("Pre-migration SQLite backups require Doctor maintenance ownership.");
  }
  const retainSharedImage =
    !hasUpdateDoctorMigrationCapture() &&
    params.pendingMigrations?.some(
      (migration) =>
        migration.kind === "state" &&
        migration.foundVersion < CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION,
    );
  const verifiedSnapshots = retainSharedImage
    ? params.verifiedSnapshots?.filter((snapshot) => snapshot.role !== "global")
    : params.verifiedSnapshots;
  const integrityChecks = new Map<string, SqliteIntegrityCheckOptions>();
  for (const pathname of new Set([...pending, ...params.databasePaths, sharedPath])) {
    const engine = pathname === sharedPath ? stateEngineInput() : agentEngineInput();
    if (engine || !existsSync(pathname)) {
      continue;
    }
    const migration = params.pendingMigrations?.find((entry) => entry.path === pathname);
    if (
      params.versionMigrationsOnly &&
      migration?.kind === "agent" &&
      params.agentDatabaseTargets?.some((target) => target.path === pathname)
    ) {
      invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(pathname, {
        keepFullVerification: true,
      });
    }
    const integrity = migration
      ? resolveSchemaMigrationIntegrityCheck(
          { ...migration, versionMigrationOnly: params.versionMigrationsOnly },
          params.check,
        )
      : params.versionMigrationsOnly && !pending.has(pathname)
        ? { check: params.check ?? "quick" }
        : undefined;
    if (!params.repair && pathname !== sharedPath) {
      integrityChecks.set(realpathSync.native(pathname), {
        ...integrity,
        ftsSchemas: AGENT_FTS_SCHEMAS,
      });
    } else if (integrity) {
      integrityChecks.set(realpathSync.native(pathname), integrity);
    }
  }
  if (postgresPaths.size > 0) {
    const { backupDoctorPostgresMigration } = await import("./doctor-postgres-migration.js");
    const changes: string[] = [];
    const postgresGenerations: Record<string, string> = {};
    for (const [pathname, input] of postgresPaths) {
      const backup = await backupDoctorPostgresMigration(pathname, input, maintenance);
      changes.push(...backup.changes);
      if (backup.generation !== undefined) {
        postgresGenerations[pathname] = backup.generation;
      }
    }
    const nativePaths = [...pending].filter((pathname) => !postgresPaths.has(pathname));
    if (!postgresPaths.has(sharedPath) && existsSync(sharedPath)) {
      nativePaths.push(sharedPath);
    }
    const native = await backupDoctorSqliteDatabases({
      ...params,
      verifiedSnapshots,
      pendingDatabasePaths: nativePaths,
      databasePaths: params.databasePaths.filter((pathname) => !postgresPaths.has(pathname)),
      authority: { assertCurrent: () => maintenance.assertAdmission() },
      stateFamilyBackedUp: postgresPaths.has(sharedPath) ? true : undefined,
      retainSharedImage,
      integrityChecks,
    });
    return {
      ...native,
      changes: [...changes, ...native.changes],
      versionMigrations: params.pendingMigrations,
      ...(Object.keys(postgresGenerations).length > 0 ? { postgresGenerations } : {}),
    };
  }
  const migrationTables = new Map<string, readonly string[]>();
  if (params.versionMigrationsOnly && !isStatePostgres() && !isUpdateDoctorLintPass(params.env)) {
    for (const pathname of pending) {
      const migration = params.pendingMigrations?.find((entry) => entry.path === pathname);
      const tables = migration && resolveSchemaMigrationBackupTables(migration);
      if (!tables) {
        migrationTables.clear();
        break;
      }
      migrationTables.set(realpathSync.native(pathname), tables);
    }
    if ([...pending].some((pathname) => pathname !== sharedPath) && existsSync(sharedPath)) {
      migrationTables.delete(realpathSync.native(sharedPath));
    }
  }
  const backupWith = async (
    resolveReadLocation: (pathname: string) => Promise<string>,
  ): Promise<MigrationMessages> => {
    // Only an explicit check scans the live source; automatic callers verify the backup copies.
    if (migrationTables.size > 0 && params.check) {
      await withSqliteIntegrityWorkerScope(
        () => maintenance.assertAdmission(),
        async () => {
          const signal = resolveSqliteInspectionSignal() ?? new AbortController().signal;
          for (const pathname of migrationTables.keys()) {
            const readLocation = await resolveReadLocation(pathname);
            using database = openNodeSqliteDatabase(readLocation, { readOnly: true });
            await runSqliteIntegrityOperationInWorker(
              sqliteIntegrityCheckSteps(
                database,
                readLocation,
                undefined,
                integrityChecks.get(pathname),
              ),
              {
                busyTimeoutMs: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
                signal,
                beforeResume: () => maintenance.assertAdmission(),
              },
            );
          }
        },
      );
    }
    return await backupDoctorSqliteDatabases({
      ...params,
      verifiedSnapshots,
      pendingDatabasePaths: [...pending],
      authority: { assertCurrent: () => maintenance.assertAdmission() },
      migrationTables: migrationTables.size > 0 ? migrationTables : undefined,
      resolveReadLocation,
      retainSharedImage,
      integrityChecks,
    });
  };
  const backup = () => withPreservedReadLocations(backupWith);
  // Backup verification checks the foreign keys a migration validates, so the migration's orphan
  // window repair runs first. A quarantined store stays untouched until checked Doctor recovery.
  const orphanTargets = await withPreservedReadLocations(async (resolveReadLocation) => {
    const targets: AgentDatabaseMigrationTarget[] = [];
    for (const target of params.check ? [] : (params.agentDatabaseTargets ?? [])) {
      const migration = params.pendingMigrations?.find((entry) => entry.path === target.path);
      if (
        migration?.kind !== "agent" ||
        !sessionWindowOrphansBlockMigration({
          ...migration,
          versionMigrationOnly: params.versionMigrationsOnly,
        }) ||
        readOpenClawDatabaseQuarantineFailure("agent", target.path, {
          env: params.env,
          fresh: true,
        })
      ) {
        continue;
      }
      using database = openNodeSqliteDatabase(await resolveReadLocation(target.path), {
        readOnly: true,
      });
      if (hasSessionWindowOrphans(database)) {
        targets.push(target);
      }
    }
    return targets;
  });
  const orphanChanges =
    orphanTargets.length > 0
      ? await (
          await import("../infra/state-migrations.session-window-repair.js")
        ).repairDoctorSessionWindowsBeforeMigration({
          env: params.env,
          targets: orphanTargets,
          fullCheck: false,
        })
      : [];
  let result: MigrationMessages;
  try {
    result = await backup();
    result.changes = [...orphanChanges, ...result.changes];
  } catch (error) {
    const causes = collectNestedErrorCandidates(error);
    if (
      error instanceof DoctorMaintenanceRefusalError ||
      !params.check ||
      !params.agentDatabaseTargets?.length ||
      causes.some((cause) => cause instanceof SqliteSnapshotCleanupError) ||
      !causes.some((cause) => cause instanceof Error && isTerminalSqliteIntegrityError(cause))
    ) {
      throw error;
    }
    const { repairDoctorSessionWindowsBeforeMigration } =
      await import("../infra/state-migrations.session-window-repair.js");
    const changes = await repairDoctorSessionWindowsBeforeMigration({
      env: params.env,
      targets: params.agentDatabaseTargets,
      fullCheck: true,
    });
    if (changes.length === 0) {
      throw error;
    }
    result = await backup();
    result.changes = [...changes, ...result.changes];
  }
  return {
    ...result,
    ...(migrationTables.size > 0
      ? {
          versionMigrations: params.pendingMigrations?.filter((migration) =>
            migration.kind === "state"
              ? migration.path === sharedPath
              : params.agentDatabaseTargets?.some((target) => target.path === migration.path),
          ),
        }
      : {}),
  };
}

/** A direct read of such a database rewrites its `-shm`, or fails on a hot rollback journal. */
function hasUnappliedSqliteSidecar(pathname: string): boolean {
  return ["-journal", "-wal"].some(
    (suffix) => (statSync(`${pathname}${suffix}`, { throwIfNoEntry: false })?.size ?? 0) > 0,
  );
}

/** Reads a crash-left database from a private copy, which must be gone before this returns. */
async function withPreservedReadLocations<T>(
  read: (resolveReadLocation: (pathname: string) => Promise<string>) => Promise<T>,
): Promise<T> {
  const prepared = new Map<string, Awaited<ReturnType<typeof prepareSqliteReadOnlyLocation>>>();
  let failed: { cause: unknown } | undefined;
  try {
    return await read(async (pathname) => {
      if (!prepared.has(pathname) && hasUnappliedSqliteSidecar(pathname)) {
        prepared.set(
          pathname,
          await prepareSqliteReadOnlyLocation(pathname, {
            preserveSourceArtifacts: true,
            requireCleanup: true,
          }),
        );
      }
      return prepared.get(pathname)?.location ?? pathname;
    });
  } catch (cause) {
    failed = { cause };
    throw cause;
  } finally {
    const errors: unknown[] = [];
    for (const [pathname, copy] of prepared) {
      try {
        if (!(await copy.cleanupAsync())) {
          errors.push(
            new SqliteSnapshotCleanupError(
              `Doctor could not remove its private copy of ${pathname}: ${copy.location}`,
            ),
          );
        }
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throwSqliteLifecycleErrors(
        failed ? [failed.cause, ...errors] : errors,
        "Doctor migration backup and private copy cleanup failed",
      );
    }
  }
}

export async function backupDoctorSqliteDatabases(params: {
  env: NodeJS.ProcessEnv;
  pendingDatabasePaths: readonly string[];
  databasePaths: readonly string[];
  authority: DoctorSqliteMaintenanceAuthority;
  repair?: { key: string; validate?: (database: DatabaseSync) => void };
  verifiedSnapshots?: readonly BackupSqliteSnapshotFact[];
  migrationTables?: ReadonlyMap<string, readonly string[]>;
  resolveReadLocation?: (pathname: string) => Promise<string>;
  integrityChecks?: ReadonlyMap<string, SqliteIntegrityCheckOptions>;
  stateFamilyBackedUp?: true;
  requireSnapshots?: true;
  retainSharedImage?: boolean;
}): Promise<MigrationMessages & { snapshots?: readonly { sourcePath: string; path: string }[] }> {
  const pending = new Set(params.pendingDatabasePaths);
  if (pending.size === 0) {
    return { changes: [], warnings: [] };
  }
  const sharedPath = resolveOpenClawStateSqlitePath(params.env);
  if (existsSync(sharedPath)) {
    if (isStatePostgres() && !params.stateFamilyBackedUp) {
      throw new Error(
        "PostgreSQL state requires an exact state-family backup before native database repairs. Run the Doctor migration backup phase first.",
      );
    }
    if (!isStatePostgres()) {
      pending.add(sharedPath);
    }
  }
  const { authority } = params;
  authority.assertCurrent();
  const disposable = params.requireSnapshots
    ? undefined
    : createDoctorRehearsalDatabaseCoverage(params.env);
  disposable?.admit(
    [...pending, ...params.databasePaths].filter(
      (pathname) => !params.retainSharedImage || pathname !== sharedPath,
    ),
  );
  const retainedPaths = [...new Set([...pending, ...params.databasePaths])].filter(
    (pathname) => !disposable?.excludes(pathname),
  );
  if (retainedPaths.length === 0) {
    disposable?.assertCurrent();
    return { changes: [], warnings: [] };
  }
  const { createVerifiedSqliteSnapshot } = await import("../infra/sqlite-snapshot.js");
  const { sanitizeOpenClawStateLeaseRows } =
    await import("../state/openclaw-state-snapshot-sanitizer.js");
  authority.assertCurrent();
  disposable?.assertCurrent();
  const sources = [
    ...new Set(
      [...pending]
        .filter((pathname) => !disposable?.excludes(pathname))
        .map((pathname) => realpathSync.native(pathname)),
    ),
  ];
  if (
    !params.requireSnapshots &&
    sources.length > 0 &&
    sources.every((sourcePath) => {
      const { dev, ino } = statSync(sourcePath, { bigint: true });
      return (
        dev !== 0n &&
        ino !== 0n &&
        params.verifiedSnapshots?.some((snapshot) => snapshot.dev === dev && snapshot.ino === ino)
      );
    })
  ) {
    return { changes: [], warnings: [] };
  }
  const inventory = [
    ...new Set([...sources, ...retainedPaths.map((pathname) => realpathSync.native(pathname))]),
  ]
    .toSorted()
    .map((pathname) => ({ path: pathname, identity: statSync(pathname, { bigint: true }) }));
  const backupDigest = createHash("sha256")
    .update(
      JSON.stringify([
        ...(params.repair ? [params.repair.key] : []),
        ...(params.migrationTables ? ["declared-schema-migrations"] : []),
        VERSION,
        resolveRuntimeServiceBuildId(),
        resolveRuntimeServiceCommit(),
        OPENCLAW_STATE_SCHEMA_VERSION,
        OPENCLAW_AGENT_SCHEMA_VERSION,
        inventory.map(({ path, identity }) => [path, String(identity.dev), String(identity.ino)]),
      ]),
    )
    .digest("hex");
  const backupId = [
    backupDigest.slice(0, 8),
    backupDigest.slice(8, 12),
    `8${backupDigest.slice(13, 16)}`,
    `8${backupDigest.slice(17, 20)}`,
    backupDigest.slice(20, 32),
  ].join("-");
  const assertInventory = () => {
    authority.assertCurrent();
    disposable?.assertCurrent();
    for (const { path: pathname, identity } of inventory) {
      const current = statSync(pathname, { bigint: true });
      if (!current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino) {
        throw new Error(`Pre-migration SQLite backup source changed: ${pathname}`);
      }
    }
  };
  const changes: string[] = [];
  const fullTargetFor = (sourcePath: string) =>
    doctorMigrationBackupPath(sourcePath, backupId, "full");
  const scopedTargetFor = (sourcePath: string) =>
    doctorMigrationBackupPath(sourcePath, backupId, "scoped");
  const targets = new Map<string, string>();
  for (const { path: sourcePath } of inventory) {
    const full = fullTargetFor(sourcePath);
    const scoped = scopedTargetFor(sourcePath);
    if (
      lstatSync(full, { throwIfNoEntry: false }) &&
      lstatSync(scoped, { throwIfNoEntry: false })
    ) {
      throw new Error(`Ambiguous pre-migration backup group for ${sourcePath}`);
    }
    targets.set(sourcePath, lstatSync(scoped, { throwIfNoEntry: false }) ? scoped : full);
  }
  const targetFor = (sourcePath: string) => targets.get(sourcePath)!;
  const anchor = existsSync(sharedPath) ? realpathSync.native(sharedPath) : inventory[0]!.path;
  const capturePath = `${fullTargetFor(anchor)}.capturing`;
  let capture = lstatSync(capturePath, { bigint: true, throwIfNoEntry: false });
  const hasSnapshots = inventory.some(
    ({ path: sourcePath }) =>
      lstatSync(targetFor(sourcePath), { throwIfNoEntry: false }) !== undefined,
  );
  if (!capture && !hasSnapshots) {
    assertInventory();
    const descriptor = openSync(capturePath, "wx", 0o600);
    try {
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    capture = lstatSync(capturePath, { bigint: true });
  }
  const assertCapture = () => {
    assertInventory();
    if (
      capture &&
      (!capture.isFile() ||
        capture.size !== 0n ||
        !sameFileMutationFingerprint(capture, lstatSync(capturePath, { bigint: true })))
    ) {
      throw new DoctorMaintenanceRefusalError(
        `Pre-migration SQLite backup capture marker changed: ${capturePath}`,
        { kind: "data-at-risk", reason: "incomplete-migration" },
      );
    }
  };
  const syncCaptureDirectory = () =>
    requireDirectorySync(
      syncDirectorySync(nodePath.dirname(capturePath)),
      "Migration backup directory",
    );
  if (capture) {
    assertCapture();
    syncCaptureDirectory();
    for (const { path: sourcePath } of inventory) {
      const targetPath = targetFor(sourcePath);
      const incomplete = lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
      if (!incomplete) {
        continue;
      }
      assertCapture();
      if (
        !incomplete.isFile() ||
        !sameFileMutationFingerprint(incomplete, lstatSync(targetPath, { bigint: true }))
      ) {
        throw new Error(`Incomplete pre-migration SQLite backup changed: ${targetPath}`);
      }
      unlinkSync(targetPath);
      changes.push(`Discarded incomplete pre-migration SQLite backup: ${targetPath}`);
    }
  }
  const inspections = new Map<string, ScopedMigrationInspection>();
  if (capture && params.migrationTables?.size) {
    const stateDir = realpathSync.native(resolveStateDir(params.env));
    try {
      for (const [sourcePath, tables] of params.migrationTables) {
        if (!isPathInside(stateDir, sourcePath)) {
          throw new ScopedMigrationSnapshotUnsupportedError(
            "source is outside offline restore custody",
          );
        }
        const readLocation = await params.resolveReadLocation?.(sourcePath);
        inspections.set(sourcePath, inspectScopedMigrationTables(sourcePath, tables, readLocation));
      }
    } catch (error) {
      if (!(error instanceof ScopedMigrationSnapshotUnsupportedError)) {
        throw error;
      }
      inspections.clear();
      changes.push(`Using full migration backups: ${error.message}`);
    }
  }
  if (capture) {
    for (const { path: sourcePath } of inventory) {
      targets.set(
        sourcePath,
        inspections.has(sourcePath) ? scopedTargetFor(sourcePath) : fullTargetFor(sourcePath),
      );
    }
  }
  const verification: MigrationArtifactVerification = new Map();
  const afterPublish = (guard: PublishedSqliteFileGuard) => {
    const verified = guard.assertTargetUnchanged();
    verification.set(`${verified.stat.dev}:${verified.stat.ino}`, verified);
    return verified.content.sha256;
  };
  for (const { path: sourcePath } of inventory) {
    assertCapture();
    const targetPath = targetFor(sourcePath);
    const sourceIntegrity = params.integrityChecks?.get(sourcePath);
    const backupIntegrity = sourceIntegrity?.schemaOnly
      ? { ...sourceIntegrity, schemaOnly: undefined }
      : sourceIntegrity;
    const existing = lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
    if (existing) {
      try {
        if (!existing.isFile()) {
          throw new Error("Backup must be a regular file");
        }
        if (targetPath === scopedTargetFor(sourcePath)) {
          const inspection = inspectScopedMigrationSnapshot(targetPath);
          if (inspection.sourcePath !== sourcePath) {
            throw new Error("Scoped backup belongs to another database");
          }
        } else {
          const snapshot = openNodeSqliteDatabase(resolveImmutableSqliteFileUri(targetPath), {
            readOnly: true,
          });
          try {
            snapshot.exec("PRAGMA trusted_schema = OFF;");
            assertCapture();
            assertSqliteIntegrity(snapshot, targetPath, backupIntegrity);
            params.repair?.validate?.(snapshot);
          } finally {
            snapshot.close();
          }
        }
        if (!sameFileMutationFingerprint(existing, lstatSync(targetPath, { bigint: true }))) {
          throw new Error("Backup changed during verification");
        }
      } catch (cause) {
        throw new DoctorMaintenanceRefusalError(
          `Cannot verify pre-migration SQLite backup: ${targetPath}. ${formatErrorMessage(cause)}. Restore the matching backup group before retrying; surviving snapshots were preserved.`,
          { kind: "data-at-risk", reason: "incomplete-migration" },
          { cause },
        );
      }
      if (targetPath === fullTargetFor(sourcePath)) {
        recordDoctorMigrationFullBackup(sourcePath, { path: targetPath });
      }
      changes.push(`Reused pre-migration SQLite backup: ${targetPath}`);
      continue;
    }
    if (!capture) {
      throw new DoctorMaintenanceRefusalError(
        `Completed pre-migration SQLite backup group is missing: ${targetPath}. Restore the matching backup group before retrying; surviving snapshots were preserved.`,
        { kind: "data-at-risk", reason: "incomplete-migration" },
      );
    }
    const inspection = inspections.get(sourcePath);
    const backup = inspection
      ? await createScopedMigrationSnapshot({
          sourcePath,
          readLocation: await params.resolveReadLocation?.(sourcePath),
          targetPath,
          tables: inspection.tables.map((table) => table.name),
          inspection,
          beforePublish: assertCapture,
          afterPublish,
        })
      : await createVerifiedSqliteSnapshot({
          sourcePath,
          targetPath,
          preserveRowIds: true,
          integrity: backupIntegrity,
          transform: sanitizeOpenClawStateLeaseRows,
          beforePublish: assertCapture,
          afterPublish: (guard) =>
            recordDoctorMigrationFullBackup(sourcePath, {
              path: targetPath,
              generation: afterPublish(guard),
            }),
          validate: params.repair?.validate,
        });
    assertCapture();
    changes.push(`Saved pre-migration SQLite backup: ${backup.path}`);
  }
  assertCapture();
  if (capture) {
    unlinkSync(capturePath);
  }
  syncCaptureDirectory();
  assertInventory();
  if (lstatSync(capturePath, { throwIfNoEntry: false })) {
    throw new DoctorMaintenanceRefusalError(
      `Pre-migration SQLite backup capture marker appeared during verification: ${capturePath}`,
      { kind: "data-at-risk", reason: "incomplete-migration" },
    );
  }
  const warnings: string[] = [];
  try {
    recordDoctorMigrationBackups(
      params.env,
      backupId,
      inventory.map(({ path, identity }) => ({ path, identity, archivePath: targetFor(path) })),
      params.migrationTables !== undefined,
      verification,
    );
  } catch (error) {
    warnings.push(
      `Migration backups remain protected; cleanup registration failed: ${formatErrorMessage(error)}`,
    );
  }
  return {
    changes,
    warnings,
    snapshots: inventory.map(({ path: sourcePath }) => ({
      sourcePath,
      path: targetFor(sourcePath),
    })),
  };
}
