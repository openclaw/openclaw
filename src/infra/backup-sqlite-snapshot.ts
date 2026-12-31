import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isMainThread } from "node:worker_threads";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import {
  sealBackupResourceInventory,
  createBackupResourcePlan,
  type BackupCoreDatabase,
  type BackupResourceInventory,
  type BackupResourcePlan,
} from "../commands/backup-resource-inventory.js";
import type { BackupManifestPostgresAnchor } from "../commands/backup-verify-manifest.js";
import { prepareSessionArchiveSnapshot } from "../config/sessions/session-cold-storage-backup.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveDaemonRuntimePinStorePath } from "../daemon/runtime-pin-paths.js";
import { resolvePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { capturePostgresBackup, readBackupEngineImage } from "../snapshot/database-backup.js";
import {
  createAgentDatabaseOwnerLookup,
  listDefaultAgentDatabasePaths,
} from "../state/agent-database-path-discovery.js";
import type { OpenClawRegisteredAgentDatabase } from "../state/openclaw-agent-db-contract.js";
import { assertOpenClawAgentDatabaseOwner } from "../state/openclaw-agent-db-maintenance.js";
import { inspectOpenClawRegisteredAgentDatabases } from "../state/openclaw-agent-db-registry-listing.js";
import { readOpenClawAgentDatabaseRegistryRows } from "../state/openclaw-agent-db-registry.read.js";
import { assertOpenClawStateDatabaseOwner } from "../state/openclaw-state-db-maintenance.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB } from "../state/openclaw-state-db.generated.js";
import {
  resolveOpenClawRegisteredAgentDatabasePath,
  resolveOpenClawStateSqlitePath,
  resolveQuarantineStorePath,
} from "../state/openclaw-state-db.paths.js";
import {
  sanitizeOpenClawGlobalStateSnapshot,
  sanitizeOpenClawStateLeaseRows,
} from "../state/openclaw-state-snapshot-sanitizer.js";
import { isReservedSystemAgentId } from "../system-agent/agent-id.js";
import type { ReportBackupProgress, BackupProgressStage } from "./backup-progress.js";
import { createBackupSqliteDiscovery } from "./backup-sqlite-discovery.js";
import {
  assertBackupSqliteSourceGroup,
  captureBackupSqliteSourceGroup,
  planBackupSqliteSources,
  type BackupSqliteSourceGroup,
  type CanonicalSqliteSource,
} from "./backup-sqlite-source-groups.js";
import { resolveClientCredentialStorePath } from "./client-credential-paths.js";
import type { ClientCredentialDatabase } from "./client-credential-schema.js";
import { resolveAgentPortRoots } from "./database-engine/agent-port.js";
import { readEngineAnchor } from "./database-engine/open.js";
import { listDatabaseEngineStores, selectDatabaseEngine } from "./database-engine/registry.js";
import { sha256File } from "./directory-durability.js";
import { ignoreMissingPath as ignoreMissingSource } from "./errno.js";
import { collectErrorGraphCandidates, formatErrorMessage } from "./errors.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "./kysely-sync.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import { resolveSqliteDatabaseFilePaths } from "./sqlite-files.js";
import {
  assertDeferredSqliteContent,
  type DeferredSqliteContentCheck,
} from "./sqlite-snapshot-file.js";
import { createVerifiedSqliteSnapshot } from "./sqlite-snapshot.js";
import {
  createLegacyAuditDatabaseWitness,
  LegacyAuditBackupStateChangedError,
  rewriteLegacyAuditBackupCheckpoints,
  type LegacyAuditBackupSnapshot,
} from "./state-migrations.audit-backup.js";
import { collectStateDatabasePaths } from "./update-candidate-state.js";
import { assertNotUpdateCapturePath } from "./update-capture-paths.js";

type SqliteBackupAsset = {
  sourcePath: string;
  archiveSourcePath: string;
  skippedSourcePaths: Set<string>;
};

function findLegacyAuditBackupStateChange(
  error: unknown,
): LegacyAuditBackupStateChangedError | undefined {
  return collectErrorGraphCandidates(error, (candidate) =>
    candidate instanceof Error ? [candidate.cause] : [],
  ).find(
    (candidate): candidate is LegacyAuditBackupStateChangedError =>
      candidate instanceof LegacyAuditBackupStateChangedError,
  );
}

export async function discoverBackupDatabasePaths(params: {
  stateDir: string;
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  agentRegistry?: readonly OpenClawRegisteredAgentDatabase[];
}): Promise<string[]> {
  if (
    isMainThread &&
    selectDatabaseEngine({ id: "state", postgres: true }, params.config) === "postgres"
  ) {
    const { preparePostgresBackupDiscovery } = await import("./backup-database-discovery.js");
    return (await preparePostgresBackupDiscovery(params)).paths;
  }
  const discovered = await collectStateDatabasePaths(params);
  const paths = [...discovered.values()].flatMap((database) => database.spellings);
  paths.push(
    ...(await resolveAgentPortRoots(
      { ...params, env: params.env ?? process.env },
      params.agentRegistry,
    )),
  );
  const plugins = resolvePluginMetadataSnapshot(params);
  const capable = new Set<string>(
    listDatabaseEngineStores()
      .filter((store) => store.postgres)
      .map((store) => store.id),
  );
  const retained = plugins.plugins.flatMap((plugin) =>
    (plugin.backupResources ?? [])
      .filter((resource) => capable.has(resource.databaseFamily ?? plugin.id))
      .map((resource) => Object.assign({}, resource, { pluginId: plugin.id })),
  );
  const resources = await createBackupResourcePlan({
    stateDir: params.stateDir,
    configPaths: [],
    oauthDirs: [],
    workspaceDirs: [],
    excludedWorkspaceDirs: [],
    agentRoots: [],
    pluginResources: retained,
    pluginRoots: plugins.plugins.map((plugin) => plugin.rootDir),
  });
  const inventory = sealBackupResourceInventory(resources, []);
  paths.push(
    ...(
      await createBackupSqliteDiscovery({
        resourceRoots: resources.pluginResourceRoots,
      }).scan(inventory)
    ).snapshotPaths,
  );
  const existing: string[] = [];
  for (const file of new Set(paths)) {
    const info = await fs.stat(file).catch(ignoreMissingSource);
    if (info?.isFile()) {
      existing.push(await fs.realpath(file));
    }
  }
  return [...new Set(existing)].toSorted();
}

export async function createBackupSqliteSnapshotPlan(params: {
  resources: BackupResourcePlan;
  tempDir: string;
  legacyAuditSnapshots: readonly LegacyAuditBackupSnapshot[];
  legacyAuditDatabaseWitness?: string;
  preserveSourceArtifacts?: boolean;
  localCompanion?: boolean;
  onProgress?: ReportBackupProgress;
}): Promise<{
  inventory: BackupResourceInventory;
  snapshots: SqliteBackupAsset[];
  postgresSnapshots: Array<{ sourcePath: string; manifestSha256: string }>;
  postgresAnchors: BackupManifestPostgresAnchor[];
  discoveredSourcePaths: Set<string>;
  headerIndexPath?: string;
  sharedDatabaseSourcePath?: string;
  deferredContentChecks: Map<string, DeferredSqliteContentCheck>;
  verifiedContents: Map<string, DeferredSqliteContentCheck["content"]>;
}> {
  const capturedSnapshots = new Map<BackupSqliteSourceGroup, string>();
  const deferredContentChecks = new Map<string, DeferredSqliteContentCheck>();
  const verifiedContents = new Map<string, DeferredSqliteContentCheck["content"]>();
  const snapshots: SqliteBackupAsset[] = [];
  const postgresSnapshots: Array<{ sourcePath: string; manifestSha256: string }> = [];
  const postgresAnchors: BackupManifestPostgresAnchor[] = [];
  let sharedDatabaseSourcePath: string | undefined;
  let capturedAgents: Array<{ role: "agent"; agentId: string; sourcePath: string }> = [];
  const projectionCandidates = params.resources.projectionCandidates ?? [];
  let excludedProjections: string[] = [];
  function captureGlobalRegistry(database: DatabaseSync, archiveSourcePath: string) {
    // Only the archived image can tell us which checkouts restore will need.
    if (projectionCandidates.length) {
      const rows = tableExists(database, "local_workspace_projections")
        ? executeSqliteQuerySync(
            database,
            getNodeSqliteKysely<DB>(database)
              .selectFrom("local_workspace_projections")
              .select("worktree_id"),
          ).rows
        : [];
      const recorded = new Set(rows.map((row) => row.worktree_id));
      excludedProjections = projectionCandidates
        .filter(({ id }) => !recorded.has(id))
        .map(({ workspace }) => workspace);
    }
    capturedAgents = readOpenClawAgentDatabaseRegistryRows(database, archiveSourcePath).map(
      (row) => ({
        role: "agent" as const,
        agentId: normalizeAgentId(row.agent_id),
        sourcePath: resolveOpenClawRegisteredAgentDatabasePath(archiveSourcePath, row.path),
      }),
    );
  }
  async function captureSource(
    archiveSourcePath: string,
    sourceGroup: BackupSqliteSourceGroup | undefined,
    canonicalSource?: CanonicalSqliteSource,
  ): Promise<void> {
    if (!sourceGroup) {
      throw new Error(`SQLite ownership changed after discovery: ${archiveSourcePath}`);
    }
    if (
      canonicalSource &&
      !sameFileIdentity(
        canonicalSource.identity,
        await fs.stat(archiveSourcePath, { bigint: true }),
      )
    ) {
      throw new Error(`Canonical SQLite path changed after discovery: ${archiveSourcePath}`);
    }
    const sourceDatabasePath = sourceGroup.sourcePath;
    assertNotUpdateCapturePath(archiveSourcePath, params.resources.stateDir);
    assertNotUpdateCapturePath(sourceDatabasePath, params.resources.stateDir);
    const sourcePath = path.join(params.tempDir, `openclaw-state-db-${snapshots.length}.sqlite`);
    const stages = {
      "source-acquisition": "sqlite-source-acquisition",
      "source-integrity": "sqlite-source-integrity",
      "online-copy": "sqlite-online-copy",
      vacuum: "sqlite-vacuum",
      hash: "sqlite-hash",
      "published-integrity": "sqlite-published-integrity",
    } as const satisfies Record<string, BackupProgressStage>;
    let currentStage: keyof typeof stages = "online-copy";
    let hasPostgresAnchor: boolean | undefined;
    try {
      const capture = async () => {
        await using embed = await prepareSessionArchiveSnapshot(
          canonicalSource?.archiveSourcePath ?? sourceDatabasePath,
          params.tempDir,
        );
        const snapshot = await createVerifiedSqliteSnapshot({
          sourcePath: sourceDatabasePath,
          targetPath: sourcePath,
          deferPublishedContentCheck: true,
          sourceIndex:
            canonicalSource?.role === "agent"
              ? {
                  table: "transcript_event_identities",
                  name: "idx_agent_transcript_event_identity_sequence",
                  columns: ["session_id", "seq"],
                }
              : undefined,
          ...(params.onProgress
            ? {
                onStage: (stage: keyof typeof stages, phase: "start" | "done", bytes: number) => {
                  if (phase === "start") {
                    currentStage = stage;
                  }
                  params.onProgress?.({
                    stage: stages[stage],
                    phase,
                    ...(phase === "start" ? { sourceBytes: bytes } : { bytes }),
                  });
                },
                onProgress: ({
                  totalPages,
                  remainingPages,
                }: import("node:sqlite").BackupProgressInfo) => {
                  if (totalPages > 0) {
                    params.onProgress?.({
                      stage: stages[currentStage],
                      phase: "progress",
                      pages: totalPages - remainingPages,
                      totalPages,
                    });
                  }
                },
              }
            : {}),
          ...(params.preserveSourceArtifacts
            ? {
                sourceAcquisition: {
                  mode: "isolated-process" as const,
                  stagingRoot: params.tempDir,
                  preserveSourceArtifacts: true,
                },
                preserveRowIds: true,
              }
            : {}),
          requireNonEmptySource: Boolean(canonicalSource),
          captureSource: embed,
          validate: canonicalSource
            ? (database, pathname) => {
                hasPostgresAnchor ??= readEngineAnchor(database) !== undefined;
                if (hasPostgresAnchor) {
                  return;
                }
                if (canonicalSource.role === "global") {
                  assertOpenClawStateDatabaseOwner(database, { pathname });
                } else if (canonicalSource.role === "agent") {
                  assertOpenClawAgentDatabaseOwner(database, {
                    agentId: canonicalSource.agentId,
                    pathname,
                  });
                }
              }
            : undefined,
          transform: async (database) => {
            hasPostgresAnchor ??= readEngineAnchor(database) !== undefined;
            if (hasPostgresAnchor) {
              return;
            }
            if (params.localCompanion && canonicalSource?.role === "client") {
              return;
            }
            if (canonicalSource?.role === "global") {
              captureGlobalRegistry(database, canonicalSource.archiveSourcePath);
              if (
                params.legacyAuditDatabaseWitness !== undefined &&
                createLegacyAuditDatabaseWitness(database) !== params.legacyAuditDatabaseWitness
              ) {
                throw new LegacyAuditBackupStateChangedError(
                  "Legacy audit database rows changed during SQLite backup",
                );
              }
              sanitizeOpenClawGlobalStateSnapshot(database);
              rewriteLegacyAuditBackupCheckpoints(database, params.legacyAuditSnapshots);
            } else if (canonicalSource?.role === "agent") {
              sanitizeOpenClawStateLeaseRows(database);
            } else if (
              canonicalSource?.role === "client" &&
              tableExists(database, "native_exec_socket_credentials")
            ) {
              executeSqliteQuerySync(
                database,
                getNodeSqliteKysely<ClientCredentialDatabase>(database)
                  .updateTable("native_exec_socket_credentials")
                  .set({ socket_token: null }),
              );
            }
            await embed.embed(database);
          },
        });
        verifiedContents.set(sourcePath, {
          sha256: snapshot.sha256,
          sizeBytes: snapshot.sizeBytes,
        });
        if (snapshot.deferredContentCheck) {
          deferredContentChecks.set(path.resolve(sourcePath), {
            identity: snapshot.deferredContentCheck.identity,
            content: { sha256: snapshot.sha256, sizeBytes: snapshot.sizeBytes },
          });
        }
      };
      const capturedPath = capturedSnapshots.get(sourceGroup);
      await captureBackupSqliteSourceGroup(sourceGroup, async () => {
        if (capturedPath) {
          const content = verifiedContents.get(capturedPath);
          if (!content) {
            throw new Error(`Captured SQLite content is missing: ${capturedPath}`);
          }
          const check = deferredContentChecks.get(path.resolve(capturedPath));
          if (check) {
            await assertDeferredSqliteContent(capturedPath, check);
          }
          await fs.copyFile(capturedPath, sourcePath, fs.constants.COPYFILE_EXCL);
          verifiedContents.set(sourcePath, content);
          if (check) {
            deferredContentChecks.set(path.resolve(sourcePath), {
              identity: await fs.lstat(sourcePath, { bigint: true }),
              content: check.content,
            });
          }
        } else {
          await capture();
        }
      });
      capturedSnapshots.set(sourceGroup, sourcePath);
    } catch (error) {
      const stateChange = findLegacyAuditBackupStateChange(error);
      if (stateChange) {
        throw stateChange;
      }
      throw new Error(
        `SQLite database cannot be compacted safely for backup: ${archiveSourcePath}. ${formatErrorMessage(error)}. The source must pass full integrity checks, online SQLite backup, and offline compaction with its required SQLite capabilities; a direct file copy was refused because it can retain deleted data. For a plugin-owned database, restore the required SQLite capabilities or use the plugin's own backup procedure before retrying.`,
        { cause: error },
      );
    }
    const engine = readBackupEngineImage(sourcePath, sourceDatabasePath);
    if (engine.engine === "postgres" && params.localCompanion) {
      postgresAnchors.push({
        sourcePath: archiveSourcePath,
        storeId: engine.storeId,
        namespace: engine.namespace,
      });
      if (canonicalSource?.role === "global") {
        capturedAgents = (
          await inspectOpenClawRegisteredAgentDatabases({
            env: { ...process.env, OPENCLAW_STATE_DIR: params.resources.stateDir },
            includeIncompatibleSchemaVersions: true,
          })
        ).map(({ agentId, path: registeredPath }) => ({
          role: "agent" as const,
          agentId,
          sourcePath: registeredPath,
        }));
      }
    } else if (engine.engine === "postgres") {
      const directory = path.join(
        `${sourcePath}.postgres`,
        path.basename(`${archiveSourcePath}.postgres`),
      );
      await fs.mkdir(path.dirname(directory), { mode: 0o700 });
      await capturePostgresBackup({ sourcePath: sourceDatabasePath, directory });
      if (canonicalSource?.role === "global") {
        using database = openNodeSqliteDatabase(path.join(directory, "database.sqlite"), {
          readOnly: true,
        });
        captureGlobalRegistry(database, canonicalSource.archiveSourcePath);
      }
      for (const name of ["anchor.sqlite", "database.sqlite", "manifest.json"]) {
        snapshots.push({
          sourcePath: path.join(directory, name),
          archiveSourcePath: `${archiveSourcePath}.postgres/${name}`,
          skippedSourcePaths: new Set(),
        });
      }
      const anchorPath = `${sourcePath}.anchor`;
      await fs.copyFile(
        path.join(directory, "anchor.sqlite"),
        anchorPath,
        fs.constants.COPYFILE_EXCL,
      );
      snapshots.push({
        sourcePath: anchorPath,
        archiveSourcePath,
        skippedSourcePaths: new Set(resolveSqliteDatabaseFilePaths(sourceDatabasePath)),
      });
      postgresSnapshots.push({
        sourcePath: archiveSourcePath,
        manifestSha256: (await sha256File(path.join(directory, "manifest.json"))).digest,
      });
      return;
    }
    snapshots.push({
      sourcePath,
      archiveSourcePath,
      skippedSourcePaths: new Set(
        [archiveSourcePath, sourceDatabasePath].flatMap((databasePath) => {
          const paths = resolveSqliteDatabaseFilePaths(databasePath).map((pathname) =>
            path.resolve(pathname),
          );
          if (canonicalSource?.role === "agent" && engine.engine === "sqlite") {
            paths.push(path.resolve(databasePath + ".trajectories"));
          }
          return paths;
        }),
      ),
    });
  }

  const headerIndexPath = path.join(params.tempDir, "sqlite-header-index");
  using headerIndex = openNodeSqliteDatabase(headerIndexPath);
  const discovery = createBackupSqliteDiscovery({ headerIndex, onProgress: params.onProgress });
  const globalPath = resolveOpenClawStateSqlitePath({
    ...process.env,
    OPENCLAW_STATE_DIR: params.resources.stateDir,
  });
  const globalEntry = await fs.lstat(globalPath, { bigint: true }).catch(ignoreMissingSource);
  let globalIdentity: BigIntStats | undefined;
  let globalGroup: BackupSqliteSourceGroup | undefined;
  if (globalEntry) {
    globalIdentity = globalEntry.isSymbolicLink()
      ? await fs.stat(globalPath, { bigint: true })
      : globalEntry;
    if (!globalIdentity.isFile()) {
      throw new Error(
        `Canonical global SQLite path must be a regular file or symlink to one: ${globalPath}`,
      );
    }
    const globalSource: CanonicalSqliteSource = {
      role: "global",
      archiveSourcePath: globalPath,
      sourcePath: await fs.realpath(globalPath),
      identity: globalIdentity,
    };
    const globalInventory = sealBackupResourceInventory(params.resources, [
      { role: "global", sourcePath: globalPath, identity: globalIdentity },
    ]);
    const globalPaths =
      globalIdentity.nlink === 1n
        ? globalInventory.coreDatabaseSourcePaths.filter(globalInventory.isIncluded)
        : (await discovery.scan(globalInventory)).snapshotPaths.filter(
            (sourcePath) => globalInventory.resolveSqliteSource(sourcePath)?.role === "global",
          );
    const { groups } = await planBackupSqliteSources(globalInventory, globalPaths);
    globalGroup = groups.get(globalSource.sourcePath);
    await captureSource(globalPath, globalGroup, globalSource);
    sharedDatabaseSourcePath = globalSource.sourcePath;
  } else {
    excludedProjections = projectionCandidates.map(({ workspace }) => workspace);
    for (const sidecar of resolveSqliteDatabaseFilePaths(globalPath).slice(1)) {
      const exists = await fs.lstat(sidecar).catch(ignoreMissingSource);
      if (exists) {
        throw new Error(
          `Canonical global SQLite database is missing but a sidecar remains: ${sidecar}`,
        );
      }
    }
  }
  const coreDatabases: BackupCoreDatabase[] = [
    { role: "global", sourcePath: globalPath, identity: globalIdentity },
  ];
  const defaultDatabases = await listDefaultAgentDatabasePaths(params.resources.stateDir);
  const ownerForPath = createAgentDatabaseOwnerLookup([
    ...capturedAgents.map(({ agentId, sourcePath }) => ({ agentId, path: sourcePath })),
    ...params.resources.agentRoots.map(({ agentId, databasePath }) => ({
      agentId,
      path: databasePath,
    })),
  ]);
  const discoveredDatabasePaths: string[] = [];
  const candidates: Array<BackupCoreDatabase & { discoveredPath?: string }> = [
    {
      role: "client",
      sourcePath: resolveClientCredentialStorePath({
        OPENCLAW_STATE_DIR: params.resources.stateDir,
      }),
    },
    {
      role: "services",
      sourcePath: resolveDaemonRuntimePinStorePath({
        OPENCLAW_STATE_DIR: params.resources.stateDir,
      }),
    },
    {
      role: "quarantine" as const,
      sourcePath: resolveQuarantineStorePath({
        ...process.env,
        OPENCLAW_STATE_DIR: params.resources.stateDir,
      }),
    },
    ...capturedAgents,
    ...params.resources.agentRoots.map(({ agentId, databasePath }) => ({
      role: "agent" as const,
      agentId,
      sourcePath: databasePath,
    })),
    ...defaultDatabases
      .toSorted((a, b) => a.path.localeCompare(b.path))
      .map(({ agentId, path: sourcePath }) => ({
        role: "agent" as const,
        agentId: isReservedSystemAgentId(agentId)
          ? normalizeAgentId(agentId)
          : (ownerForPath(sourcePath) ?? normalizeAgentId(agentId)),
        sourcePath,
        discoveredPath: sourcePath,
      })),
  ];
  for (const { discoveredPath, ...database } of candidates) {
    const identity = await fs
      .stat(database.sourcePath, { bigint: true })
      .catch(ignoreMissingSource);
    if (identity && !identity.isFile()) {
      throw new Error(`Core SQLite path must resolve to a regular file: ${database.sourcePath}`);
    }
    if (discoveredPath && !identity) {
      continue;
    }
    if (discoveredPath) {
      discoveredDatabasePaths.push(discoveredPath);
      database.sourcePath = await fs.realpath(database.sourcePath);
    }
    coreDatabases.push(Object.freeze({ ...database, identity }));
  }
  const inventory = sealBackupResourceInventory(
    {
      ...params.resources,
      excludedPaths: [...params.resources.excludedPaths, ...excludedProjections],
      protectedPaths: [...params.resources.protectedPaths, ...discoveredDatabasePaths],
    },
    coreDatabases,
  );
  const { snapshotPaths, discoveredSourcePaths } = await discovery.scan(inventory);
  const { sources, groups } = await planBackupSqliteSources(inventory, snapshotPaths);
  const remainingSources = sources.filter(
    ({ archiveSourcePath }) => archiveSourcePath !== globalPath,
  );
  for (const source of remainingSources) {
    await captureSource(
      source.archiveSourcePath,
      source.canonicalSource?.role === "global" ? globalGroup : groups.get(source.path),
      source.canonicalSource,
    );
  }
  if (globalGroup) {
    await assertBackupSqliteSourceGroup(globalGroup);
  }
  for (const source of coreDatabases) {
    if (
      source.identity &&
      !sameFileIdentity(source.identity, await fs.stat(source.sourcePath, { bigint: true }))
    ) {
      throw new Error(`Canonical SQLite path changed after discovery: ${source.sourcePath}`);
    }
  }
  if (remainingSources.length) {
    await discovery.refreshHeaders(inventory);
  }
  return {
    inventory,
    snapshots,
    postgresSnapshots,
    postgresAnchors,
    discoveredSourcePaths,
    headerIndexPath,
    sharedDatabaseSourcePath,
    deferredContentChecks,
    verifiedContents,
  };
}
