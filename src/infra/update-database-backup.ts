import fs from "node:fs/promises";
import path from "node:path";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { z } from "zod";
import type { DoctorRehearsalDatabaseCoverage } from "../commands/doctor-rehearsal-databases.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import {
  closeOpenClawStateDatabaseByPathAsync,
  openClawStateDatabaseCache,
} from "../state/openclaw-state-db-cache.js";
import {
  getOpenClawDatabaseMaintenanceScope,
  maintenanceOwnerHasSourceCustody,
  maintenanceOwnerMayCopySourcesInProcess,
} from "../state/openclaw-state-maintenance-context.js";
import { resolvePathViaExistingAncestorSync } from "./boundary-path.js";
import { resolveDatabaseFamilyEngines } from "./database-engine/registry.js";
import type { BackupEngine } from "./database-engine/types.js";
import { requireDirectorySync, syncDirectory } from "./directory-durability.js";
import { ignoreMissingPath } from "./errno.js";
import { formatErrorMessageWithCode } from "./errors.js";
import { isSqliteSnapshotFile } from "./sqlite-file-header.js";
import { resolveSqliteDatabaseFilePaths } from "./sqlite-files.js";
import { probeSqliteDatabaseHeaders } from "./sqlite-header-probe.js";
import { throwSqliteLifecycleErrors } from "./sqlite-lifecycle-errors.js";
import { createPrivateSqliteDirectory } from "./sqlite-private-directory.js";
import { retainSnapshotWork } from "./sqlite-readonly-location-cleanup.js";
import type { PreparedSqliteSnapshotSource } from "./sqlite-readonly-location.types.js";
import { measureUpdateStateFiles } from "./update-candidate-io.js";
import { UpdateStateDatabaseOwnerSchema, recoveryOwner } from "./update-candidate-paths.js";
import type { UpdateStateInspectionProgress } from "./update-candidate-state.diagnostics.js";
import {
  parseUpdateStateInspectionWorker,
  runUpdateStateInspectionWorker,
} from "./update-candidate-state.inspection.js";
import {
  discoverUpdateStateSchemaInspectionInProcess,
  UpdateStateSchemaInspectionPlanSchema,
} from "./update-candidate-state.js";
import {
  readUpdateStateDatabaseSizes,
  readUpdateStateDatabaseSizesInProcess,
} from "./update-candidate-state.sizes.js";
import {
  inspectRestorableDatabaseFiles,
  prepareRestorableDatabaseFiles,
} from "./update-database-backup-files.js";
import { checkUpdateDatabaseBackupSpace } from "./update-database-backup-space.js";
import type { SqliteDatabaseGenerationReceipt } from "./update-database-generations.js";
import {
  readUpdatePhysicalDatabaseObservation,
  readUpdatePostgresDatabaseGenerations,
  rereadUpdatePhysicalDatabaseGeneration,
} from "./update-physical-database-generations.js";
import type { UpdateRecoveryCaptureAcquisition } from "./update-recovery-capture-acquisition.js";

export const UpdateDatabaseBackupSchema = z.object({
  directory: z.string(),
  databases: z.array(
    z.object({
      path: z.string(),
      snapshotPath: z.string(),
      userVersion: z.number().int().nonnegative(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/u),
      sizeBytes: z.number().int().nonnegative(),
      engine: z.literal("postgres").optional(),
      storeId: z.string().uuid().optional(),
      namespace: z.string().optional(),
      exportDirectory: z.string().optional(),
    }),
  ),
  pluginOwners: z
    .record(
      z.string(),
      z.object({
        id: z.string(),
        rootDir: z.string(),
        source: z.string(),
        origin: z.enum(["bundled", "global", "workspace", "config"]),
      }),
    )
    .optional(),
  missingPaths: z.array(z.string()),
  sourcePaths: z.array(z.string()),
  sourceGenerations: z.record(z.string(), z.string().nullable()),
  /** Manual original images held under maintenance custody; never automatic rollback authority. */
  originalCaptureSourcePaths: z.array(z.string()).optional(),
  databaseOwners: z
    .array(UpdateStateDatabaseOwnerSchema.and(z.object({ path: z.string() })))
    .optional(),
  warnings: z.array(z.string()),
});
export type UpdateDatabaseBackup = z.infer<typeof UpdateDatabaseBackupSchema> & {
  migration?: {
    name: string;
    backup: string;
    from: Record<string, string | null>;
    to: Record<string, string | null>;
  };
  restoreRefusal?: string;
  restoreRefusalDiagnostics?: string[];
  /**
   * The run's plugin cohort pair, bound at capture while the state is still on the
   * previous schema. Restore runs in the previous build, which cannot admit a
   * migrated (newer) schema through its normal state reads.
   */
  pluginCohortRecovery?: import("./update-plugin-cohort-schema.js").PluginCohortRecoveryBinding;
};

