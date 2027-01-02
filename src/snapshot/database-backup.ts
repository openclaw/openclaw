import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import path from "node:path";
import {
  createConfigReadError,
  createInvalidConfigError,
  formatInvalidConfigDetails,
  isConfigReadFailure,
} from "../config/io.invalid-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveDatabaseEngineSelection } from "../infra/database-engine/config.js";
import {
  getScopedDatabaseEngineSelection,
  withDatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import { readBackupEngineImage } from "../infra/database-engine/physical-store-inspection.js";
import { readBackupEngine, type BackupEngine } from "../infra/database-engine/physical-store.js";
import type { DatabasePortPluginOwners } from "../infra/database-engine/port-descriptor.js";
import type { DatabaseEngineSelection } from "../infra/database-engine/types.js";
import { hasActiveGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { runtimeProcessEntrypoints } from "../infra/runtime-process-entrypoints.js";
import { captureRuntimeWorkerSource } from "../infra/runtime-worker-generation.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { withSessionColdBackupCustody } from "../infra/session-cold-backup-custody.js";
import type { SqliteSnapshotValidator } from "../infra/sqlite-snapshot.types.js";
import type {
  CaptureGatewayOwner,
  GatewayLeaseRenewal,
  GatewayReleaseProof,
  PostgresRecoveryReconciliation,
} from "../infra/update-postgres-gateway-release.js";
import { resolveDefaultSecretProviderAlias } from "../secrets/ref-contract.js";
import {
  recordStartupCloneCompleted,
  type RecoveryReceipt,
} from "../update/postgres-clone-receipt.js";
import {
  PostgresRetirementDeferredError,
  pruneOrphanedPostgresCaptures,
  verifyPostgresCaptureOnConnection,
} from "./database-backup-core.worker.js";
import {
  PostgresRecoveryDatabaseMismatchError,
  type PostgresFamilyReply,
  type PostgresRetirementReply,
} from "./database-backup-errors.js";
import type {
  BackupTask,
  Capture,
  PostgresCloneRetirement,
  Restore,
} from "./database-backup.operations.js";
import type { PostgresExportEnvelope } from "./export-envelope.js";
import type { GitBackupIdentity, GitBackupManifest } from "./git-backup-codec.js";
export {
  captureDatabaseArtifact,
  assertDatabaseArtifact,
  syncPostgresCaptureParent,
} from "./database-backup-core.worker.js";
export {
  inspectPostgresUpgrade,
  verifyMatchedPostgresBackup,
} from "./database-backup.operations.js";
export { PostgresRetirementDeferredError, readBackupEngine, readBackupEngineImage };
export type { BackupEngine };

const offlineBackup = new AsyncLocalStorage<{
  config: OpenClawConfig;
  assertCurrent: () => void;
}>();

export async function runOfflineDatabaseBackup<T>(
  sourcePath: string,
  run: (scope: { config: OpenClawConfig; assertCurrent: () => void }) => Promise<T>,
  prepared?:
    | { config: OpenClawConfig; selection: DatabaseEngineSelection }
    | {
        configPath: string;
        configSourcePath?: string;
        mapIncludePath?: (absolutePath: string) => string;
        env?: NodeJS.ProcessEnv;
        postgresConnectionEnv?: string;
      },
  options?: { online?: true },
): Promise<T> {
  const existing = offlineBackup.getStore();
  if (existing) {
    existing.assertCurrent();
    return run(existing);
  }
  const { runWithLocalStateOwner } = await import("../cli/local-state-owner.js");
  const { resolveStateDir } = await import("../config/paths.js");
  if (hasActiveGatewayStateOwner(path.join(resolveStateDir(), "state", "openclaw.sqlite"))) {
    throw new Error(
      "PostgreSQL backup requires the Gateway stopped; stop through the service owner, then rerun.",
    );
  }
  const { createConfigIO } = await import("../config/config.js");
  const captured = prepared && "config" in prepared ? prepared : undefined;
  const runScoped = (
    config: OpenClawConfig,
    selection: DatabaseEngineSelection,
    assertCurrent: () => void,
  ) => {
    const scope = { config, assertCurrent };
    return withDatabaseEngineSelection(selection, () => offlineBackup.run(scope, () => run(scope)));
  };
  return runWithLocalStateOwner({
    method: "backup.create",
    params: {},
    target: sourcePath,
    onForeignOwner:
      captured && options?.online
        ? async ({ assertCurrent }) => runScoped(captured.config, captured.selection, assertCurrent)
        : "refuse",
    runLocal: async ({ assertCurrent }) => {
      assertCurrent();
      let config = captured?.config;
      if (!config) {
        const capturedPaths = prepared && "configPath" in prepared ? prepared : undefined;
        const io = createConfigIO({
          ...(prepared && "configPath" in prepared ? prepared : {}),
          observe: false,
          pluginValidation: "core-only",
        });
        const sourceRaw = capturedPaths?.configSourcePath
          ? await fs.readFile(capturedPaths.configSourcePath, "utf8")
          : undefined;
        assertCurrent();
        const snapshot = await (sourceRaw === undefined
          ? io.readConfigFileSnapshot()
          : io.readConfigFileSnapshotFromRaw(sourceRaw));
        assertCurrent();
        if (!snapshot.valid) {
          const details = formatInvalidConfigDetails(snapshot.issues);
          throw isConfigReadFailure(snapshot)
            ? createConfigReadError(snapshot, details)
            : createInvalidConfigError(snapshot.path, details);
        }
        config = snapshot.config;
        if (capturedPaths?.postgresConnectionEnv) {
          config = {
            ...config,
            database: {
              ...config.database,
              postgres: {
                ...config.database?.postgres,
                connection: {
                  source: "env",
                  provider: resolveDefaultSecretProviderAlias(config, "env"),
                  id: capturedPaths.postgresConnectionEnv,
                },
              },
            },
          };
        }
      }
      const selection = captured?.selection ?? (await resolveDatabaseEngineSelection(config));
      assertCurrent();
      return runScoped(config, selection, assertCurrent);
    },
  });
}

async function runBackupTask<T>(
  task: BackupTask,
  assertCurrent: () => void,
  signal?: AbortSignal,
  onCompleted?: (result: T) => void,
): Promise<T> {
  assertCurrent();
  const { WorkerTaskPool } = await import("../infra/worker-task-pool.js");
  const source = captureRuntimeWorkerSource(
    resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.databaseBackup),
  );
  const selection =
    getScopedDatabaseEngineSelection() ??
    (await resolveDatabaseEngineSelection(task.params.config));
  assertCurrent();
  return withDatabaseEngineSelection(selection, async () => {
    const pool = new WorkerTaskPool<BackupTask, T>({
      workerUrl: source.moduleUrl,
      maxWorkers: 1,
    });
    try {
      const result = await pool.run(task, signal ? { signal } : {});
      onCompleted?.(result);
      assertCurrent();
      return result;
    } finally {
      await pool.close();
    }
  });
}

export function capturePostgresBackup(
  params: Capture | Pick<Capture, "sourcePath" | "directory">,
): Promise<PostgresExportEnvelope> {
  if (!("config" in params)) {
    return runOfflineDatabaseBackup(params.sourcePath, ({ config, assertCurrent }) =>
      capturePostgresBackup({ ...params, config, assertCurrent, profile: "user-backup" }),
    );
  }
  const { assertCurrent, ...input } = params;
  const capture = () =>
    runBackupTask<PostgresExportEnvelope>({ operation: "capture", params: input }, assertCurrent);
  return input.profile === "user-backup" && !input.carrier
    ? withSessionColdBackupCustody(capture)
    : capture();
}

export async function createVerifiedDatabaseMigrationBackup(params: {
  sourcePath: string;
  targetPath: string;
  config: OpenClawConfig;
  assertCurrent: () => void;
  validate: SqliteSnapshotValidator;
}): Promise<{ path: string }> {
  params.assertCurrent();
  if (readBackupEngine(params.sourcePath).engine === "sqlite") {
    const { createVerifiedSqliteSnapshot } = await import("../infra/sqlite-snapshot.js");
    return createVerifiedSqliteSnapshot({
      sourcePath: params.sourcePath,
      targetPath: params.targetPath,
      preserveRowIds: true,
      beforePublish: params.assertCurrent,
      validate: params.validate,
    });
  }
  await capturePostgresBackup({
    sourcePath: params.sourcePath,
    directory: params.targetPath,
    profile: "exact",
    config: params.config,
    assertCurrent: params.assertCurrent,
  });
  using database = openNodeSqliteDatabase(path.join(params.targetPath, "database.sqlite"), {
    readOnly: true,
  });
  params.validate(database, params.targetPath);
  params.assertCurrent();
  return { path: params.targetPath };
}

export async function captureGitPostgresBackup(params: {
  snapshotPath: string;
  outputPath: string;
  identity: GitBackupIdentity;
  physicalEngine?: BackupEngine["engine"];
  excludeSecrets?: boolean;
}): Promise<GitBackupManifest | undefined> {
  if ((params.physicalEngine ?? readBackupEngine(params.snapshotPath).engine) !== "postgres") {
    return undefined;
  }
  const { captureRuntimeConfigAsyncReader } = await import("../config/config.js");
  const capturedConfig = await captureRuntimeConfigAsyncReader({
    observe: false,
    skipPluginValidation: true,
  })();
  const selection = await resolveDatabaseEngineSelection(capturedConfig);
  await fs.mkdir(params.outputPath, { mode: 0o700 });
  const exported = await runOfflineDatabaseBackup(
    params.snapshotPath,
    ({ config, assertCurrent }) =>
      capturePostgresBackup({
        sourcePath: params.snapshotPath,
        directory: path.join(params.outputPath, "postgres"),
        profile: "user-backup",
        config,
        assertCurrent,
        ...(params.excludeSecrets ? { gitIdentity: params.identity } : {}),
      }),
    { config: capturedConfig, selection },
    { online: true },
  );
  const { gitBackupRedaction } = await import("./git-backup-sanitizer.js");
  const redaction = gitBackupRedaction(
    params.identity,
    new Set(Object.keys(exported.verification.tables)),
    params.excludeSecrets === true,
    exported.source.owner,
  );
  const manifest: GitBackupManifest = {
    schemaVersion: 2,
    identity: params.identity,
    postgresSource: { storeId: exported.source.storeId, namespace: exported.source.namespace },
    userVersion: exported.exportSchemaVersion,
    ...redaction,
    tables: {},
  };
  await fs.writeFile(
    path.join(params.outputPath, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    { mode: 0o600 },
  );
  return manifest;
}

export function discardPostgresRestores(config: OpenClawConfig, namespaces: string[]) {
  return runBackupTask<void>({ operation: "discard", params: { config, namespaces } }, () => {});
}

export async function discardPostgresSchemaCaptures(
  config: OpenClawConfig,
  directories: readonly string[],
) {
  const { readSnapshotExportEnvelope } = await import("./export-envelope.js");
  const namespaces: string[] = [];
  for (const directory of directories) {
    const envelope = await readSnapshotExportEnvelope(directory);
    if (envelope.engine === "postgres" && envelope.manifest.schema) {
      namespaces.push(envelope.manifest.schema);
    }
  }
  if (namespaces.length > 0) {
    await discardPostgresRestores(config, namespaces);
  }
}

export function preparePostgresRestore({ assertCurrent, ...params }: Restore) {
  return runBackupTask<
    Awaited<
      ReturnType<typeof import("./database-backup.operations.js").preparePostgresRestoreInWorker>
    >
  >({ operation: "restore", params }, assertCurrent);
}

export async function verifyPostgresCaptureRows(
  config: OpenClawConfig,
  manifest: PostgresExportEnvelope,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const { withDatabasePortConnection } = await import("../infra/database-engine/port-provider.js");
  await withDatabasePortConnection(
    config,
    (db) => verifyPostgresCaptureOnConnection(db, manifest, config, signal),
    undefined,
    {
      signal,
      onSingleConnection() {
        throw new PostgresRetirementDeferredError();
      },
    },
  );
}

export async function prunePostgresSchemaCaptures(
  config: OpenClawConfig,
  params: Parameters<typeof pruneOrphanedPostgresCaptures>[1],
) {
  const { withDatabasePortConnection } = await import("../infra/database-engine/port-provider.js");
  const commitAbort = new AbortController();
  const signal = params.signal
    ? AbortSignal.any([params.signal, commitAbort.signal])
    : commitAbort.signal;
  return withDatabasePortConnection(
    config,
    (client, reserveControl) =>
      pruneOrphanedPostgresCaptures(
        client,
        { ...params, signal },
        { config, reserveControl, commitAbort },
      ),
    undefined,
    { signal, deferControl: true },
  );
}

export async function readPostgresBackupFamily(
  sourcePath: string,
  config: OpenClawConfig,
  databaseIdentity?: string,
  signal?: AbortSignal,
) {
  const result = await runBackupTask<PostgresFamilyReply>(
    { operation: "family", params: { sourcePath, config, databaseIdentity } },
    () => signal?.throwIfAborted(),
    signal,
  );
  if (typeof result === "string") {
    return result;
  }
  signal?.throwIfAborted();
  if (result?.family === "database-mismatch") {
    throw new PostgresRecoveryDatabaseMismatchError();
  }
  throw new Error("Invalid PostgreSQL backup family result");
}

export function fingerprintPostgresBackup(
  sourcePath: string,
  config: OpenClawConfig,
  pluginOwners?: DatabasePortPluginOwners,
  signal?: AbortSignal,
  databaseIdentity?: string,
) {
  return runBackupTask<string>(
    { operation: "fingerprint", params: { sourcePath, config, pluginOwners, databaseIdentity } },
    () => signal?.throwIfAborted(),
    signal,
  );
}

export function preflightPostgresUpgrade(sourcePaths: string[], config: OpenClawConfig) {
  return runBackupTask<void>(
    { operation: "preflight-upgrade", params: { sourcePaths, config } },
    () => {},
  );
}

export function clonePostgresUpgrade(
  sourcePath: string,
  anchorPath: string,
  config: OpenClawConfig,
  signal?: AbortSignal,
  databaseIdentity?: string,
  onCompleted?: (result: { namespace: string; databaseIdentity: string }) => void,
  recoveryReceipt?: RecoveryReceipt,
) {
  return runBackupTask<{ namespace: string; databaseIdentity: string }>(
    {
      operation: "clone-upgrade",
      params: { sourcePath, anchorPath, config, databaseIdentity, recoveryReceipt },
    },
    () => signal?.throwIfAborted(),
    signal,
    recoveryReceipt?.kind === "startup"
      ? (result) => {
          try {
            recordStartupCloneCompleted(recoveryReceipt, sourcePath, anchorPath, result);
          } finally {
            onCompleted?.(result);
          }
        }
      : onCompleted,
  );
}

export async function retirePostgresUpgrade(
  anchorPath: string,
  config: OpenClawConfig,
  activeAnchors: string[],
  databaseIdentity?: string,
  signal?: AbortSignal,
  clone?: PostgresCloneRetirement,
) {
  signal?.throwIfAborted();
  const result = await runBackupTask<PostgresRetirementReply>(
    {
      operation: "retire-upgrade",
      params: { anchorPath, config, activeAnchors, databaseIdentity, creating: clone },
    },
    () => {},
    signal,
  );
  if (result?.retirement === "database-mismatch") {
    signal?.throwIfAborted();
    throw new PostgresRecoveryDatabaseMismatchError();
  }
}

export function fingerprintPostgresUpdate(
  sourcePath: string,
  config: OpenClawConfig,
  signal?: AbortSignal,
  includeImage = false,
  captureOwner?: CaptureGatewayOwner,
) {
  return runBackupTask<{
    generation: string;
    contents: string;
    refreshMetadata: boolean;
    databaseIdentity: string;
    imageGeneration?: string;
    ownerRelease?: GatewayReleaseProof;
    renewal?: GatewayLeaseRenewal;
  }>(
    { operation: "fingerprint-update", params: { sourcePath, config, includeImage, captureOwner } },
    () => signal?.throwIfAborted(),
    signal,
  );
}

export function refreshPostgresUpdateRecovery(
  sourcePath: string,
  anchorPath: string,
  config: OpenClawConfig,
  databaseIdentity: string,
  imageGeneration: string,
  signal?: AbortSignal,
  reconcile?: PostgresRecoveryReconciliation,
) {
  return runBackupTask<string | false>(
    {
      operation: "refresh-update",
      params: { sourcePath, anchorPath, config, databaseIdentity, imageGeneration, reconcile },
    },
    () => signal?.throwIfAborted(),
    signal,
  );
}
