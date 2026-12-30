import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isPathInside } from "@openclaw/fs-safe/path";
import { resolveDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import {
  sealBackupResourceInventory,
  describeCapturedBackupSqliteSnapshots,
  type BackupResourcePlan,
  type BackupAgentRoot,
  type BackupSqliteSnapshotFact,
} from "../commands/backup-resource-inventory.js";
import {
  buildBackupArchiveBasename,
  buildBackupArchiveRoot,
  canonicalizePathForContainment,
  type BackupAsset,
  resolveBackupPlanFromDisk,
  resolveBackupArchivePath,
} from "../commands/backup-shared.js";
import { encodeBackupManifest, type BackupManifest } from "../commands/backup-verify-manifest.js";
import { resolveGatewayLockDir } from "../config/paths.js";
import { withCommandProcessScope } from "../process/exec-spawn.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { runOfflineDatabaseBackup } from "../snapshot/database-backup.js";
import {
  withArtifactPreservingStateReads,
  withLiveStateReads,
} from "../state/artifact-preserving-state-reads.js";
import { resolveHomeDir } from "../utils.js";
import { resolveRuntimeServiceVersion } from "../version.js";
import {
  recordArchiveSymbolicLink,
  type BackupSymbolicLink,
  buildBackupArchivePath,
} from "./backup-archive-path-policy.js";
import {
  assertOutputPathReady,
  prepareBackupOutputParent,
  formatBackupOutputFailure,
  cleanupBackupArchivePublication,
  createBackupArchivePublication,
  publishPreparedBackupArchive,
  type BackupArchivePublication,
} from "./backup-archive-publication.js";
import {
  hasLegacyAuditBackupSources,
  isLegacyAuditMigrationBackupPath,
} from "./backup-audit-paths.js";
import { stageBackupConfigCapture } from "./backup-config-capture.js";
import {
  appendBackupManifest,
  removePreparedBackupArchive,
  writeArchiveStreamToFile,
} from "./backup-create-stream.js";
import {
  createLegacyAuditStateSnapshotPlan,
  type BackupStateSnapshotPlan,
} from "./backup-legacy-audit-snapshot.js";
import type { ReportBackupProgress } from "./backup-progress.js";
import {
  createBackupScratchDirectory,
  finishBackupScratch,
  maintainBackupScratch,
} from "./backup-scratch.js";
import {
  BackupSqliteSourceAppearedError,
  withBackupSqliteDiscoveryRetry,
} from "./backup-sqlite-discovery-retry.js";
import {
  classifyBackupSqliteSource,
  isInBackupSqliteScope,
  prepareBackupSqliteHeaderLookup,
  stripSqliteSidecarSuffix,
} from "./backup-sqlite-discovery.js";
import { createBackupSqliteSnapshotPlan } from "./backup-sqlite-snapshot.js";
import { writeTarArchiveWithRetry } from "./backup-tar-retry.js";
import { walkBackupTar, type RawBackupEntry } from "./backup-tar-walk.js";
import { isTransientSqliteBackupPath } from "./backup-volatile-filter.js";
import { withDatabaseEngineSelection } from "./database-engine/context.js";
import { listDatabaseEngineStores } from "./database-engine/registry.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import { safeStat } from "./path-existence.js";
import { withSessionColdBackupCustody } from "./session-cold-backup-custody.js";
import { isAppleDoubleMetadataFile } from "./sqlite-files.js";
import { probeSqliteDatabaseHeaders } from "./sqlite-header-probe.js";
import { assertDeferredSqliteContent } from "./sqlite-snapshot-file.js";
import { hasUpdateCapturePrivacyMarker, isUpdateCapturePath } from "./update-capture-paths.js";

const loadTarRuntime = createLazyRuntimeModule(() => import("tar/raw"));

export type BackupCreateOptions = {
  signal?: AbortSignal;
  preserveSourceArtifacts?: boolean;
  localCompanion?: boolean;
  output?: string;
  preferHomeOutput?: boolean;
  dryRun?: boolean;
  includeWorkspace?: boolean;
  excludeWorktreeTemplates?: boolean;
  excludeMigrationBackups?: boolean;
  onlyConfig?: boolean;
  verify?: boolean;
  json?: boolean;
  nowMs?: number;
  log?: (message: string) => void;
  onSqliteSnapshots?: (facts: readonly BackupSqliteSnapshotFact[]) => void;
  onProgress?: ReportBackupProgress;
};

export type BackupCreatedSqliteIntegrityReceipt = {
  sha256: string;
  sizeBytes: number;
} & ({ role: "global" } | { role: "agent"; agentId: string });

type BackupArchiveCaptureOptions = BackupCreateOptions & {
  onVerifiedSqliteContents?: (
    receipts: ReadonlyMap<string, BackupCreatedSqliteIntegrityReceipt>,
  ) => void;
};

type BackupManifestAgentRoot = Pick<BackupAgentRoot, "agentId" | "sourcePath">;

export type BackupCreateResult = {
  createdAt: string;
  archiveRoot: string;
  archivePath: string;
  dryRun: boolean;
  includeWorkspace: boolean;
  excludeWorktreeTemplates?: boolean;
  excludeMigrationBackups?: boolean;
  onlyConfig: boolean;
  localCompanion?: boolean;
  verified: boolean;
  assets: BackupAsset[];
  agentRoots?: readonly BackupManifestAgentRoot[];
  skipped: Array<{
    kind: string;
    sourcePath: string;
    displayPath: string;
    filenameHex?: string;
    reason: string;
    coveredBy?: string;
  }>;
  skippedVolatileCount: number;
  externalSymbolicLinks?: BackupSymbolicLink[];
  warnings?: string[];
};

async function resolveOutputPath(params: {
  output?: string;
  nowMs: number;
  includedAssets: BackupAsset[];
  stateDir: string;
  preferHomeOutput?: boolean;
}): Promise<string> {
  const basename = buildBackupArchiveBasename(params.nowMs);
  const rawOutput = params.output;
  if (!rawOutput?.trim()) {
    const insideSource = async (dir: string) => {
      const canonical = await fs.realpath(dir).catch(() => dir);
      return params.includedAssets.some((asset) => isPathInside(asset.sourcePath, canonical));
    };
    const home = resolveHomeDir();
    if (params.preferHomeOutput && home && !(await insideSource(path.resolve(home)))) {
      return path.resolve(home, basename);
    }
    const cwd = path.resolve(process.cwd());
    const defaultDir = (await insideSource(cwd)) ? (home ?? path.dirname(params.stateDir)) : cwd;
    return path.resolve(defaultDir, basename);
  }

  const resolved = resolveBackupArchivePath(rawOutput, "--output");
  if (rawOutput.endsWith("/") || rawOutput.endsWith("\\")) {
    return path.join(resolved, basename);
  }

  if ((await safeStat(resolved))?.isDirectory()) {
    return path.join(resolved, basename);
  }

  return resolved;
}

export async function chooseBackupTempRoot(params: {
  assets: readonly BackupAsset[];
  outputPath?: string;
}): Promise<string> {
  const systemTmp = os.tmpdir();
  const canonicalSystemTmp = await canonicalizePathForContainment(systemTmp);
  const overlapping = params.assets.find((asset) =>
    isPathInside(asset.sourcePath, canonicalSystemTmp),
  );
  if (!overlapping) {
    return systemTmp;
  }

  const fallback = params.outputPath
    ? path.dirname(params.outputPath)
    : path.dirname(overlapping.sourcePath);
  const canonicalFallback = await canonicalizePathForContainment(fallback);
  const fallbackInsideAsset = params.assets.find((asset) =>
    isPathInside(asset.sourcePath, canonicalFallback),
  );
  if (fallbackInsideAsset) {
    throw new Error(
      `Backup temp root cannot be placed outside every source path: ${systemTmp} and ${fallback} both overlap ${fallbackInsideAsset.sourcePath}.`,
    );
  }
  return fallback;
}

function buildManifest(
  result: BackupCreateResult,
  plan: Awaited<ReturnType<typeof resolveBackupPlanFromDisk>>,
): BackupManifest {
  return {
    schemaVersion: 1,
    ...(result.localCompanion ? { profile: "local-companion" as const } : {}),
    createdAt: result.createdAt,
    archiveRoot: result.archiveRoot,
    runtimeVersion: resolveRuntimeServiceVersion(),
    platform: process.platform,
    nodeVersion: process.version,
    options: {
      includeWorkspace: result.includeWorkspace,
      ...(result.excludeWorktreeTemplates ? { excludeWorktreeTemplates: true } : {}),
      onlyConfig: result.onlyConfig,
    },
    paths: {
      stateDir: plan.resources.stateDir,
      configPath: plan.configPath,
      ...(plan.configCapture?.files[0]
        ? { configSourcePath: plan.configCapture.files[0].canonicalPath }
        : {}),
      oauthDir: plan.oauthDir,
      workspaceDirs: plan.workspaceDirs,
      ...(result.agentRoots ? { agentRoots: [...result.agentRoots] } : {}),
    },
    assets: result.assets.map((asset) => ({
      kind: asset.kind,
      sourcePath: asset.sourcePath,
      archivePath: asset.archivePath,
    })),
    skipped: result.skipped.map((entry) => ({
      kind: entry.kind,
      sourcePath: entry.sourcePath,
      reason: entry.reason,
      coveredBy: entry.coveredBy,
    })),
  };
}

async function createConsistentStateSnapshotPlan(params: {
  resources: BackupResourcePlan;
  stateDir?: string;
  tempDir: string;
  onlyConfig: boolean;
  preserveSourceArtifacts?: boolean;
  localCompanion?: boolean;
  onProgress?: ReportBackupProgress;
}): Promise<BackupStateSnapshotPlan> {
  const captureSqlite = (tempDir: string) =>
    createBackupSqliteSnapshotPlan({
      resources: params.resources,
      tempDir,
      legacyAuditSnapshots: [],
      preserveSourceArtifacts: params.preserveSourceArtifacts,
      localCompanion: params.localCompanion,
      onProgress: params.onProgress,
    });
  if (params.onlyConfig || !params.stateDir) {
    return {
      legacyAuditSnapshots: [],
      stateSqliteBackup: params.onlyConfig
        ? {
            inventory: sealBackupResourceInventory(params.resources, []),
            snapshots: [],
            postgresSnapshots: [],
            postgresAnchors: [],
            discoveredSourcePaths: new Set<string>(),
            deferredContentChecks: new Map(),
            verifiedContents: new Map(),
          }
        : await captureSqlite(params.tempDir),
    };
  }

  const stateDir = params.stateDir;
  if (!(await hasLegacyAuditBackupSources(stateDir))) {
    const fastAttemptDir = path.join(params.tempDir, "state-snapshot-no-legacy");
    await fs.mkdir(fastAttemptDir, { recursive: true });
    const stateSqliteBackup = await captureSqlite(fastAttemptDir);
    if (!(await hasLegacyAuditBackupSources(stateDir))) {
      return { legacyAuditSnapshots: [], stateSqliteBackup };
    }
    await fs.rm(fastAttemptDir, { recursive: true, force: true });
  }
  return createLegacyAuditStateSnapshotPlan({
    resources: params.resources,
    stateDir,
    tempDir: params.tempDir,
    preserveSourceArtifacts: params.preserveSourceArtifacts,
    onProgress: params.onProgress,
  });
}

export async function createBackupArchive(
  opts: BackupCreateOptions = {},
): Promise<BackupCreateResult> {
  return createBackupArchiveWithOptions(opts);
}

export async function createBackupArchiveWithIntegrityReceipts(opts: BackupCreateOptions) {
  let receipts: ReadonlyMap<string, BackupCreatedSqliteIntegrityReceipt> = new Map();
  const result = await createBackupArchiveWithOptions({
    ...opts,
    onVerifiedSqliteContents: (captured) => {
      receipts = captured;
    },
  });
  return { result, receipts };
}

async function createBackupArchiveWithOptions(
  opts: BackupArchiveCaptureOptions,
): Promise<BackupCreateResult> {
  const options = opts.localCompanion ? { ...opts, preserveSourceArtifacts: true } : opts;
  const capture = () =>
    withCommandProcessScope(() => createBackupArchiveInScope(options), options.signal);
  return await (options.preserveSourceArtifacts
    ? withArtifactPreservingStateReads(capture, { agentDatabases: true })
    : capture());
}

async function createBackupArchiveInScope(
  opts: BackupArchiveCaptureOptions,
): Promise<BackupCreateResult> {
  const nowMs = resolveDateTimestampMs(opts.nowMs);
  const onlyConfig = Boolean(opts.onlyConfig);
  const includeWorkspace = onlyConfig ? false : (opts.includeWorkspace ?? true);
  const options = { ...opts, nowMs, onlyConfig, includeWorkspace };
  opts.onProgress?.({ stage: "plan", phase: "start" });
  const readPlan = () => resolveBackupPlanFromDisk(options);
  const plan = await (opts.dryRun ? withLiveStateReads(readPlan) : readPlan());
  opts.onProgress?.({ stage: "plan", phase: "done" });
  const selection = plan.databaseSelection;
  const captureArchive = () =>
    withBackupSqliteDiscoveryRetry(
      (requiredPaths) => createBackupArchiveAttempt(options, plan, requiredPaths),
      opts.log,
    );
  const capture = () =>
    opts.dryRun || onlyConfig ? captureArchive() : withSessionColdBackupCustody(captureArchive);
  if (opts.localCompanion) {
    if (
      onlyConfig ||
      !selection?.postgres ||
      listDatabaseEngineStores().some(
        (store) => store.postgres && selection.effectiveEngines[store.id] !== "postgres",
      )
    ) {
      throw new Error(
        "Local companion capture requires PostgreSQL for all portable database families.",
      );
    }
    return withDatabaseEngineSelection(selection, capture);
  }
  if (!opts.dryRun && selection?.postgres && plan.databaseConfig) {
    return runOfflineDatabaseBackup(
      plan.stateDir,
      capture,
      { config: plan.databaseConfig, selection },
      { online: true },
    );
  }
  return capture();
}

async function createBackupArchiveAttempt(
  opts: BackupArchiveCaptureOptions & {
    nowMs: number;
    onlyConfig: boolean;
    includeWorkspace: boolean;
  },
  plan: Awaited<ReturnType<typeof resolveBackupPlanFromDisk>>,
  requiredPaths: ReadonlySet<string>,
): Promise<BackupCreateResult> {
  const { nowMs, onlyConfig, includeWorkspace } = opts;
  const archiveRoot = buildBackupArchiveRoot(nowMs);
  const outputPath = await resolveOutputPath({
    output: opts.output,
    nowMs,
    includedAssets: plan.included,
    stateDir: plan.stateDir,
    preferHomeOutput: opts.preferHomeOutput,
  });

  if (plan.included.length === 0) {
    throw new Error(
      onlyConfig
        ? "No OpenClaw config file was found to back up."
        : "No local OpenClaw state was found to back up.",
    );
  }

  const canonicalOutputPath = await canonicalizePathForContainment(outputPath);
  const overlappingAsset = plan.included.find((asset) =>
    isPathInside(asset.sourcePath, canonicalOutputPath),
  );
  if (overlappingAsset) {
    throw new Error(
      `Backup output must not be written inside a source path: ${outputPath} is inside ${overlappingAsset.sourcePath}`,
    );
  }

  if (!opts.dryRun) {
    await assertOutputPathReady(outputPath);
  }

  const createdAt = new Date(nowMs).toISOString();
  const stateAsset = plan.included.find((asset) => asset.kind === "state");
  const stateDir = plan.resources.stateDir;
  const result: BackupCreateResult = {
    createdAt,
    archiveRoot,
    archivePath: outputPath,
    dryRun: Boolean(opts.dryRun),
    includeWorkspace,
    ...(opts.excludeWorktreeTemplates ? { excludeWorktreeTemplates: true } : {}),
    ...(opts.excludeMigrationBackups ? { excludeMigrationBackups: true } : {}),
    onlyConfig,
    ...(opts.localCompanion ? { localCompanion: true } : {}),
    verified: false,
    assets: plan.included,
    ...(onlyConfig
      ? {}
      : {
          agentRoots: plan.resources.agentRoots.map(({ agentId, sourcePath }) => ({
            agentId,
            sourcePath,
          })),
        }),
    skipped: plan.skipped,
    skippedVolatileCount: 0,
  };

  if (opts.dryRun) {
    return result;
  }

  await prepareBackupOutputParent(outputPath);
  const tempRoot = await chooseBackupTempRoot({ assets: result.assets, outputPath });
  await fs.mkdir(tempRoot, { recursive: true });
  const maintenance = await maintainBackupScratch({
    roots: [tempRoot],
    repair: true,
    log: opts.log,
  });
  if (maintenance.warnings.length) {
    result.warnings = maintenance.warnings;
  }
  for (const directory of maintenance.reclaimed) {
    opts.log?.(`Removed abandoned backup scratch: ${directory}`);
  }
  const scratch = await createBackupScratchDirectory(tempRoot);
  const tempDir = scratch.directory;
  let publication: BackupArchivePublication;
  try {
    publication = await createBackupArchivePublication(outputPath);
  } catch (error) {
    await finishBackupScratch(scratch, opts.log);
    throw formatBackupOutputFailure(error, outputPath, "publication");
  }
  const tempArchivePath = publication.tempArchivePath;
  let snapshotFacts: readonly BackupSqliteSnapshotFact[] = [];
  const verifiedSqliteReceipts = new Map<string, BackupCreatedSqliteIntegrityReceipt>();
  try {
    const configRemaps = await stageBackupConfigCapture(plan.configCapture, tempDir);
    const { legacyAuditSnapshots, stateSqliteBackup } = await createConsistentStateSnapshotPlan({
      resources: plan.resources,
      stateDir: stateAsset?.sourcePath,
      tempDir,
      onlyConfig,
      preserveSourceArtifacts: opts.preserveSourceArtifacts,
      localCompanion: opts.localCompanion,
      onProgress: opts.onProgress,
    });
    const inventory = stateSqliteBackup.inventory;
    using headerIndex = stateSqliteBackup.headerIndexPath
      ? openNodeSqliteDatabase(stateSqliteBackup.headerIndexPath, { readOnly: true })
      : undefined;
    const lookupHeader = headerIndex && prepareBackupSqliteHeaderLookup(headerIndex);
    const capturedPaths = stateSqliteBackup.snapshots.map((snapshot) => snapshot.archiveSourcePath);
    for (const pathname of requiredPaths) {
      if (!capturedPaths.includes(pathname)) {
        throw new Error(`Newly discovered SQLite database could not be snapshotted: ${pathname}`);
      }
    }
    snapshotFacts = describeCapturedBackupSqliteSnapshots(inventory, capturedPaths);
    const sourcePathRemaps = new Map(configRemaps);
    const skippedStateSourcePaths = new Set(configRemaps.values());
    if (plan.configCapture?.files.length === 0) {
      skippedStateSourcePaths.add(path.resolve(plan.configPath));
      skippedStateSourcePaths.add(await canonicalizePathForContainment(plan.configPath));
    }
    for (const snapshot of [...stateSqliteBackup.snapshots, ...legacyAuditSnapshots]) {
      sourcePathRemaps.set(path.resolve(snapshot.sourcePath), snapshot.archiveSourcePath);
      for (const skippedSourcePath of snapshot.skippedSourcePaths) {
        skippedStateSourcePaths.add(skippedSourcePath);
      }
    }
    const clientDirectories = new Set(
      inventory.coreDatabases
        .filter(
          (database) =>
            (database.role === "client" || database.role === "services") && database.identity,
        )
        .map((database) => path.dirname(database.sourcePath)),
    );
    const requiredSourcePaths = new Set([
      ...clientDirectories,
      ...sourcePathRemaps.keys(),
      ...result.assets.map((asset) => asset.sourcePath),
    ]);
    const externalSymbolicLinks: BackupSymbolicLink[] = [];

    const tar = await loadTarRuntime();
    const gatewayLockDir = resolveGatewayLockDir(plan.stateDir);
    const skippedEntries = new Map<string, BackupCreateResult["skipped"][number]>();
    const recordSkipped = (
      sourcePath: string,
      reason: "volatile" | "vanished",
      raw?: RawBackupEntry,
    ) => {
      // Different filenames can decode to the same absolute path. Keep the bytes in the key.
      const key = raw ? raw.path.toString("hex") : sourcePath;
      skippedEntries.set(key, {
        kind: "entry",
        sourcePath,
        displayPath: raw ? `[filename hex: ${raw.hex}] ${sourcePath}` : sourcePath,
        ...(raw ? { filenameHex: raw.hex } : {}),
        reason,
      });
    };
    const opaqueSqliteSourcePaths = new Map<string, "archived" | "skipped">();
    const deferredContentChecks = stateSqliteBackup.deferredContentChecks;
    const archivedContentChecks = new Map(
      [...deferredContentChecks].map(([source, check]) => [source, check.content]),
    );
    if (opts.onVerifiedSqliteContents) {
      for (const snapshot of stateSqliteBackup.snapshots) {
        const content = stateSqliteBackup.verifiedContents.get(snapshot.sourcePath);
        if (content) {
          archivedContentChecks.set(path.resolve(snapshot.sourcePath), content);
        }
      }
    }
    const verifiedContentPaths = new Set<string>();
    const checkConfiguredCaptureRoot = onlyConfig || plan.stateDir !== inventory.stateDir;
    const tarFilter = (
      entryPath: string,
      entryStat: BigIntStats,
      raw?: RawBackupEntry,
    ): boolean => {
      if (raw) {
        if (entryStat.isDirectory() && hasUpdateCapturePrivacyMarker(raw.path)) {
          return false;
        }
        if (!onlyConfig && isInBackupSqliteScope(entryPath, inventory, raw.parent)) {
          if (isTransientSqliteBackupPath(entryPath)) {
            return false;
          }
          if (
            entryStat.isFile() &&
            isAppleDoubleMetadataFile(entryPath, { path: raw.path, identity: entryStat })
          ) {
            return false;
          }
        }
        return true;
      }
      const resolvedEntryPath = path.resolve(entryPath);
      const inventoryPath = sourcePathRemaps.get(resolvedEntryPath) ?? resolvedEntryPath;
      if (
        entryStat.isSymbolicLink() &&
        !onlyConfig &&
        isTransientSqliteBackupPath(resolvedEntryPath) &&
        isInBackupSqliteScope(resolvedEntryPath, inventory)
      ) {
        return false;
      }
      if (checkConfiguredCaptureRoot && isUpdateCapturePath(inventoryPath, plan.stateDir)) {
        return false;
      }
      const isDirectory = entryStat.isDirectory();
      if (
        !onlyConfig &&
        !(isDirectory || entryStat.isSymbolicLink()
          ? inventory.isTraversable(inventoryPath)
          : inventory.isIncluded(inventoryPath))
      ) {
        return false;
      }
      if (
        opts.localCompanion &&
        path.basename(resolvedEntryPath).toLowerCase().endsWith(".postgres")
      ) {
        throw new Error(
          `Local-companion checkpoints cannot contain PostgreSQL export directories: ${entryPath}. Move the export outside the backup sources and retry.`,
        );
      }
      if (isPathInside(gatewayLockDir, resolvedEntryPath)) {
        return false;
      }
      if (
        stateAsset &&
        isLegacyAuditMigrationBackupPath(resolvedEntryPath, stateAsset.sourcePath)
      ) {
        return false;
      }
      const sqliteSourceKind = onlyConfig
        ? undefined
        : classifyBackupSqliteSource(
            resolvedEntryPath,
            inventory,
            (databasePath) =>
              lookupHeader?.(
                databasePath,
                databasePath === resolvedEntryPath ? entryStat : undefined,
              ) ??
              ((databasePath !== resolvedEntryPath || entryStat.isFile()) &&
                probeSqliteDatabaseHeaders([databasePath]).get(databasePath) === true),
          );
      if (sqliteSourceKind === "opaque-skip") {
        opaqueSqliteSourcePaths.set(resolvedEntryPath, "skipped");
        return false;
      }
      if (sqliteSourceKind === "excluded") {
        return false;
      }
      if (sqliteSourceKind === "sqlite" && (entryStat.isFile() || entryStat.isSymbolicLink())) {
        throw new BackupSqliteSourceAppearedError(stripSqliteSidecarSuffix(resolvedEntryPath));
      }
      if (sqliteSourceKind === "opaque" && entryStat.isFile()) {
        opaqueSqliteSourcePaths.set(resolvedEntryPath, "archived");
      }
      return true;
    };
    const completedArchive = await writeTarArchiveWithRetry({
      tempArchivePath,
      log: opts.log,
      runTar: async (attemptTempArchivePath) => {
        const visitedClientDirectories = new Set<string>();
        for (const [key, entry] of skippedEntries) {
          if (entry.reason === "volatile") {
            skippedEntries.delete(key);
          }
        }
        externalSymbolicLinks.length = 0;
        opaqueSqliteSourcePaths.clear();
        verifiedContentPaths.clear();
        const prepared = await writeArchiveStreamToFile({
          archivePath: attemptTempArchivePath,
          onProgress: opts.onProgress,
          createArchiveStream: (reportProgress, signal) =>
            appendBackupManifest(
              walkBackupTar({
                tar,
                signal,
                paths: [...requiredSourcePaths],
                skip: (sourcePath, raw) => {
                  if (!raw && clientDirectories.has(sourcePath)) {
                    if (visitedClientDirectories.has(sourcePath)) {
                      return true;
                    }
                    visitedClientDirectories.add(sourcePath);
                  }
                  if (
                    (raw || !requiredSourcePaths.has(sourcePath)) &&
                    inventory.isVolatile(sourcePath, raw?.parent)
                  ) {
                    recordSkipped(sourcePath, "volatile", raw);
                    return true;
                  }
                  if (raw) {
                    return !inventory.isIncluded(raw.parent);
                  }
                  return (
                    skippedStateSourcePaths.has(sourcePath) ||
                    stateSqliteBackup.discoveredSourcePaths.has(sourcePath)
                  );
                },
                filter: tarFilter,
                contentChecks: archivedContentChecks,
                onContentVerified: (source) => verifiedContentPaths.add(source),
                onVanished: (sourcePath, raw) => {
                  if (!raw) {
                    if (requiredSourcePaths.has(sourcePath)) {
                      throw new Error(`Required backup source disappeared: ${sourcePath}`);
                    }
                    opaqueSqliteSourcePaths.delete(sourcePath);
                  }
                  recordSkipped(sourcePath, "vanished", raw);
                },
                onProgress: (entryPath, bytes) =>
                  reportProgress({
                    phase: bytes === undefined ? "traversal" : "raw",
                    entryPath,
                    bytes,
                  }),
                onEntry: (sourcePath, header) => {
                  skippedEntries.delete(sourcePath);
                  const archiveEntryPath = buildBackupArchivePath(
                    archiveRoot,
                    sourcePathRemaps.get(sourcePath) ?? sourcePath,
                  );
                  if (header.type === "SymbolicLink") {
                    const { external, ...link } = recordArchiveSymbolicLink({
                      archiveRoot,
                      entryPath: archiveEntryPath,
                      linkpath: header.linkpath,
                      platform: process.platform,
                      state: {
                        sourcePath: stateDir,
                        archivePath: buildBackupArchivePath(archiveRoot, stateDir),
                      },
                      hasExternalLinkReport: true,
                      assets: result.assets,
                    });
                    if (external) {
                      externalSymbolicLinks.push(link);
                    }
                  }
                  header.path = archiveEntryPath;
                },
              }),
              () => {
                result.skipped = [...plan.skipped, ...skippedEntries.values()];
                const manifest = buildManifest({ ...result, skipped: plan.skipped }, plan);
                if (stateSqliteBackup.sharedDatabaseSourcePath !== undefined) {
                  manifest.paths = {
                    ...manifest.paths,
                    sharedDatabaseSourcePath: stateSqliteBackup.sharedDatabaseSourcePath,
                  };
                }
                manifest.externalSymbolicLinks = externalSymbolicLinks;
                manifest.sqliteSnapshots = snapshotFacts.map((snapshot) =>
                  snapshot.role === "agent"
                    ? { sourcePath: snapshot.sourcePath, role: "agent", agentId: snapshot.agentId }
                    : { sourcePath: snapshot.sourcePath, role: "global" },
                );
                manifest.postgresSnapshots = stateSqliteBackup.postgresSnapshots.map(
                  (snapshot) => ({
                    archivePath: `${buildBackupArchivePath(archiveRoot, snapshot.sourcePath)}.postgres`,
                    manifestSha256: snapshot.manifestSha256,
                  }),
                );
                if (opts.localCompanion) {
                  manifest.postgresAnchors = stateSqliteBackup.postgresAnchors;
                }
                return encodeBackupManifest(manifest);
              },
            ),
          onPartialArchive: (partialArchive) => {
            publication.pendingCleanupArchives.push(partialArchive);
          },
        });
        try {
          await plan.configCapture?.assertRootAlias?.();
          for (const [sourcePath, check] of deferredContentChecks) {
            if (!verifiedContentPaths.has(sourcePath)) {
              await assertDeferredSqliteContent(sourcePath, check);
            }
          }
        } catch (error) {
          if (!removePreparedBackupArchive(prepared)) {
            publication.pendingCleanupArchives.push(prepared);
          }
          throw error;
        }
        return prepared;
      },
    }).catch((error: unknown) => {
      throw formatBackupOutputFailure(error, outputPath, "write", publication.stagingDir);
    });
    result.skippedVolatileCount = [...skippedEntries.values()].filter(
      (entry) => entry.reason === "volatile",
    ).length;
    const archiveWarnings = [
      ...[...opaqueSqliteSourcePaths]
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([sourcePath, action]) =>
          action === "skipped"
            ? `Skipped unresolvable opaque SQLite link: ${sourcePath}`
            : `SQLite file archived as opaque bytes without a live snapshot or integrity checks: ${sourcePath}`,
        ),
      ...[...skippedEntries.values()]
        .filter((entry) => entry.reason === "vanished")
        .map((entry) => `Skipped vanished entry (ENOENT): ${entry.displayPath}`),
    ];
    if (archiveWarnings.length) {
      result.warnings = [...(result.warnings ?? []), ...archiveWarnings];
    }
    if (externalSymbolicLinks.length) {
      result.externalSymbolicLinks = externalSymbolicLinks;
    }
    if (result.skippedVolatileCount > 0) {
      opts.log?.(
        `Backup skipped ${result.skippedVolatileCount} volatile file${
          result.skippedVolatileCount === 1 ? "" : "s"
        } (live sessions, cron logs, queues, managed runtime paths, sockets, pid/tmp).`,
      );
    }
    try {
      await publishPreparedBackupArchive({
        plan: publication,
        prepared: completedArchive,
        log: opts.log,
      });
    } catch (error) {
      throw formatBackupOutputFailure(error, outputPath, "publication");
    }
    if (opts.onVerifiedSqliteContents) {
      const captured = new Map(
        stateSqliteBackup.snapshots.map((snapshot) => [
          snapshot.archiveSourcePath,
          snapshot.sourcePath,
        ]),
      );
      for (const fact of snapshotFacts) {
        const stagedPath = captured.get(fact.sourcePath);
        const content = stagedPath && stateSqliteBackup.verifiedContents.get(stagedPath);
        if (stagedPath && content && verifiedContentPaths.has(path.resolve(stagedPath))) {
          verifiedSqliteReceipts.set(
            buildBackupArchivePath(archiveRoot, fact.sourcePath),
            fact.role === "agent"
              ? { ...content, role: "agent", agentId: fact.agentId }
              : { ...content, role: "global" },
          );
        }
      }
    }
  } finally {
    try {
      await cleanupBackupArchivePublication(publication, opts.log);
    } finally {
      const warning = await finishBackupScratch(scratch, opts.log);
      if (warning) {
        result.warnings = [...(result.warnings ?? []), warning];
      }
    }
  }

  opts.onSqliteSnapshots?.(snapshotFacts);
  opts.onVerifiedSqliteContents?.(verifiedSqliteReceipts);
  return result;
}
