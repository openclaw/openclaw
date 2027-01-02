import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  replaceConfigFile,
  resolveConfigWriteAfterWrite,
  transformConfigFileWithRetry,
  type ConfigMutationCommit,
  type ConfigReplaceResult,
  type ConfigMutationResult,
  type TransformConfigFileWithRetryParams,
} from "../config/config.js";
import type { ConfigWriteOptions } from "../config/io.js";
import { ConfigWritePostCommitError } from "../config/io.write-errors.js";
import type { ConfigReplaceInput } from "../config/mutate.js";
import {
  copyPluginInstallRecordMap,
  createPluginInstallRecordMap,
  getPluginInstallRecordMapEntry,
  setPluginInstallRecordMapEntry,
} from "../config/plugin-install-record-map.js";
import { copyRuntimeConfigWriteApplication } from "../config/runtime-write-application.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { composeConfigWriteAssertions } from "../config/write-authority.js";
import { realpathViaExistingPrefixSync } from "../infra/path-containment.js";
import { canAccess } from "../infra/path-existence.js";
import { isPathInside } from "../infra/path-guards.js";
import { pluginCohortPublicationContext } from "../infra/update-plugin-cohort-context.js";
import { resolveOpenClawStateDirForDatabasePath } from "../state/openclaw-state-db.paths.js";
import { resolveBundledPluginSources } from "./bundled-sources.js";
import { resolveDefaultPluginNpmDir, resolvePluginNpmProjectsDir } from "./install-paths.js";
import { assertPluginConfigActivationConsent } from "./install-record-activation.js";
import { listRecoveredManagedNpmInstallCandidates } from "./installed-plugin-index-record-reader.js";
import {
  loadInstalledPluginIndexInstallRecords,
  PLUGIN_INSTALLS_CONFIG_PATH,
  type InstalledPluginIndexRecordStoreOptions,
  withoutPluginInstallRecords,
  writePersistedInstalledPluginIndexInstallRecordsWithLease,
} from "./installed-plugin-index-records.js";
import {
  restorePersistedInstalledPluginIndexIfCurrent,
  type InstalledPluginIndexWriteReceipt,
} from "./installed-plugin-index-store-write.js";
import { readPersistedInstalledPluginIndex } from "./installed-plugin-index-store.js";
import { managedGitBundle } from "./managed-git-bundle.js";
import { RETAINED_MANAGED_NPM_KEEP_FILES_REASON } from "./managed-npm-retention-contract.js";
import {
  clearActiveRetainedManagedNpmInstallMarkers,
  markRetainedManagedNpmInstall,
  restoreRetainedManagedNpmInstallMarkers,
  resolveRetainedManagedNpmInstallPackageInfo,
  resolveRetainedManagedNpmInstallMarkerPath,
} from "./managed-npm-retention.js";
import { withPluginLifecycleLeaseAsync } from "./plugin-lifecycle-lease.js";
import { readPluginMetadataStateRow } from "./plugin-metadata-state-worker.js";
import type {
  PluginSourceSnapshotIndexChange,
  PluginSourceSnapshotPublication,
} from "./plugin-source-snapshot.types.js";
import { recordPluginPackageUninstallPlan } from "./uninstall-package-plan.js";
import { planPluginUninstall } from "./uninstall.js";

const retainedPublications = new WeakMap<Error, Readonly<{ current: boolean }>>();

export function getRetainedPluginInstallPublication(error: unknown) {
  return error instanceof Error ? retainedPublications.get(error) : undefined;
}

function unchangedPendingPluginInstallRecordIds(
  config: OpenClawConfig,
  baseConfig: OpenClawConfig,
): string[] {
  const pendingInstalls = config.plugins?.installs ?? {};
  return Object.entries(baseConfig.plugins?.installs ?? {})
    .filter(([pluginId, baseInstall]) =>
      isDeepStrictEqual(getPluginInstallRecordMapEntry(pendingInstalls, pluginId), baseInstall),
    )
    .map(([pluginId]) => pluginId);
}

export function stripPendingPluginInstallRecords(
  config: OpenClawConfig,
  pluginIds?: Iterable<string>,
): OpenClawConfig {
  if (!pluginIds) {
    return withoutPluginInstallRecords(config);
  }
  const removeIds = new Set(pluginIds);
  if (removeIds.size === 0 || !config.plugins?.installs) {
    return config;
  }
  const remainingInstalls = createPluginInstallRecordMap<PluginInstallRecord>();
  for (const [pluginId, record] of Object.entries(config.plugins.installs)) {
    if (!removeIds.has(pluginId)) {
      setPluginInstallRecordMapEntry(remainingInstalls, pluginId, record);
    }
  }
  if (Object.keys(remainingInstalls).length === 0) {
    return withoutPluginInstallRecords(config);
  }
  return {
    ...config,
    plugins: {
      ...config.plugins,
      installs: remainingInstalls,
    },
  };
}

