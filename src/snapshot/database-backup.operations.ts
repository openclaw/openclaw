import { randomUUID } from "node:crypto";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { withTempWorkspace } from "@openclaw/fs-safe/temp";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Client } from "pg";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getScopedDatabaseEngineSelection } from "../infra/database-engine/context.js";
import {
  readBackupEngineImage,
  readEngineAnchorIdentity,
} from "../infra/database-engine/physical-store-inspection.js";
import { readBackupEngine, type BackupEngine } from "../infra/database-engine/physical-store.js";
import type {
  DatabasePortPluginOwners,
  PortDescriptor,
} from "../infra/database-engine/port-descriptor.js";
import {
  withDatabasePortPostgres,
  withDatabasePortConnection,
} from "../infra/database-engine/port-provider.js";
import { admitDatabasePortDescriptor } from "../infra/database-engine/port.worker.js";
import {
  assertPostgresCatalog,
  postgresCatalogQuery,
  readPostgresCatalog,
} from "../infra/database-engine/postgres-catalog.js";
import {
  postgresCopyAclSql,
  preflightPostgresCopyAcl,
} from "../infra/database-engine/postgres-copy-acl.js";
import { readPostgresPortCapabilities } from "../infra/database-engine/postgres-port-capabilities.js";
import {
  assertDatabasePortNamespaceOwner,
  readPostgresStoreMetadata,
} from "../infra/database-engine/postgres-store-metadata.js";
import { DEFERRED_PLUGIN_MIGRATION_RUN_PREFIX } from "../infra/deferred-plugin-migrations.contract.js";
import {
  publishFileNoClobber,
  requireDirectorySync,
  syncDirectory,
} from "../infra/directory-durability.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { copyFileHandle } from "../infra/file-descriptor.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { readSqliteSchemaObjects } from "../infra/sqlite-schema-admission.js";
import { quoteSqliteIdentifier as quote } from "../infra/sqlite-schema-sql.js";
import { createVerifiedSqliteSnapshot } from "../infra/sqlite-snapshot.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import {
  assertPluginCohortDatabaseRestoreRecords,
  assertPluginCohortDatabaseRestoreMigrations,
  type PluginCohortDatabaseMigrationRow,
} from "../infra/update-plugin-cohort-records.js";
import {
  PLUGIN_COHORT_RECOVERY_KEY_PREFIX,
  type PluginCohortRecoveryBinding,
} from "../infra/update-plugin-cohort-schema.js";
import type {
  CaptureGatewayOwner,
  PostgresRecoveryReconciliation,
} from "../infra/update-postgres-gateway-release.js";
import { refreshPostgresUpdateRecoveryMetadata } from "../infra/update-postgres-recovery-metadata.js";
import { UPDATE_RECOVERY_KEY_PREFIX } from "../infra/update-run-recovery-keys.js";
import { decodePluginCohortRecoveryPairRows } from "../infra/update-run-recovery-store.js";
import { INSTALLED_PLUGIN_INDEX_STATE_KEY } from "../plugins/plugin-metadata-state.kernel.js";
import {
  anchorName,
  creatingAnchorName,
  cloneNamespaceComment,
  directory as recoveryDirectory,
  openCloneReceipt,
  openExistingCloneReceipt,
  recordCreatingClone,
  type CreatingClone,
  type RecoveryReceipt,
} from "../update/postgres-clone-receipt.js";
import {
  captureDatabaseArtifact,
  capturePostgresSchema,
  inspectPostgresUpdateSnapshot,
  clonePostgresSchema,
  exportPostgresBackup,
  restorePostgresBackup,
  discardPostgresNamespace,
} from "./database-backup-core.worker.js";
import {
  PostgresRecoveryDatabaseMismatchError,
  type PostgresFamilyReply,
  type PostgresRetirementReply,
} from "./database-backup-errors.js";
import {
  readSnapshotExportEnvelope,
  verifyPostgresExportEnvelope,
  type PostgresExportEnvelope,
} from "./export-envelope.js";
import type { GitBackupIdentity } from "./git-backup-codec.js";
import {
  fingerprintPostgresGeneration,
  inspectPostgresGeneration,
  readPostgresConnectionIdentity,
} from "./postgres-generation.js";

export async function verifyMatchedPostgresBackup(
  directory: string,
  profile: PostgresExportEnvelope["profile"],
  expectedSource?: { storeId: string; namespace: string },
) {
  if ((await fs.readdir(directory)).includes(".pending")) {
    throw new Error("PostgreSQL backup is incomplete.");
  }
  const envelope = await readSnapshotExportEnvelope(directory);
  if (envelope.engine !== "postgres") {
    throw new Error("Expected a matched PostgreSQL export.");
  }
  await verifyPostgresExportEnvelope(directory, envelope.manifest, inspectHeldAnchor, profile);
  if (
    expectedSource &&
    (envelope.manifest.source.storeId !== expectedSource.storeId ||
      envelope.manifest.source.namespace !== expectedSource.namespace)
  ) {
    throw new Error("PostgreSQL backup belongs to a different store.");
  }
  return envelope.manifest;
}