type BackupInput = {
  backupRoot: string;
  stateDir: string;
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  additionalPaths?: readonly string[];
  additionalFiles?: readonly string[];
  preserveSourceArtifacts?: boolean;
  integrityCheck?: "quick" | "full";
  /** Native migration owns the stopped Gateway until Doctor takes custody. */
  stopped?: boolean;
  postgresOffline?: boolean;
  /** Rollback captures stay on the PostgreSQL server; the owner drops them on retirement. */
  postgresSchemaCaptures?: boolean;
  /** Migration exporters may require a physical engine before any server export. */
  sourceEngine?: "sqlite";
  /** Manual recovery evidence: live commits after its coherent image change nothing it promises. */
  originalState?: boolean;
  pluginOwners?: UpdateDatabaseBackup["pluginOwners"];
};
type InspectionPlan = z.infer<typeof UpdateStateSchemaInspectionPlanSchema>;

async function loadUpdateDatabaseBackupRuntime() {
  const [{ discoverBackupDatabasePaths }, { readBackupEngines }] = await Promise.all([
    import("./backup-sqlite-snapshot.js"),
    import("./database-engine/physical-store.js"),
  ]);
  return { discoverBackupDatabasePaths, readBackupEngines };
}

let backupRuntime: ReturnType<typeof loadUpdateDatabaseBackupRuntime> | undefined;

/** Resolve the backup's lazy modules before an updater replaces its own dist tree. */
export function prepareUpdateDatabaseBackupRuntime() {
  return (backupRuntime ??= loadUpdateDatabaseBackupRuntime());
}

async function canonicalDatabaseInventory(
  plan: InspectionPlan,
  includeOwners: boolean,
  additionalPaths: readonly string[] = [],
  additionalFiles: readonly string[] = [],
  excludedDatabasePaths: readonly string[] = [],
) {
  const present = new Set<string>();
  const missing = new Set<string>();
  const owners = new Map<string, NonNullable<UpdateDatabaseBackup["databaseOwners"]>[number]>();
  const excluded = new Set(excludedDatabasePaths.flatMap(resolveSqliteDatabaseFilePaths));
  const isExcluded = (file: string) => excluded.has(resolvePathViaExistingAncestorSync(file));
  const selectedPaths = new Set(
    additionalPaths.filter((file) => !isExcluded(file)).map((file) => path.resolve(file)),
  );
  // Header readers close only in this backup child, outside the updater's SQLite lock lifetime.
  for (const file of additionalFiles) {
    if (isExcluded(file)) {
      continue;
    }
    const resolved = path.resolve(file);
    if (!selectedPaths.has(resolved) && (await isSqliteSnapshotFile(resolved))) {
      selectedPaths.add(resolved);
    }
  }
  const sources = [
    ...plan.files.map(([, database]) => database),
    ...[...selectedPaths].map((file) => ({ spellings: [file], owners: undefined })),
  ];
  for (const database of sources) {
    for (const spelling of database.spellings) {
      if (isExcluded(spelling)) {
        continue;
      }
      let canonical: string;
      try {
        canonical = await fs.realpath(spelling);
        present.add(canonical);
      } catch (error) {
        ignoreMissingPath(error);
        // A dangling alias is not proof that a database was absent.
        const entry = await fs.lstat(spelling).catch(ignoreMissingPath);
        if (entry) {
          throw new Error(`Update database path cannot be resolved: ${spelling}`, { cause: error });
        }
        canonical = resolvePathViaExistingAncestorSync(spelling);
        missing.add(canonical);
      }
      for (const owner of database.owners?.flatMap(recoveryOwner) ?? []) {
        const entry = { path: canonical, ...owner };
        owners.set(JSON.stringify(entry), entry);
      }
    }
  }
  return {
    present: [...present].toSorted(),
    missing: [...missing].toSorted(),
    sourcePaths: [
      ...new Set(
        sources.flatMap((database) => database.spellings).filter((file) => !isExcluded(file)),
      ),
    ].toSorted(),
    databaseOwners: includeOwners
      ? [...owners]
          .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
          .map(([, owner]) => owner)
      : undefined,
  };
}