type ConfigCommit<T extends ConfigReplaceResult | void = ConfigReplaceResult | void> = (
  config: OpenClawConfig,
  writeOptions?: ConfigWriteOptions,
) => Promise<T>;

function mergeAfterWrite(
  writeOptions: ConfigWriteOptions | undefined,
  afterWrite: ConfigWriteOptions["afterWrite"],
): ConfigWriteOptions | undefined {
  if (afterWrite === undefined) {
    return writeOptions;
  }
  return copyRuntimeConfigWriteApplication(writeOptions, {
    ...writeOptions,
    afterWrite,
  });
}

function isMissingInstallPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function installPathsOverlap(left: string, right: string): boolean {
  const resolvedLeft = realpathViaExistingPrefixSync(path.resolve(left));
  const resolvedRight = realpathViaExistingPrefixSync(path.resolve(right));
  if (!resolvedLeft || !resolvedRight) {
    return true;
  }
  return (
    resolvedLeft === resolvedRight ||
    isPathInside(resolvedLeft, resolvedRight) ||
    isPathInside(resolvedRight, resolvedLeft)
  );
}

function resolveRetainedManagedNpmInstallMarkerTarget(params: {
  pluginId: string;
  previousRecord?: PluginInstallRecord;
  nextRecord?: PluginInstallRecord;
}): string | null {
  if (params.previousRecord?.source !== "npm") {
    return null;
  }
  const previousInstallPath = params.previousRecord.installPath?.trim();
  const nextInstallPath = params.nextRecord?.installPath?.trim();
  if (!previousInstallPath) {
    return null;
  }
  if (
    params.nextRecord &&
    (!nextInstallPath || installPathsOverlap(previousInstallPath, nextInstallPath))
  ) {
    return null;
  }

  if (params.nextRecord?.source !== "npm") {
    const packageInfo = resolveRetainedManagedNpmInstallPackageInfo(previousInstallPath);
    if (!packageInfo) {
      return null;
    }
    try {
      const configuredNpmRoot = path.resolve(resolveDefaultPluginNpmDir());
      const npmRoot = fs.realpathSync(configuredNpmRoot);
      const configuredProjectRoot = path.resolve(packageInfo.projectRoot);
      const projectRoot = fs.realpathSync(configuredProjectRoot);
      const packageDir = fs.realpathSync(previousInstallPath);
      if (
        path.relative(configuredNpmRoot, configuredProjectRoot) !==
          path.relative(npmRoot, projectRoot) ||
        path.relative(configuredProjectRoot, path.resolve(previousInstallPath)) !==
          path.relative(projectRoot, packageDir)
      ) {
        return null;
      }
      if (projectRoot === npmRoot) {
        return previousInstallPath;
      }
      const projectsRoot = fs.realpathSync(resolvePluginNpmProjectsDir(npmRoot));
      return path.dirname(projectRoot) === projectsRoot ? previousInstallPath : null;
    } catch (error) {
      if (isMissingInstallPathError(error)) {
        return null;
      }
      throw error;
    }
  }
  const installs = createPluginInstallRecordMap<PluginInstallRecord>();
  setPluginInstallRecordMapEntry(installs, params.pluginId, params.previousRecord);
  const plan = planPluginUninstall(
    recordPluginPackageUninstallPlan(
      {
        config: {
          plugins: {
            installs,
          },
        } as OpenClawConfig,
        pluginId: params.pluginId,
        deleteFiles: true,
      },
      { runtimePluginIds: [] },
    ),
  );
  if (!plan.ok || !plan.directoryRemoval || plan.directoryRemoval.cleanup?.kind !== "npm") {
    return null;
  }
  return previousInstallPath;
}

function resolveNpmInstallRecordPackageName(record: PluginInstallRecord): string | null {
  if (record.source !== "npm" || !record.installPath?.trim()) {
    return null;
  }
  return resolveRetainedManagedNpmInstallPackageInfo(record.installPath)?.packageName ?? null;
}