async function inspectHeldAnchor(handle: FileHandle, expectedDigest?: string) {
  const workspace = { rootDir: resolvePreferredOpenClawTmpDir(), prefix: "openclaw-anchor-" };
  return await withTempWorkspace(workspace, async ({ dir }) => {
    const file = path.join(dir, "anchor.sqlite");
    {
      await using output = await fs.open(file, "wx", 0o600);
      await copyFileHandle(handle, output);
    }
    if (
      expectedDigest !== undefined &&
      (await captureDatabaseArtifact(file)).sha256 !== expectedDigest
    ) {
      throw new Error("PostgreSQL clone receipt does not match its private anchor");
    }
    const anchor = readBackupEngineImage(file, file);
    if (anchor.engine !== "postgres") {
      throw new Error("Export artifact is not a PostgreSQL anchor.");
    }
    return anchor;
  });
}

export async function capturePostgresBackupInWorker(params: {
  sourcePath: string;
  directory: string;
  profile: PostgresExportEnvelope["profile"];
  config: OpenClawConfig;
  pluginOwners?: DatabasePortPluginOwners;
  assertCurrent: () => void;
  gitIdentity?: GitBackupIdentity;
  carrier?: "postgres-schema";
  prune?: { directoryPrefix: string; captureId: string };
}): Promise<PostgresExportEnvelope> {
  params.assertCurrent();
  await fs.mkdir(params.directory, { mode: 0o700 });
  await fs.writeFile(path.join(params.directory, ".pending"), "", { flag: "wx", mode: 0o600 });
  const anchorPath = path.join(params.directory, "anchor.sqlite");
  await createVerifiedSqliteSnapshot({
    sourcePath: params.sourcePath,
    targetPath: anchorPath,
    preserveRowIds: true,
  });
  const anchor = readBackupEngineImage(anchorPath, params.sourcePath);
  if (anchor.engine !== "postgres") {
    throw new Error("A PostgreSQL backup requires its original anchor.");
  }
  return await withDatabasePortPostgres(
    params.config,
    anchor,
    async (client, baseDescriptor) => {
      const descriptor = await admitDatabasePortDescriptor(
        { engine: "postgres", db: client, namespace: anchor.namespace },
        baseDescriptor,
      );
      params.assertCurrent();
      const manifest = params.carrier
        ? await capturePostgresSchema({ ...params, client, descriptor, anchor })
        : await exportPostgresBackup({ ...params, client, descriptor, anchor });
      try {
        await verifyPostgresExportEnvelope(
          params.directory,
          manifest,
          inspectHeldAnchor,
          params.profile,
        );
        await fs.unlink(path.join(params.directory, ".pending"));
      } catch (error) {
        if (manifest.schema) {
          await discardPostgresNamespace(client, manifest.schema);
        }
        throw error;
      }
      requireDirectorySync(await syncDirectory(params.directory), "PostgreSQL backup");
      requireDirectorySync(
        await syncDirectory(path.dirname(params.directory)),
        "PostgreSQL backup parent",
      );
      return manifest;
    },
    params.pluginOwners,
  );
}

async function hasPostgresHistoryTable(client: Client, namespace: string): Promise<boolean> {
  const { rows } = await client.query<{ kind: string | null }>(
    `SELECT h.relkind AS kind
       FROM pg_catalog.pg_namespace n
       JOIN pg_catalog.pg_class m ON m.relnamespace = n.oid
         AND m.relname = 'openclaw_schema_meta' AND m.relkind = 'r'
       LEFT JOIN pg_catalog.pg_class h ON h.relnamespace = n.oid AND h.relname = 'update_runs'
      WHERE n.nspname = $1
        AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')`,
    [namespace],
  );
  const row = rows[0];
  if (!row) {
    throw new Error(
      "PostgreSQL rollback cannot access the expected namespace in the configured database.",
    );
  }
  if (row.kind !== null && row.kind !== "r") {
    throw new Error("PostgreSQL rollback requires update_runs to be an ordinary table.");
  }
  return row.kind === "r";
}

function hasPortableHistoryTable(directory: string): boolean {
  using image = openNodeSqliteDatabase(path.join(directory, "database.sqlite"), { readOnly: true });
  const row = readSqliteSchemaObjects(image).find(
    ({ name }) => typeof name === "string" && name.toLowerCase() === "update_runs",
  );
  if (row && row.type !== "table") {
    throw new Error("PostgreSQL rollback requires captured update_runs to be an ordinary table.");
  }
  return row !== undefined;
}