/** No logical writes; the caller separately decides whether automatic restoration is safe. */
export async function createUpdateDatabaseBackupInProcess(
  input: BackupInput & {
    stagingRoot: string;
    inspectionPlan: InspectionPlan;
    /** Exact families admitted by the owning Doctor before launching this backup child. */
    excludedDatabasePaths?: readonly string[];
    /** Source custody prepared by the parent only for manual original-state capture. */
    originalCaptureSourcePaths?: readonly string[];
    /** Engines the custody-holding parent already classified; each probe copies the source. */
    sourceEngines?: Readonly<Record<string, BackupEngine>>;
    onProgress?: (progress: UpdateStateInspectionProgress) => void;
  },
): Promise<UpdateDatabaseBackup> {
  const directory = await fs.realpath(`${input.backupRoot}.databases`);
  // Older parents strip owners from discovery before calling the candidate worker.
  // Compare the same admitted dialect; absent metadata must not become an inventory change.
  const inspectionPlan = input.inspectionPlan;
  const includeOwners = inspectionPlan.files.some(([, database]) => database.owners !== undefined);
  const inventoryFor = (plan: InspectionPlan) =>
    canonicalDatabaseInventory(
      plan,
      includeOwners,
      input.additionalPaths,
      input.additionalFiles,
      input.excludedDatabasePaths,
    );
  const inventory = await inventoryFor(inspectionPlan);
  // Preflight reserves no space; admit the complete family before checkpointing.
  const { warnings } = await checkUpdateDatabaseBackupSpace(
    directory,
    await measureUpdateStateFiles(inventory.present),
  );
  const { identities, checkpointed } = await prepareRestorableDatabaseFiles(
    inventory.present,
    input.stopped,
  );
  const { createStoppedSqliteSnapshot, createVerifiedSqliteSnapshot } =
    await import("./sqlite-snapshot.js");
  const { AGENT_FTS_SCHEMAS } = await import("../state/openclaw-agent-fts-schema.js");
  const databases: UpdateDatabaseBackup["databases"] = [];
  const sourceGenerations: UpdateDatabaseBackup["sourceGenerations"] = Object.fromEntries(
    inventory.missing.map((file) => [file, null]),
  );
  const readGeneration = async (
    file: string,
    observation?: ReturnType<typeof readUpdatePhysicalDatabaseObservation>,
    receipt?: SqliteDatabaseGenerationReceipt,
  ): Promise<{ generation?: string; emptyReaderAlternate?: string }> => {
    try {
      if (observation) {
        if (!observation.generation.ok) {
          throw observation.generation.error;
        }
        const generation =
          observation.engine?.engine === "postgres"
            ? (await readUpdatePostgresDatabaseGenerations([file], input.pluginOwners))[file]
            : (observation.generation.value ?? undefined);
        return { generation, emptyReaderAlternate: observation.emptyReaderAlternate };
      }
      return await rereadUpdatePhysicalDatabaseGeneration(file, receipt, input.pluginOwners);
    } catch (error) {
      warnings.push(
        `Database write generation unavailable for ${file}: ${formatErrorMessageWithCode(error)}`,
      );
      return {};
    }
  };
  const { readBackupEngine } = await import("./database-engine/physical-store.js");
  const { readBackupEngineImage } = await import("./database-engine/physical-store-inspection.js");
  const requestedOriginalSources = new Set(input.originalCaptureSourcePaths);
  const preserveSourceArtifacts = input.stopped || input.preserveSourceArtifacts;
  const stoppedSources = new Set(
    inventory.present.filter(
      (file) =>
        input.stopped &&
        !identities.has(`${file}-journal`) &&
        (identities.get(`${file}-wal`)?.size ?? 0n) === 0n,
    ),
  );
  // The inventory gate can yield before every image is consumed. Retain the whole
  // interval so signal cleanup cannot retire a later family's staging token.
  return retainSnapshotWork(
    Promise.resolve().then(async () => {
      const heldImages = new Set<PreparedSqliteSnapshotSource>();
      let failed: { cause: unknown } | undefined;
      try {
        const observations = new Map<
          string,
          ReturnType<typeof readUpdatePhysicalDatabaseObservation>
        >();
        // Reuse classification from the generation image; only a failed acquisition needs
        // an engine probe. PostgreSQL access still waits for the inventory custody gate.
        const engines = new Map(
          inventory.present
            .filter((file) => !stoppedSources.has(file))
            .map((file) => {
              const observation =
                !input.stopped && !requestedOriginalSources.has(file)
                  ? readUpdatePhysicalDatabaseObservation(file, input.stagingRoot)
                  : undefined;
              if (observation) {
                observations.set(file, observation);
                if (observation.preparedSource) {
                  heldImages.add(observation.preparedSource);
                }
              }
              const engine =
                observation?.engine ??
                input.sourceEngines?.[file] ??
                (preserveSourceArtifacts || requestedOriginalSources.has(file)
                  ? withArtifactPreservingStateReads(() => readBackupEngine(file))
                  : readBackupEngine(file));
              return [file, engine];
            }),
        );
        if (
          input.sourceEngine === "sqlite" &&
          [...engines.values()].some((engine) => engine.engine !== "sqlite")
        ) {
          throw new Error(
            "This capture requires physical SQLite sources; no PostgreSQL data was exported.",
          );
        }
        const originalCaptureSources = new Set(
          input.originalCaptureSourcePaths?.filter(
            (file) => engines.get(file)?.engine === "sqlite",
          ),
        );
        if (
          [...engines.values()].some((engine) => engine.engine === "postgres") &&
          !input.postgresOffline &&
          !input.stopped
        ) {
          throw new Error(
            "PostgreSQL update capture requires exclusive ownership; stop through the service owner, then rerun.",
          );
        }
        const sources = inventory.present.map(
          (source, index) => [`payload/${index}.sqlite`, source] as const,
        );
        for (const [relativePath, sourcePath] of sources) {
          input.onProgress?.({ phase: "pre-migration database backup", path: sourcePath });
          if (databases.length === 0) {
            await createPrivateSqliteDirectory(path.join(directory, "payload"));
            // Retained images must be identifiable even if capture stops or history is compacted.
            await fs.writeFile(
              path.join(directory, "sources.json"),
              `${JSON.stringify(Object.fromEntries(sources), null, 2)}\n`,
              {
                flag: "wx",
                mode: 0o600,
                flush: true,
              },
            );
            requireDirectorySync(await syncDirectory(directory), "Database backup source map");
          }
          const snapshotPath = path.join(directory, relativePath);
          const retainGeneration =
            !input.stopped && !input.originalState && !originalCaptureSources.has(sourcePath);
          const before = retainGeneration
            ? await readGeneration(sourcePath, observations.get(sourcePath))
            : undefined;
          const preparedSource = observations.get(sourcePath)?.preparedSource;
          if (preparedSource) {
            // Publication now owns cleanup, including refusal before its first write.
            heldImages.delete(preparedSource);
          }
          const snapshot = stoppedSources.has(sourcePath)
            ? await createStoppedSqliteSnapshot({
                sourcePath,
                targetPath: snapshotPath,
                sourceIdentity: identities.get(sourcePath)!,
                integrity: checkpointed.has(sourcePath)
                  ? { check: input.integrityCheck ?? "full", ftsSchemas: AGENT_FTS_SCHEMAS }
                  : undefined,
              })
            : await createVerifiedSqliteSnapshot({
                sourcePath,
                targetPath: snapshotPath,
                sourceAcquisition: {
                  mode: "isolated-process",
                  stagingRoot: input.stagingRoot,
                  preserveSourceArtifacts,
                  preparedSource,
                },
                preserveRowIds: true,
                requireNonEmptySource: true,
                // Owned FTS indexes are derived; whichever runtime admits this copy rebuilds them.
                integrity:
                  engines.get(sourcePath)?.engine === "sqlite"
                    ? { check: input.integrityCheck ?? "full", ftsSchemas: AGENT_FTS_SCHEMAS }
                    : undefined,
              });
          // Checkpointed stopped stores already have a private image; classify that image
          // instead of copying and comparing the complete source again just for its anchor.
          const engine = engines.get(sourcePath) ?? readBackupEngineImage(snapshotPath, sourcePath);
          // Stopped, checkpointed stores are classified from the private image, not above.
          if (input.sourceEngine === "sqlite" && engine.engine !== "sqlite") {
            throw new Error(
              "This capture requires physical SQLite sources; no PostgreSQL data was exported.",
            );
          }
          if (requestedOriginalSources.has(sourcePath) && engine.engine === "sqlite") {
            originalCaptureSources.add(sourcePath);
          }
          let postgres;
          if (engine.engine === "postgres") {
            const { capturePostgresBackup } = await import("../snapshot/database-backup.js");
            const exportDirectory = `${snapshotPath}.postgres`;
            // Client credential rollback reads the shared state family's portable image.
            const schemaCapture =
              input.postgresSchemaCaptures &&
              resolvePathViaExistingAncestorSync(sourcePath) !==
                resolvePathViaExistingAncestorSync(
                  path.join(input.stateDir, "state", "openclaw.sqlite"),
                );
            await capturePostgresBackup({
              sourcePath,
              directory: exportDirectory,
              profile: "exact",
              config: input.config,
              pluginOwners: input.pluginOwners,
              assertCurrent: () => {},
              ...(schemaCapture ? { carrier: "postgres-schema" as const } : {}),
            });
            postgres = { ...engine, exportDirectory };
          }
          // Automatic rollback keeps write attribution after custody ends. Manual original
          // capture stays under its maintenance owner and never grants restore authority.
          if (retainGeneration) {
            const after = await readGeneration(
              sourcePath,
              undefined,
              observations.get(sourcePath)?.sqliteReceipt,
            );
            // Like Doctor admission, a non-writing open or close between the reads is no write.
            const expected = before?.generation;
            if (
              expected !== undefined &&
              after.generation !== undefined &&
              (expected === after.generation || expected === after.emptyReaderAlternate)
            ) {
              sourceGenerations[sourcePath] = after.generation;
            } else {
              warnings.push(
                `Database write generation changed or could not be confirmed during capture (the running Gateway may have written to it); automatic rollback keeps the live database instead of this snapshot: ${sourcePath}`,
              );
            }
          }
          databases.push({
            path: sourcePath,
            snapshotPath,
            userVersion: snapshot.userVersion,
            sha256: snapshot.sha256,
            sizeBytes: snapshot.sizeBytes,
            ...postgres,
          });
        }
        const current = await inventoryFor(
          await discoverUpdateStateSchemaInspectionInProcess({
            ...input,
            preserveSourceArtifacts,
            sharedDatabaseImage: input.stopped
              ? databases.find(
                  (database) =>
                    database.path === path.resolve(input.stateDir, "state", "openclaw.sqlite"),
                )?.snapshotPath
              : undefined,
          }),
        );
        if (JSON.stringify(current) !== JSON.stringify(inventory)) {
          throw new Error(
            "Update database inventory changed during backup; retry after writers stop.",
          );
        }
        await inspectRestorableDatabaseFiles(inventory.present, identities, input.stopped);
        return {
          directory,
          databases,
          missingPaths: inventory.missing,
          sourcePaths: inventory.sourcePaths,
          sourceGenerations,
          ...(input.originalCaptureSourcePaths
            ? { originalCaptureSourcePaths: [...originalCaptureSources] }
            : {}),
          databaseOwners: inventory.databaseOwners,
          warnings,
          ...(input.pluginOwners ? { pluginOwners: input.pluginOwners } : {}),
        };
      } catch (cause) {
        failed = { cause };
        throw cause;
      } finally {
        const errors: unknown[] = [];
        for (const { prepared } of heldImages) {
          try {
            if (!(await prepared.cleanupAsync())) {
              errors.push(
                new Error(`Update database image cleanup did not settle: ${prepared.location}`),
              );
            }
          } catch (error) {
            errors.push(error);
          }
        }
        if (errors.length) {
          throwSqliteLifecycleErrors(
            failed ? [failed.cause, ...errors] : errors,
            "Update database capture and retained image cleanup failed",
          );
        }
      }
    }),
  );
}