function findReplacementNpmRecordForRemovedRecord(params: {
  previousRecord: PluginInstallRecord;
  nextInstallRecords: Record<string, PluginInstallRecord>;
}): PluginInstallRecord | null {
  const previousPackageName = resolveNpmInstallRecordPackageName(params.previousRecord);
  if (!previousPackageName) {
    return null;
  }
  for (const nextRecord of Object.values(params.nextInstallRecords)) {
    if (resolveNpmInstallRecordPackageName(nextRecord) === previousPackageName) {
      return nextRecord;
    }
  }
  return null;
}

async function markRetiredManagedNpmInstallRecords(params: {
  previousInstallRecords: Record<string, PluginInstallRecord>;
  nextInstallRecords: Record<string, PluginInstallRecord>;
  createdMarkerPaths: string[];
  prepareEffect: () => Promise<void>;
}): Promise<void> {
  const cohort = pluginCohortPublicationContext.getStore();
  const retainReplacedFiles = Boolean(cohort);
  const activeInstallPaths = Object.values(params.nextInstallRecords).flatMap((record) => {
    const installPath = record.installPath?.trim();
    return installPath ? [installPath] : [];
  });
  const markRetiredInstall = async (
    pluginId: string,
    previousRecord: PluginInstallRecord | undefined,
    nextRecord: PluginInstallRecord | undefined,
  ) => {
    const previousInstallPath = previousRecord?.installPath?.trim();
    if (
      previousInstallPath &&
      activeInstallPaths.some((installPath) =>
        installPathsOverlap(previousInstallPath, installPath),
      )
    ) {
      return;
    }
    const packageDir = resolveRetainedManagedNpmInstallMarkerTarget({
      pluginId,
      previousRecord,
      nextRecord,
    });
    if (!packageDir) {
      return;
    }
    const markerPath = resolveRetainedManagedNpmInstallMarkerPath(packageDir);
    const markerAlreadyExisted = await canAccess(markerPath);
    if (retainReplacedFiles && markerAlreadyExisted) {
      return;
    }
    const marked = await markRetainedManagedNpmInstall({
      packageDir,
      pluginId,
      assertCurrent: params.prepareEffect,
      reason: retainReplacedFiles
        ? RETAINED_MANAGED_NPM_KEEP_FILES_REASON
        : nextRecord?.source === "npm"
          ? "replaced-by-managed-npm-generation-update"
          : nextRecord
            ? "replaced-by-plugin-source-change"
            : RETAINED_MANAGED_NPM_KEEP_FILES_REASON,
      beforeWrite: cohort
        ? async (contents) => {
            const { recordPluginCohortRetentionMarker } =
              await import("./update-cohort-recovery.js");
            await params.prepareEffect();
            recordPluginCohortRetentionMarker(cohort, packageDir, contents);
          }
        : undefined,
    });
    if (marked && !markerAlreadyExisted) {
      params.createdMarkerPaths.push(markerPath);
    }
  };

  for (const [pluginId, nextRecord] of Object.entries(params.nextInstallRecords)) {
    await markRetiredInstall(
      pluginId,
      getPluginInstallRecordMapEntry(params.previousInstallRecords, pluginId),
      nextRecord,
    );
  }
  let bundled: ReturnType<typeof resolveBundledPluginSources> | undefined;
  let candidates: ReturnType<typeof listRecoveredManagedNpmInstallCandidates> | undefined;
  for (const [pluginId, previousRecord] of Object.entries(params.previousInstallRecords)) {
    if (getPluginInstallRecordMapEntry(params.nextInstallRecords, pluginId)) {
      continue;
    }
    if (previousRecord.source === "path" && previousRecord.spec) {
      const source = (bundled ??= resolveBundledPluginSources({})).get(pluginId);
      const managed = source && managedGitBundle(source, process.env);
      if (!managed?.owns(previousRecord)) {
        continue;
      }
      candidates ??= listRecoveredManagedNpmInstallCandidates();
      for (const candidate of candidates) {
        if (
          candidate.pluginId === pluginId &&
          managed.supersedes(previousRecord, candidate.installRecord)
        ) {
          await markRetiredInstall(pluginId, candidate.installRecord, undefined);
        }
      }
      continue;
    }
    await markRetiredInstall(
      pluginId,
      previousRecord,
      findReplacementNpmRecordForRemovedRecord({
        previousRecord,
        nextInstallRecords: params.nextInstallRecords,
      }) ?? undefined,
    );
  }
}