async function inspectRollbackHistory(
  client: Client,
  descriptor: PortDescriptor,
  manifest: PostgresExportEnvelope,
  directory: string,
  expectedSource: { storeId: string; namespace: string } | undefined,
) {
  if (!expectedSource) {
    throw new Error("PostgreSQL update rollback requires its captured source identity.");
  }
  const source = expectedSource.namespace;
  await assertDatabasePortNamespaceOwner(client, source);
  const present = await hasPostgresHistoryTable(client, source);
  const live = await readPostgresStoreMetadata(client, expectedSource);
  if (live.store !== "state" || live.store !== manifest.source.owner) {
    throw new Error("PostgreSQL update rollback requires its original state store.");
  }

  const historySchema = [descriptor, ...(descriptor.fragments ?? [])].find((schema) =>
    schema.tables.some((entry) => entry.name === "update_runs"),
  );
  const table = historySchema?.tables.find((entry) => entry.name === "update_runs");
  if (!historySchema || !table) {
    throw new Error("PostgreSQL rollback cannot preserve the current update history contract.");
  }
  const captured = manifest.schema
    ? await hasPostgresHistoryTable(client, manifest.schema)
    : hasPortableHistoryTable(directory);
  if (captured !== Object.hasOwn(manifest.verification.tables, table.name)) {
    throw new Error("PostgreSQL captured update history differs from its manifest.");
  }
  if (present !== captured) {
    throw new Error("PostgreSQL update history is present on only one side of the rollback.");
  }
  const columns = table.columns.map(({ name }) => quote(name)).join(", ");
  const catalog = readPostgresCatalog(
    (await client.query(postgresCatalogQuery(source))).rows[0].catalog,
  );
  if (present) {
    assertPostgresCatalog(
      catalog.filter((fact) => fact.table === table.name),
      historySchema.expectedCatalog.filter((fact) => fact.table === table.name),
    );
    await client.query("SET row_security = off");
    await client.query(`SELECT ${columns} FROM ${quote(source)}.update_runs LIMIT 0`);
  }
  return { source, catalog, columns, present };
}