/** Retain raw, verified database files separately from the old package fingerprint. */
export async function createUpdateDatabaseBackup({
  acquisition,
  purpose,
  additionalFiles: candidateFiles,
  nodeRunner = process.execPath,
  timeoutMs,
  signal: callerSignal,
  rehearsal,
  retryAdvice,
  ...input
}: BackupInput & {
  acquisition?: UpdateRecoveryCaptureAcquisition;
  /** Original-state evidence is only ever restored manually, so it never records generations. */
  purpose?: "original-state";
  nodeRunner?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  rehearsal?: DoctorRehearsalDatabaseCoverage;
  retryAdvice?: boolean;
}): Promise<UpdateDatabaseBackup> {
  if (
    purpose === "original-state" &&
    acquisition?.mode !== "maintenance-owner" &&
    Object.values(resolveDatabaseFamilyEngines(input.config)).includes("postgres")
  ) {
    const { acquireGatewayLock } = await import("./gateway-lock.js");
    const owner = await acquireGatewayLock({
      env: input.env,
      role: "sqlite-maintenance",
      allowInTests: true,
      timeoutMs: 0,
    });
    if (!owner) {
      throw new Error("PostgreSQL original capture requires exclusive state ownership.");
    }
    let retainOwner = false;
    try {
      await closeOpenClawStateDatabaseByPathAsync(
        path.join(input.stateDir, "state", "openclaw.sqlite"),
      );
      owner.assertCurrent();
      return await owner.run(async () => {
        const backup = await createUpdateDatabaseBackup({
          ...input,
          purpose,
          additionalFiles: candidateFiles,
          acquisition: { mode: "maintenance-owner" },
          nodeRunner,
          timeoutMs,
          signal: callerSignal,
          rehearsal,
          retryAdvice,
        });
        owner.assertCurrent();
        return backup;
      });
    } catch (error) {
      // An unjoined inspection child still owns the source read interval.
      retainOwner = hasCommandProcessCleanupError(error);
      throw error;
    } finally {
      if (!retainOwner) {
        await owner.release();
      }
    }
  }
  const controller = new AbortController();
  const { discoverBackupDatabasePaths, readBackupEngines } =
    await prepareUpdateDatabaseBackupRuntime();
  const prepared = Object.values(resolveDatabaseFamilyEngines(input.config)).includes("postgres")
    ? await (await import("./backup-database-discovery.js")).preparePostgresBackupDiscovery(input)
    : {
        // Read legacy SQLite registrations from the private inspection copy, before admission.
        paths: await withArtifactPreservingStateReads(() =>
          discoverBackupDatabasePaths({ ...input, agentRegistry: [] }),
        ),
        pluginOwners: undefined,
      };
  const additionalPaths = [...(input.additionalPaths ?? []), ...prepared.paths].map((file) =>
    path.resolve(file),
  );
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, controller.signal])
    : controller.signal;
  const work = (async () => {
    signal.throwIfAborted();
    const backupRoot = path.resolve(input.backupRoot);
    const directory = `${backupRoot}.databases`;
    await createPrivateSqliteDirectory(directory);
    const identity = await fs.lstat(directory, { bigint: true });
    try {
      const sourceEnv = input.env ?? process.env;
      const worker = { nodeRunner, timeoutMs, signal, sourceEnv, stagingRoot: directory };
      // Each SQLite reader owns its token-protected scratch beneath this private backup directory.
      const workerInput = {
        ...input,
        ...(prepared.pluginOwners ? { pluginOwners: prepared.pluginOwners } : {}),
        preserveSourceArtifacts: input.stopped || input.preserveSourceArtifacts,
        additionalPaths,
        backupRoot,
        stagingRoot: directory,
      };
      const shared = path.resolve(input.stateDir, "state", "openclaw.sqlite");
      const scope = getOpenClawDatabaseMaintenanceScope();
      const custody =
        acquisition?.mode === "maintenance-owner" &&
        maintenanceOwnerHasSourceCustody(scope, shared) &&
        !openClawStateDatabaseCache.isOpenClawStateDatabaseOpen(shared);
      // Only maintenance admission classifies here, and its backup worker reuses the
      // result. Other callers let that worker inspect engines without another source image.
      const engines = custody
        ? withArtifactPreservingStateReads(() => readBackupEngines(prepared.paths))
        : undefined;
      const postgres = Object.values(engines ?? {}).some(({ engine }) => engine === "postgres");
      const inspectionPlan =
        custody && maintenanceOwnerMayCopySourcesInProcess(scope, shared)
          ? await discoverUpdateStateSchemaInspectionInProcess({
              ...workerInput,
              stagingRoot: directory,
              preserveSourceArtifacts: true,
            })
          : parseUpdateStateInspectionWorker(
              await runUpdateStateInspectionWorker({
                ...worker,
                retryAdvice,
                input: { ...workerInput, mode: "discover" },
                databases: custody
                  ? await readUpdateStateDatabaseSizesInProcess([shared], signal)
                  : await readUpdateStateDatabaseSizes([shared], worker),
              }),
              UpdateStateSchemaInspectionPlanSchema,
            );
      rehearsal?.assertCurrent();
      const discoveredFiles = inspectionPlan.files.flatMap(([, database]) => database.spellings);
      const excludedDatabasePaths = rehearsal?.admit(discoveredFiles);
      const files = new Set([...discoveredFiles, ...additionalPaths]);
      const unclassified = (candidateFiles ?? [])
        .map((file) => path.resolve(file))
        .filter((file) => !files.has(file) && !rehearsal?.excludes(file));
      signal.throwIfAborted();
      // Classify protected payload files in a separate process to preserve the updater's POSIX locks.
      const headers = probeSqliteDatabaseHeaders(
        unclassified.filter((file) => !file.endsWith(".sqlite")),
      );
      signal.throwIfAborted();
      const additionalFiles = unclassified.filter(
        (file) => file.endsWith(".sqlite") || headers.get(file),
      );
      for (const file of additionalFiles) {
        files.add(file);
      }
      const databaseFiles = [...files].filter((file) => !rehearsal?.excludes(file));
      const capturedInput = {
        ...workerInput,
        ...(purpose === "original-state" ? { originalState: true } : {}),
        additionalFiles,
        excludedDatabasePaths,
        postgresOffline: input.postgresOffline || custody,
      };
      let originalCaptureSourcePaths: string[] | undefined;
      if (purpose === "original-state" && custody) {
        const { isOpenClawAgentDatabaseOpen } = await import("../state/openclaw-agent-db.js");
        originalCaptureSourcePaths = [
          ...new Set(databaseFiles.map(resolvePathViaExistingAncestorSync)),
        ].filter(
          (file) =>
            maintenanceOwnerHasSourceCustody(scope, file) &&
            !openClawStateDatabaseCache.isOpenClawStateDatabaseOpen(file) &&
            !isOpenClawAgentDatabaseOpen(file),
        );
      }
      rehearsal?.assertCurrent();
      const databases = custody
        ? await readUpdateStateDatabaseSizesInProcess(databaseFiles, signal)
        : await readUpdateStateDatabaseSizes(databaseFiles, worker);
      if (postgres) {
        scope!.assertAdmission();
      }
      const backup = parseUpdateStateInspectionWorker(
        await runUpdateStateInspectionWorker({
          ...worker,
          retryAdvice,
          input: {
            ...capturedInput,
            mode: "database-backup",
            inspectionPlan,
            originalCaptureSourcePaths,
            sourceEngines: engines,
          },
          ...(custody ? { ioBudget: "deadline" as const } : {}),
          databases,
        }),
        UpdateDatabaseBackupSchema,
      );
      if (postgres) {
        scope!.assertAdmission();
      }
      rehearsal?.assertCurrent();
      if (!sameFileIdentity(identity, await fs.lstat(directory, { bigint: true }))) {
        throw new Error(`Database backup directory changed during capture: ${directory}.`);
      }
      requireDirectorySync(await syncDirectory(path.dirname(directory)), "Database backup parent");
      return backup;
    } catch (error) {
      // Partial artifacts stay with recovery; this parent never races the SQLite scratch owners.
      throw new Error(
        `${formatErrorMessageWithCode(error)}. Database backup files retained at ${directory}.`,
        { cause: error },
      );
    }
  })();
  return retainSnapshotWork(work, () => controller.abort());
}