async function commitPluginInstallRecordsWithWriter<T extends ConfigReplaceResult | void>(params: {
  sourceSnapshots?: readonly PluginSourceSnapshotPublication[];
  sourceSnapshotRestorations?: readonly PluginSourceSnapshotIndexChange[];
  prepareInstallRecords: (storeOptions: InstalledPluginIndexRecordStoreOptions) => Promise<{
    previousInstallRecords: Record<string, PluginInstallRecord>;
    nextInstallRecords: Record<string, PluginInstallRecord>;
  }>;
  nextConfig: OpenClawConfig;
  recheckStagedActivation?: boolean;
  beforePersistentEffect?: () => void | Promise<void>;
  writeOptions?: ConfigWriteOptions;
  commit: ConfigCommit<T>;
}): Promise<{
  committed: T;
  indexWrite: InstalledPluginIndexWriteReceipt;
}> {
  return await withPluginLifecycleLeaseAsync({}, async (lease) => {
    const assertOwned = lease.assertOwned;
    const assertCurrent = composeConfigWriteAssertions(
      lease.assertCurrent,
      params.writeOptions?.assertConfigPathForWrite,
    );
    const prepareEffect = async () => {
      await assertOwned();
      assertCurrent();
    };
    let tentativeWrite: InstalledPluginIndexWriteReceipt | undefined;
    const retainedMarkerPaths: string[] = [];
    const clearedMarkerSnapshots: Array<{ markerPath: string; contents: string }> = [];
    try {
      const storeOptions = { filePath: lease.databasePath };
      const prepared = await params.prepareInstallRecords(storeOptions);
      await params.beforePersistentEffect?.();
      await prepareEffect();
      tentativeWrite = await writePersistedInstalledPluginIndexInstallRecordsWithLease(
        prepared.nextInstallRecords,
        {
          ...storeOptions,
          config: params.nextConfig,
          sourceSnapshots: params.sourceSnapshots,
          sourceSnapshotRestorations: params.sourceSnapshotRestorations,
          lease,
          assertCurrent: params.writeOptions?.assertConfigPathForWrite,
          onAcknowledged: (receipt) => {
            tentativeWrite = receipt;
          },
        },
      );
      if (params.recheckStagedActivation) {
        const nextIndex = await readPersistedInstalledPluginIndex(storeOptions);
        if (
          !nextIndex ||
          nextIndex.plugins.some((plugin) => plugin.enabled && plugin.origin !== "bundled")
        ) {
          await assertPluginConfigActivationConsent({
            nextConfig: params.nextConfig,
            previousInstallRecords: prepared.previousInstallRecords,
            nextInstallRecords: prepared.nextInstallRecords,
          });
        }
      }
      await markRetiredManagedNpmInstallRecords({
        previousInstallRecords: prepared.previousInstallRecords,
        nextInstallRecords: prepared.nextInstallRecords,
        createdMarkerPaths: retainedMarkerPaths,
        prepareEffect,
      });
      await clearActiveRetainedManagedNpmInstallMarkers(
        prepared.nextInstallRecords,
        clearedMarkerSnapshots,
        prepareEffect,
      );
      const writeOptions = copyRuntimeConfigWriteApplication(params.writeOptions, {
        ...params.writeOptions,
        assertConfigPathForWrite: assertCurrent,
        beforeCommit: async () => {
          await params.writeOptions?.beforeCommit?.();
          await params.beforePersistentEffect?.();
          await prepareEffect();
        },
        unsetPaths: [
          ...(params.writeOptions?.unsetPaths ?? []),
          Array.from(PLUGIN_INSTALLS_CONFIG_PATH),
        ],
      });
      const committed = await params.commit(params.nextConfig, writeOptions);
      return {
        committed,
        indexWrite: tentativeWrite,
      };
    } catch (error) {
      if (
        tentativeWrite &&
        error instanceof ConfigWritePostCommitError &&
        error.rollbackStatus !== "restored"
      ) {
        try {
          await assertOwned();
          const row = await readPluginMetadataStateRow("installed-index", {
            path: lease.databasePath,
          });
          await assertOwned();
          retainedPublications.set(error, {
            current: row?.value_json === tentativeWrite.mutation.after.value_json,
          });
        } catch (inspectionError) {
          const failure = new AggregateError(
            [error, inspectionError],
            "Config publication could not be rolled back and its package records could not be inspected.",
            { cause: inspectionError },
          );
          retainedPublications.set(failure, { current: false });
          throw failure;
        }
        throw error;
      }
      await assertOwned();
      const failures: unknown[] = [error];
      const tentative = tentativeWrite;
      if (tentative) {
        try {
          const restored = await restorePersistedInstalledPluginIndexIfCurrent(
            tentative.previous,
            tentative.revision,
            {
              filePath: lease.databasePath,
              lease,
            },
          );
          if (restored) {
            await restoreRetainedManagedNpmInstallMarkers({
              clearedMarkerSnapshots,
              createdMarkerPaths: retainedMarkerPaths,
              assertCurrent: assertOwned,
            });
          }
        } catch (rollbackError) {
          await assertOwned();
          failures.push(rollbackError);
        }
      }
      if (failures.length > 1) {
        throw new AggregateError(
          failures,
          `${String(error)}; Failed to commit plugin install records and could not roll back tentative plugin state`,
          { cause: error },
        );
      }
      throw error;
    } finally {
      if (tentativeWrite && params.sourceSnapshots === undefined) {
        try {
          const { collectInstalledPluginSourceSnapshots } =
            await import("./plugin-source-snapshot-collection.js");
          await collectInstalledPluginSourceSnapshots(
            resolveOpenClawStateDirForDatabasePath(lease.databasePath),
          );
        } catch (error) {
          process.emitWarning(`Plugin source snapshot collection deferred: ${String(error)}`);
        }
      }
    }
  });
}