export async function preparePostgresRestoreInWorker(params: {
  directory: string;
  anchorPath: string;
  config: OpenClawConfig;
  profile: PostgresExportEnvelope["profile"];
  expectedSource?: { storeId: string; namespace: string };
  pluginOwners?: DatabasePortPluginOwners;
  preserveUpdateHistory?: boolean;
  pluginCohortRecovery?: PluginCohortRecoveryBinding;
  assertCurrent: () => void;
}) {
  const manifest = await verifyMatchedPostgresBackup(
    params.directory,
    params.profile,
    params.expectedSource,
  );
  return await withDatabasePortConnection(params.config, async (client) => {
    const { loadDatabasePortDescriptor } =
      await import("../infra/database-engine/port-provider-descriptor.js");
    const descriptor = await loadDatabasePortDescriptor(manifest.source.owner, params.config, {
      version: manifest.source.schemaVersion,
      pluginOwners: params.pluginOwners,
    });
    const history = params.preserveUpdateHistory
      ? await inspectRollbackHistory(
          client,
          descriptor,
          manifest,
          params.directory,
          params.expectedSource,
        )
      : undefined;
    const { namespace } = await restorePostgresBackup({ ...params, client, descriptor, manifest });
    try {
      const input = getScopedDatabaseEngineSelection()?.postgres;
      params.assertCurrent();
      await descriptor.admit?.(params.anchorPath, input);
      if (history) {
        const { source, catalog, columns, present: hasHistory } = history;
        if (params.pluginCohortRecovery) {
          const machineStateSchema = [descriptor, ...(descriptor.fragments ?? [])].find((schema) =>
            schema.tables.some((entry) => entry.name === "config_machine_state"),
          );
          if (!machineStateSchema) {
            throw new Error("PostgreSQL rollback cannot preserve plugin cohort recovery storage.");
          }
          assertPostgresCatalog(
            catalog.filter((fact) => fact.table === "config_machine_state"),
            machineStateSchema.expectedCatalog.filter(
              (fact) => fact.table === "config_machine_state",
            ),
          );
        }
        const binding = params.pluginCohortRecovery;
        const keys = binding
          ? [
              UPDATE_RECOVERY_KEY_PREFIX + binding.runId,
              PLUGIN_COHORT_RECOVERY_KEY_PREFIX + binding.runId,
            ]
          : [];
        params.assertCurrent();
        await client.query("BEGIN; SET LOCAL synchronous_commit = on");
        try {
          if (binding) {
            const sourceRows = await client.query<{ state_key: string; value_json: string }>(
              `SELECT state_key,value_json FROM ${quote(source)}.config_machine_state WHERE state_key = ANY($1::text[]) FOR SHARE`,
              [keys],
            );
            const pair = decodePluginCohortRecoveryPairRows(sourceRows.rows, binding);
            if (!pair) {
              throw new Error("PostgreSQL rollback lost its live plugin cohort recovery pair.");
            }
            const indexRows = await client.query<{
              baseline_value: string | null;
              current_value: string | null;
            }>(
              `SELECT (SELECT value_json FROM ${quote(namespace)}.config_machine_state WHERE state_key=$1) AS baseline_value,(SELECT value_json FROM ${quote(source)}.config_machine_state WHERE state_key=$1) AS current_value`,
              [INSTALLED_PLUGIN_INDEX_STATE_KEY],
            );
            const indexRow = indexRows.rows[0];
            if (!indexRow) {
              throw new Error("PostgreSQL rollback did not read its canonical plugin records.");
            }
            assertPluginCohortDatabaseRestoreRecords(
              pair.cohort.publications,
              indexRow.baseline_value ?? undefined,
              indexRow.current_value ?? undefined,
            );
            const migrationRows = async (name: string, present: boolean) =>
              present
                ? (
                    await client.query<PluginCohortDatabaseMigrationRow>(
                      `SELECT id,started_at::float8 AS started_at,finished_at::float8 AS finished_at,status,report_json FROM ${quote(name)}.migration_runs WHERE id LIKE $1`,
                      [DEFERRED_PLUGIN_MIGRATION_RUN_PREFIX + "%"],
                    )
                  ).rows
                : [];
            assertPluginCohortDatabaseRestoreMigrations(
              pair.cohort.publications,
              await migrationRows(
                namespace,
                Object.hasOwn(manifest.verification.tables, "migration_runs"),
              ),
              await migrationRows(
                source,
                catalog.some((fact) => fact.table === "migration_runs"),
              ),
            );
          }
          if (hasHistory) {
            params.assertCurrent();
            await client.query(`DELETE FROM ${quote(namespace)}.update_runs`);
            params.assertCurrent();
            await client.query(
              `INSERT INTO ${quote(namespace)}.update_runs (${columns}) SELECT ${columns} FROM ${quote(source)}.update_runs`,
            );
          }
          if (binding) {
            params.assertCurrent();
            await client.query(
              `DELETE FROM ${quote(namespace)}.config_machine_state WHERE state_key = ANY($1::text[])`,
              [keys],
            );
            params.assertCurrent();
            await client.query(
              `INSERT INTO ${quote(namespace)}.config_machine_state (state_key,value_json,updated_at_ms) SELECT state_key,value_json,updated_at_ms FROM ${quote(source)}.config_machine_state WHERE state_key = ANY($1::text[])`,
              [keys],
            );
            const restoredRows = await client.query<{ state_key: string; value_json: string }>(
              `SELECT state_key,value_json FROM ${quote(namespace)}.config_machine_state WHERE state_key = ANY($1::text[]) FOR SHARE`,
              [keys],
            );
            if (!decodePluginCohortRecoveryPairRows(restoredRows.rows, binding)) {
              throw new Error(
                "PostgreSQL rollback did not preserve its plugin cohort recovery pair.",
              );
            }
          }
          params.assertCurrent();
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
      }
      const { sha256, size: sizeBytes } = await captureDatabaseArtifact(params.anchorPath);
      return { namespace, sha256, sizeBytes };
    } catch (error) {
      await discardPostgresNamespace(client, namespace);
      throw error;
    }
  });
}

function requirePostgresUpgradeAnchor(sourcePath: string) {
  const anchor = readBackupEngine(sourcePath);
  if (anchor.engine !== "postgres") {
    throw new Error("A protected PostgreSQL upgrade requires its original anchor.");
  }
  return anchor;
}

export async function inspectPostgresUpgrade(
  anchor: Extract<BackupEngine, { engine: "postgres" }>,
  config: OpenClawConfig,
) {
  return withDatabasePortConnection(config, async (client) => {
    const { store: family, version, minReader } = await readPostgresStoreMetadata(client, anchor);
    const retainedAgentIds: string[] = [];
    const registeredAgentDatabases: { agentId: string; path: string }[] = [];
    let appVersion: string | undefined;
    if (family === "state") {
      const present = await client.query<{
        present: boolean;
        registered: boolean;
        app_version: string | null;
      }>(
        `SELECT to_regclass($1) IS NOT NULL AS present, to_regclass($2) IS NOT NULL AS registered, (SELECT app_version FROM ${quote(anchor.namespace)}.schema_meta WHERE meta_key = 'primary') AS app_version`,
        [
          `${quote(anchor.namespace)}.agent_deletion_journal`,
          `${quote(anchor.namespace)}.agent_databases`,
        ],
      );
      appVersion = present.rows[0]?.app_version ?? undefined;
      if (present.rows[0]?.present) {
        const retained = await client.query<{ agent_id: string }>(
          `SELECT agent_id FROM ${quote(anchor.namespace)}.agent_deletion_journal WHERE cleanup_completed = 1 AND delete_files = 0`,
        );
        retainedAgentIds.push(...retained.rows.map((row) => row.agent_id));
      }
      if (present.rows[0]?.registered) {
        const registered = await client.query<{ agent_id: string; path: string }>(
          `SELECT agent_id, path FROM ${quote(anchor.namespace)}.agent_databases`,
        );
        registeredAgentDatabases.push(
          ...registered.rows.map((row) => ({ agentId: row.agent_id, path: row.path })),
        );
      }
    }
    return { version, minReader, appVersion, retainedAgentIds, registeredAgentDatabases };
  });
}

export async function preflightPostgresUpgradeInWorker(params: {
  sourcePaths: string[];
  config: OpenClawConfig;
}) {
  for (const sourcePath of params.sourcePaths) {
    const anchor = requirePostgresUpgradeAnchor(sourcePath);
    await withDatabasePortPostgres(params.config, anchor, async (client, baseDescriptor) => {
      const permission = await client.query<{
        allowed: boolean;
        database: string;
        role: string;
      }>(
        "SELECT has_database_privilege(current_database(), 'CREATE') AS allowed, current_database() AS database, current_user AS role",
      );
      const access = permission.rows[0];
      if (!access?.allowed) {
        throw new Error(
          access
            ? `Protected PostgreSQL upgrade requires CREATE on the configured database. Run GRANT CREATE ON DATABASE ${quote(access.database)} TO ${quote(access.role)}; then retry the update.`
            : "Protected PostgreSQL upgrade could not inspect database CREATE permission.",
        );
      }
      await assertDatabasePortNamespaceOwner(client, anchor.namespace);
      await preflightPostgresCopyAcl(client, anchor.namespace);
      const descriptor = await admitDatabasePortDescriptor(
        { engine: "postgres", db: client, namespace: anchor.namespace },
        baseDescriptor,
      );
      await readPostgresPortCapabilities(client, descriptor);
    });
  }
}

async function lockCloneWriter(client: Client, namespace: string) {
  const lock = await client.query<{ acquired: boolean }>(
    "SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended($1, 0)) AS acquired",
    [`openclaw:update-clone:${namespace}`],
  );
  if (!lock.rows[0]?.acquired) {
    throw new Error("PostgreSQL clone writer has not settled; preserve its recovery receipt");
  }
}

export async function clonePostgresUpgradeInWorker(params: {
  sourcePath: string;
  anchorPath: string;
  config: OpenClawConfig;
  databaseIdentity?: string;
  recoveryReceipt?: RecoveryReceipt;
  assertCurrent: () => void;
}) {
  params.assertCurrent();
  if (path.resolve(params.sourcePath) === path.resolve(params.anchorPath)) {
    throw new Error("A protected PostgreSQL copy requires a private anchor path.");
  }
  const anchor = requirePostgresUpgradeAnchor(params.sourcePath);
  const namespace = `restore_${randomUUID().replaceAll("-", "")}`;
  const receipt = params.recoveryReceipt;
  return withDatabasePortPostgres(params.config, anchor, async (client, baseDescriptor) => {
    const databaseIdentity = await readPostgresConnectionIdentity(client);
    if (params.databaseIdentity !== undefined && databaseIdentity !== params.databaseIdentity) {
      throw new Error("Prepared PostgreSQL recovery belongs to a different database connection");
    }
    const source = { engine: "postgres" as const, db: client, namespace: anchor.namespace };
    if (receipt) {
      if (await fs.lstat(params.anchorPath).catch(ignoreMissingPath)) {
        throw new Error("PostgreSQL clone anchor already exists; refusing to overwrite it");
      }
    } else {
      await fs.unlink(params.anchorPath).catch(ignoreMissingPath);
    }
    const descriptor = await admitDatabasePortDescriptor(source, baseDescriptor);
    const rebuildable = await descriptor.postgresRebuildableRelations?.(source);
    const marker =
      receipt && cloneNamespaceComment(receipt.runId, anchor.storeId, namespace, databaseIdentity);
    const snapshot = (targetPath: string) =>
      createVerifiedSqliteSnapshot({
        sourcePath: params.sourcePath,
        targetPath,
        preserveRowIds: true,
        beforePublish: params.assertCurrent,
        transform(db) {
          const original = readEngineAnchorIdentity(db, params.sourcePath);
          if (
            original.engine !== "postgres" ||
            original.storeId !== anchor.storeId ||
            original.namespace !== anchor.namespace
          ) {
            throw new Error("PostgreSQL source anchor changed before clone creation");
          }
          db.prepare("UPDATE openclaw_engine_anchor SET schema = ?").run(namespace);
          const bound = readEngineAnchorIdentity(db, targetPath);
          if (
            bound.engine !== "postgres" ||
            bound.storeId !== anchor.storeId ||
            bound.namespace !== namespace
          ) {
            throw new Error("PostgreSQL clone anchor does not match its destination");
          }
        },
      });
    let privateAnchor = params.anchorPath;
    let privateDigest: string | undefined;
    if (receipt) {
      await lockCloneWriter(client, namespace);
      using db = await openCloneReceipt(receipt);
      const root = recoveryDirectory(receipt.releaseRoot);
      const publishIntent = async (stagedPath: string) => {
        const image = await snapshot(stagedPath);
        privateDigest = image.sha256;
        const name = creatingAnchorName(receipt.kind, params.sourcePath, privateDigest);
        privateAnchor = path.join(root, name);
        if (receipt.kind === "startup") {
          await publishFileNoClobber(stagedPath, privateAnchor, {
            strategy: "link-or-copy",
            durability: "fail-closed",
          });
        }
        try {
          params.assertCurrent();
          recordCreatingClone(db, receipt.runId, {
            kind: receipt.kind,
            run_id: receipt.runId,
            source_path: params.sourcePath,
            store_id: anchor.storeId,
            namespace,
            database_identity: databaseIdentity,
            anchor_name: name,
            anchor_sha256: image.sha256,
            stage: "creating",
            retired: 0,
          });
        } catch (error) {
          if (
            !db.prepare("SELECT 1 FROM creating_postgres_recovery WHERE anchor_name = ?").get(name)
          ) {
            await fs.unlink(privateAnchor);
            requireDirectorySync(await syncDirectory(root), "PostgreSQL recovery directory");
          }
          throw error;
        }
      };
      if (receipt.kind === "startup") {
        await withTempWorkspace(
          { rootDir: resolvePreferredOpenClawTmpDir(), prefix: "openclaw-clone-" },
          ({ dir }) => publishIntent(path.join(dir, "anchor.sqlite")),
        );
      } else {
        if (params.anchorPath !== path.join(root, anchorName(params.sourcePath))) {
          throw new Error("Prepared PostgreSQL recovery requires its private anchor path");
        }
        await publishIntent(params.anchorPath);
      }
    } else {
      await snapshot(params.anchorPath);
    }
    try {
      params.assertCurrent();
      await clonePostgresSchema({
        assertCurrent: params.assertCurrent,
        client,
        anchor,
        namespace,
        deferFailureCleanup: Boolean(receipt),
        descriptor: {
          ...descriptor,
          postgresPostData: (destination) =>
            `${descriptor.postgresPostData?.(destination) ?? ""}\n;\n` +
            postgresCopyAclSql(client, anchor.namespace, destination, rebuildable) +
            (marker && destination === namespace
              ? `\n; COMMENT ON SCHEMA ${quote(destination)} IS ${client.escapeLiteral(marker)}`
              : ""),
        },
      });
    } catch (error) {
      if (!receipt) {
        await fs.unlink(params.anchorPath);
      }
      throw error;
    }
    if (receipt?.kind === "startup") {
      if (
        !privateDigest ||
        (await captureDatabaseArtifact(privateAnchor)).sha256 !== privateDigest
      ) {
        throw new Error("Startup PostgreSQL clone anchor changed before publication");
      }
      await fs.copyFile(privateAnchor, params.anchorPath, fs.constants.COPYFILE_EXCL);
      if ((await captureDatabaseArtifact(params.anchorPath)).sha256 !== privateDigest) {
        throw new Error("Startup PostgreSQL clone anchor changed during publication");
      }
    }
    return { namespace, databaseIdentity };
  }).catch((error: unknown) => {
    if (isRecord(error) && error.code === "53100") {
      throw new Error(
        "The PostgreSQL server has insufficient disk space for the protected database copy. The original PostgreSQL data was not migrated. Free space on the PostgreSQL server, then run openclaw update.",
        { cause: error },
      );
    }
    throw error;
  });
}

export type PostgresCloneRetirement =
  | Pick<CreatingClone, "run_id" | "anchor_sha256">
  | CreatingClone;

async function readRetiringCloneAnchor(file: string, digest: string) {
  await using handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const entry = await handle.stat();
  if (!entry.isFile() || entry.nlink !== 1) {
    throw new Error("PostgreSQL clone retirement requires an unaliased regular file");
  }
  return await inspectHeldAnchor(handle, digest);
}

export async function retirePostgresUpgradeInWorker(params: {
  anchorPath: string;
  config: OpenClawConfig;
  activeAnchors: string[];
  databaseIdentity?: string;
  creating?: PostgresCloneRetirement;
  assertCurrent: () => void;
}) {
  params.assertCurrent();
  const clone = params.creating;
  const anchor = clone
    ? await readRetiringCloneAnchor(params.anchorPath, clone.anchor_sha256)
    : requirePostgresUpgradeAnchor(params.anchorPath);
  for (const activePath of params.activeAnchors) {
    const active = readBackupEngine(activePath);
    if (active.engine === "postgres" && active.namespace === anchor.namespace) {
      throw new Error("Refusing to retire an active PostgreSQL namespace.");
    }
  }
  await withDatabasePortConnection(params.config, async (client) => {
    if (
      params.databaseIdentity &&
      (await readPostgresConnectionIdentity(client)) !== params.databaseIdentity
    ) {
      throw new PostgresRecoveryDatabaseMismatchError();
    }
    let expectedMarker: string | undefined;
    if (clone) {
      if (
        !params.databaseIdentity ||
        ("namespace" in clone &&
          (clone.database_identity !== params.databaseIdentity ||
            clone.store_id !== anchor.storeId ||
            clone.namespace !== anchor.namespace)) ||
        !/^restore_[a-f0-9]{32}$/u.test(anchor.namespace)
      ) {
        throw new Error("PostgreSQL clone receipt does not match its private anchor");
      }
      expectedMarker = cloneNamespaceComment(
        clone.run_id,
        anchor.storeId,
        anchor.namespace,
        params.databaseIdentity,
      );
      await lockCloneWriter(client, anchor.namespace);
    }
    const readMarker = async () =>
      (
        await client.query<{ marker: string | null }>(
          "SELECT pg_catalog.obj_description(oid, 'pg_namespace') AS marker FROM pg_catalog.pg_namespace WHERE nspname = $1",
          [anchor.namespace],
        )
      ).rows[0];
    const assertMarker = (observed: { marker: string | null } | undefined) => {
      if (expectedMarker !== undefined && observed?.marker !== expectedMarker) {
        throw new Error(
          "PostgreSQL namespace does not belong to this clone intent; preserve it for inspection",
        );
      }
    };
    const present = await readMarker();
    if (!present) {
      if (params.databaseIdentity) {
        throw new Error("Prepared PostgreSQL namespace is absent without confirmed retirement");
      }
      params.assertCurrent();
      return;
    }
    assertMarker(present);
    params.assertCurrent();
    await client.query("BEGIN");
    try {
      await client.query("SET LOCAL synchronous_commit = on");
      await assertDatabasePortNamespaceOwner(client, anchor.namespace);
      await readPostgresStoreMetadata(client, anchor);
      if (expectedMarker !== undefined) {
        assertMarker(await readMarker());
      }
      params.assertCurrent();
      await client.query(`DROP SCHEMA ${quote(anchor.namespace)} CASCADE`);
      params.assertCurrent();
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
}

export async function refreshPostgresUpdateRecoveryInWorker(params: {
  sourcePath: string;
  anchorPath: string;
  config: OpenClawConfig;
  databaseIdentity: string;
  imageGeneration: string;
  reconcile?: PostgresRecoveryReconciliation;
  assertCurrent: () => void;
}): Promise<string | false> {
  params.assertCurrent();
  const source = requirePostgresUpgradeAnchor(params.sourcePath);
  const destination = requirePostgresUpgradeAnchor(params.anchorPath);
  if (source.storeId !== destination.storeId || source.namespace === destination.namespace) {
    throw new Error("Prepared recovery metadata requires an independent matching store");
  }
  return withDatabasePortConnection(params.config, async (client) => {
    if (
      params.databaseIdentity &&
      (await readPostgresConnectionIdentity(client)) !== params.databaseIdentity
    ) {
      throw new Error("Prepared PostgreSQL recovery belongs to a different database connection");
    }
    await assertDatabasePortNamespaceOwner(client, source.namespace);
    await assertDatabasePortNamespaceOwner(client, destination.namespace);
    const sourceMetadata = await readPostgresStoreMetadata(client, source);
    const destinationMetadata = await readPostgresStoreMetadata(client, destination);
    if (
      sourceMetadata.store !== "state" ||
      destinationMetadata.store !== "state" ||
      sourceMetadata.version !== destinationMetadata.version
    ) {
      throw new Error("Prepared recovery metadata does not match the shared-state source");
    }
    const reconcile = params.reconcile;
    const renewal = reconcile?.onlineRenewal;
    const boundOnlineImage = async () => {
      if (
        !renewal ||
        !params.databaseIdentity ||
        destination.namespace !== renewal.namespace ||
        !/^restore_[a-f0-9]{32}$/u.test(destination.namespace) ||
        params.anchorPath !==
          path.join(recoveryDirectory(renewal.releaseRoot), anchorName(params.sourcePath)) ||
        params.sourcePath !==
          path.join(reconcile.release.owner.stateDir, "state", "openclaw.sqlite") ||
        !isDeepStrictEqual(requirePostgresUpgradeAnchor(params.sourcePath), source) ||
        !isDeepStrictEqual(requirePostgresUpgradeAnchor(params.anchorPath), destination) ||
        (await captureDatabaseArtifact(params.anchorPath)).sha256 !== renewal.anchorSha256 ||
        (await readPostgresConnectionIdentity(client)) !== params.databaseIdentity
      ) {
        return false;
      }
      await assertDatabasePortNamespaceOwner(client, source.namespace);
      await assertDatabasePortNamespaceOwner(client, destination.namespace);
      const ns = await client.query<{ marker: string }>(
        `SELECT pg_catalog.obj_description(oid,'pg_namespace') AS marker FROM pg_catalog.pg_namespace WHERE nspname=$1`,
        [destination.namespace],
      );
      if (
        ns.rows[0]?.marker !==
        cloneNamespaceComment(
          renewal.runId,
          source.storeId,
          destination.namespace,
          params.databaseIdentity,
        )
      ) {
        return false;
      }
      using receipt = openExistingCloneReceipt(renewal);
      return Boolean(
        receipt
          .prepare(
            `SELECT 1 FROM prepared_postgres_recovery WHERE run_id=? AND source_path=? AND anchor_name=? AND database_identity=? AND anchor_sha256=? AND source_generation IS NULL AND image_generation IS NULL AND retired=0`,
          )
          .get(
            renewal.runId,
            params.sourcePath,
            anchorName(params.sourcePath),
            params.databaseIdentity,
            renewal.anchorSha256,
          ),
      );
    };
    let originalAgentLeases: { rows: number; sha256: string } | undefined;
    return refreshPostgresUpdateRecoveryMetadata({
      client,
      sourceNamespace: source.namespace,
      destinationNamespace: destination.namespace,
      assertCurrent: params.assertCurrent,
      expectedImage: params.imageGeneration,
      ...(params.reconcile
        ? {
            reconcile: {
              ...params.reconcile,
              readSourceGeneration: async () => {
                if (renewal) {
                  const actual = await inspectPostgresUpdateSnapshot({
                    client,
                    anchor: source,
                    captureOwner: reconcile.release.owner,
                  });
                  if (
                    actual.databaseIdentity !== params.databaseIdentity ||
                    actual.contents !== renewal.afterContents ||
                    !isDeepStrictEqual(actual.renewal, renewal.after) ||
                    !isDeepStrictEqual(actual.ownerRelease, reconcile.release)
                  ) {
                    throw new Error("Online PostgreSQL renewal lost its source witness");
                  }
                  return actual.generation;
                }
                const live = await inspectPostgresGeneration(client, source, undefined, true);
                const actual = fingerprintPostgresGeneration(source, live);
                const release = params.reconcile?.release;
                if (
                  release?.agentRelease?.generation === actual &&
                  actual !== release.afterReleaseGeneration &&
                  (!originalAgentLeases ||
                    fingerprintPostgresGeneration(source, {
                      ...live,
                      tables: { ...live.tables, agent_database_leases: originalAgentLeases },
                    }) !== release.afterReleaseGeneration)
                ) {
                  throw new Error(
                    "Prepared agent claim release does not match the original source generation",
                  );
                }
                return actual;
              },
            },
          }
        : {}),
      verifyImage: async (phase) => {
        if (renewal) {
          if (!(await boundOnlineImage())) {
            throw new Error("Online PostgreSQL renewal lost its private clone binding");
          }
          const actual = await inspectPostgresUpdateSnapshot({
            client,
            anchor: destination,
            includeImage: true,
          });
          if (
            !actual.imageGeneration ||
            actual.databaseIdentity !== params.databaseIdentity ||
            actual.contents !== (phase === "after" ? renewal.afterContents : renewal.beforeContents)
          ) {
            throw new Error("Online PostgreSQL renewal did not verify the exact private image");
          }
          return actual.imageGeneration;
        }
        const image = await inspectPostgresGeneration(client, destination);
        originalAgentLeases = image.tables.agent_database_leases;
        return fingerprintPostgresGeneration(destination, image);
      },
    });
  });
}

type PostgresUpgradeClone = Parameters<typeof clonePostgresUpgradeInWorker>[0];
type PostgresUpgradeRetirement = Parameters<typeof retirePostgresUpgradeInWorker>[0];

export type Capture = Parameters<typeof capturePostgresBackupInWorker>[0];
export type Restore = Parameters<typeof preparePostgresRestoreInWorker>[0];
export type BackupTask =
  | { operation: "preflight-upgrade"; params: { sourcePaths: string[]; config: OpenClawConfig } }
  | { operation: "clone-upgrade"; params: Omit<PostgresUpgradeClone, "assertCurrent"> }
  | {
      operation: "refresh-update";
      params: Omit<Parameters<typeof refreshPostgresUpdateRecoveryInWorker>[0], "assertCurrent">;
    }
  | {
      operation: "fingerprint-update";
      params: {
        sourcePath: string;
        config: OpenClawConfig;
        includeImage?: boolean;
        captureOwner?: CaptureGatewayOwner;
      };
    }
  | { operation: "retire-upgrade"; params: Omit<PostgresUpgradeRetirement, "assertCurrent"> }
  | { operation: "discard"; params: { config: OpenClawConfig; namespaces: string[] } }
  | { operation: "capture"; params: Omit<Capture, "assertCurrent"> }
  | { operation: "restore"; params: Omit<Restore, "assertCurrent"> }
  | {
      operation: "family";
      params: {
        sourcePath: string;
        config: OpenClawConfig;
        databaseIdentity?: string;
        pluginOwners?: DatabasePortPluginOwners;
      };
    }
  | {
      operation: "prune";
      params: { sourcePath: string; config: OpenClawConfig; directoryPrefix: string };
    }
  | {
      operation: "fingerprint";
      params: {
        sourcePath: string;
        config: OpenClawConfig;
        pluginOwners?: DatabasePortPluginOwners;
        databaseIdentity?: string;
      };
    };
export type BackupReply =
  | PostgresFamilyReply
  | PostgresRetirementReply
  | boolean
  | {
      generation: string;
      contents: string;
      refreshMetadata: boolean;
      databaseIdentity: string;
      imageGeneration?: string;
    }
  | { namespace: string }
  | PostgresExportEnvelope
  | string[]
  | Awaited<ReturnType<typeof preparePostgresRestoreInWorker>>;