export async function commitPluginInstallRecordsWithConfig(params: {
  sourceSnapshots?: readonly PluginSourceSnapshotPublication[];
  previousInstallRecords?: Record<string, PluginInstallRecord>;
  nextInstallRecords: Record<string, PluginInstallRecord>;
  nextConfig: OpenClawConfig;
  baseHash?: string;
  writeOptions?: ConfigWriteOptions;
  beforePersistentEffect?: () => void | Promise<void>;
}): Promise<InstalledPluginIndexWriteReceipt & { configWrite: ConfigReplaceResult }> {
  const result = await commitPluginInstallRecordsWithWriter({
    sourceSnapshots: params.sourceSnapshots,
    prepareInstallRecords: async (storeOptions) => ({
      previousInstallRecords:
        params.previousInstallRecords ??
        (await loadInstalledPluginIndexInstallRecords(storeOptions)),
      nextInstallRecords: params.nextInstallRecords,
    }),
    nextConfig: params.nextConfig,
    beforePersistentEffect: params.beforePersistentEffect,
    ...(params.writeOptions ? { writeOptions: params.writeOptions } : {}),
    commit: async (nextConfig, writeOptions) => {
      return await replaceConfigFile({
        nextConfig,
        ...(params.baseHash !== undefined ? { baseHash: params.baseHash } : {}),
        ...(writeOptions ? { writeOptions } : {}),
      });
    },
  });
  return { ...result.indexWrite, configWrite: result.committed };
}

export async function commitPluginInstallRecordsOnly(params: {
  sourceSnapshots?: readonly PluginSourceSnapshotPublication[];
  sourceSnapshotRestorations?: readonly PluginSourceSnapshotIndexChange[];
  previousInstallRecords?: Record<string, PluginInstallRecord>;
  nextInstallRecords: Record<string, PluginInstallRecord>;
  nextConfig: OpenClawConfig;
  verifyConfigFresh?: () => Promise<void>;
  beforePersistentEffect?: () => void | Promise<void>;
}): Promise<InstalledPluginIndexWriteReceipt> {
  const result = await commitPluginInstallRecordsWithWriter({
    sourceSnapshots: params.sourceSnapshots,
    sourceSnapshotRestorations: params.sourceSnapshotRestorations,
    beforePersistentEffect: params.beforePersistentEffect,
    prepareInstallRecords: async (storeOptions) => ({
      previousInstallRecords:
        params.previousInstallRecords ??
        (await loadInstalledPluginIndexInstallRecords(storeOptions)),
      nextInstallRecords: params.nextInstallRecords,
    }),
    nextConfig: params.nextConfig,
    commit: async () => {
      await params.verifyConfigFresh?.();
      return undefined;
    },
  });
  return result.indexWrite;
}

type PluginConfigCommit = ConfigReplaceResult & {
  movedInstallRecords: boolean;
};

async function commitConfigWriteWithPendingPluginInstalls(params: {
  nextConfig: OpenClawConfig;
  sourceConfig?: OpenClawConfig;
  writeOptions?: ConfigWriteOptions;
  commit: ConfigCommit<ConfigReplaceResult>;
}): Promise<PluginConfigCommit> {
  const sourceInstallRecords = params.sourceConfig?.plugins?.installs ?? {};
  const nextPendingConfig = params.sourceConfig
    ? stripPendingPluginInstallRecords(
        params.nextConfig,
        unchangedPendingPluginInstallRecordIds(params.nextConfig, {
          plugins: { installs: sourceInstallRecords },
        }),
      )
    : params.nextConfig;
  if (
    Object.keys(sourceInstallRecords).length === 0 &&
    Object.keys(nextPendingConfig.plugins?.installs ?? {}).length === 0
  ) {
    const committed = await withPluginLifecycleLeaseAsync({}, async (lease) => {
      await assertPluginConfigActivationConsent({ nextConfig: params.nextConfig });
      await lease.assertOwned();
      return await params.commit(
        params.nextConfig,
        copyRuntimeConfigWriteApplication(params.writeOptions, {
          ...params.writeOptions,
          assertConfigPathForWrite: composeConfigWriteAssertions(
            params.writeOptions?.assertConfigPathForWrite,
            lease.assertCurrent,
          ),
          beforeCommit: async () => {
            await params.writeOptions?.beforeCommit?.();
            await lease.assertOwned();
          },
        }),
      );
    });
    return {
      ...committed,
      movedInstallRecords: false,
    };
  }

  const pendingInstallRecords = nextPendingConfig.plugins?.installs ?? {};
  const strippedConfig = withoutPluginInstallRecords(params.nextConfig);
  const result = await commitPluginInstallRecordsWithWriter({
    prepareInstallRecords: async (storeOptions) => {
      const previousInstallRecords = await loadInstalledPluginIndexInstallRecords(storeOptions);
      const nextInstallRecords = copyPluginInstallRecordMap(sourceInstallRecords);
      for (const records of [previousInstallRecords, pendingInstallRecords]) {
        for (const [pluginId, record] of Object.entries(records)) {
          setPluginInstallRecordMapEntry(nextInstallRecords, pluginId, record);
        }
      }
      return {
        previousInstallRecords,
        nextInstallRecords,
      };
    },
    nextConfig: strippedConfig,
    recheckStagedActivation: true,
    ...(params.writeOptions ? { writeOptions: params.writeOptions } : {}),
    commit: params.commit,
  });
  return {
    ...result.committed,
    movedInstallRecords: true,
  };
}

export async function commitConfigWithPendingPluginInstalls(
  params: ConfigReplaceInput & {
    baseHash?: string;
    writeOptions?: ConfigWriteOptions;
  },
): Promise<PluginConfigCommit> {
  return await commitConfigWriteWithPendingPluginInstalls({
    nextConfig: params.sourceConfig ?? params.nextConfig,
    ...(params.writeOptions ? { writeOptions: params.writeOptions } : {}),
    commit: async (nextConfig, writeOptions) => {
      return await replaceConfigFile({
        ...(params.sourceConfig ? { sourceConfig: nextConfig } : { nextConfig }),
        ...(params.baseHash !== undefined ? { baseHash: params.baseHash } : {}),
        ...(writeOptions ? { writeOptions } : {}),
      });
    },
  });
}

export async function transformConfigWithPendingPluginInstalls<T = void>(
  params: Omit<TransformConfigFileWithRetryParams<T>, "commit">,
): Promise<ConfigMutationResult<T>> {
  const commit: ConfigMutationCommit = async ({ nextConfig, snapshot, baseHash, writeOptions }) => {
    const requestedAfterWrite = params.afterWrite ?? params.writeOptions?.afterWrite;
    const committed = await commitConfigWriteWithPendingPluginInstalls({
      nextConfig,
      sourceConfig: snapshot.sourceConfig,
      ...(writeOptions ? { writeOptions: mergeAfterWrite(writeOptions, params.afterWrite) } : {}),
      commit: async (config, commitWriteOptions) => {
        return await replaceConfigFile({
          nextConfig: config,
          snapshot,
          writeOptions: commitWriteOptions ?? {},
          ...(baseHash !== undefined ? { baseHash } : {}),
        });
      },
    });
    const afterWrite = resolveConfigWriteAfterWrite(requestedAfterWrite);
    return {
      config: committed.nextConfig,
      persistedHash: committed.persistedHash,
      persistedSourceConfig: committed.persistedSourceConfig,
      afterWrite,
    };
  };

  return await withPluginLifecycleLeaseAsync({}, async () => {
    return await transformConfigFileWithRetry<T>({
      ...params,
      commit,
    });
  });
}
