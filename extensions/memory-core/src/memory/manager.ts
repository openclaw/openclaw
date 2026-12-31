import type { AcquireConfiguredProviderLocalService } from "openclaw/plugin-sdk/embedding-providers";
import { formatErrorMessage, toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import {
  createSubsystemLogger,
  resolveAgentWorkspaceDir,
  resolveMemorySearchConfig,
  resolveUserPath,
  type OpenClawConfig,
  type ResolvedMemorySearchConfig,
} from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  warnPluginSdkDeprecation,
  type MemoryProviderStatus,
  type MemorySearchManager,
  type MemorySyncParams,
  type MemoryWorkspaceFiles,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { getRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import type { openOpenClawAgentSqliteWorkerStoreV2 } from "openclaw/plugin-sdk/sqlite-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { getMemoryManagerLifecycle, markMemoryIndexingLive } from "./lifecycle.js";
import { runMemoryStatus } from "./manager-cpu-worker-runtime.js";
import { captureMemoryDatabaseWriteOptions } from "./manager-database-admission.js";
import { MemoryIndexDatabase } from "./manager-database-context.js";
import { isMemoryEmbeddingOperationError } from "./manager-embedding-errors.js";
import type { MemoryEmbeddingProviderRequirement } from "./manager-embedding-refusal-ops.js";
import {
  resolveEffectiveMemorySearchSettings,
  resolveMemoryEmbeddingProviderRequirement,
} from "./manager-provider-lifecycle.js";
import { getLocalEmbeddingRuntimeFacts } from "./manager-provider-runtime-facts.js";
import type { MemoryProviderLifecycleState } from "./manager-provider-state.js";
import {
  MemoryManagerRegistry,
  type MemoryManagerProviderFactory,
  normalizeMemoryIndexManagerPurpose,
  resolveMemoryIndexManagerCacheKey,
  type MemoryIndexManagerPurpose,
} from "./manager-registry.js";
import { waitForMemoryReindexLock } from "./manager-reindex-lock.js";
import type { MemoryIndexIdentityState } from "./manager-reindex-state.js";
import * as searchMaintenance from "./manager-search-maintenance.js";
import { MemorySearchOrchestration } from "./manager-search-orchestration.js";
import { collectMemoryStatusSnapshot, resolveStatusProviderInfo } from "./manager-status-state.js";
import type { MemoryEmbeddingBatchConfig } from "./manager-sync-base.js";
import {
  MemoryTargetedSessionSyncQueue,
  hasTargetedSessionSyncParams,
} from "./manager-sync-control.js";
import type { MemorySyncOutcome } from "./manager-sync-outcome.js";
import { MEMORY_WATCHER_NOT_READY_CODE } from "./manager-watch-ops.js";
import type { MemoryCoreRuntimeHost } from "./runtime-host.js";
import { shouldIndexSessions } from "./session-index-readers.js";

const log = createSubsystemLogger("memory");

export class MemoryIndexManager extends MemorySearchOrchestration implements MemorySearchManager {
  private readonly managerRegistry: MemoryManagerRegistry<MemoryIndexManager>;
  protected readonly createProvider: MemoryManagerProviderFactory = (adapter, create) =>
    this.managerRegistry.createProvider(this, adapter, create);
  protected getEmbeddingProbeOwners() {
    return this.managerRegistry.getProbeOwners(this);
  }
  protected get embeddingProbeCache() {
    return this.managerRegistry.embeddingProbeCache;
  }
  protected readonly cacheKey: string;
  get watcherStartupPending(): boolean {
    return this.watcherStartupLifecyclePending;
  }
  get watcherStartupSettled(): Promise<void> {
    return this.memoryWatcherStartupSettled;
  }
  protected readonly purpose: MemoryIndexManagerPurpose;
  protected override readonly acquireLocalService?: AcquireConfiguredProviderLocalService;
  private readonly backgroundRunner?: MemoryCoreRuntimeHost["runInBackgroundContext"];
  protected readonly runInBackgroundContext = <T>(run: () => T): T => {
    if (!this.backgroundRunner) {
      throw new Error("Memory background work requires a plugin lifecycle owner");
    }
    return this.backgroundRunner(run);
  };
  protected override readonly memoryFiles?: MemoryWorkspaceFiles;
  protected readonly cfg: OpenClawConfig;
  protected readonly agentId: string;
  protected readonly workspaceDir: string;
  protected readonly settings: ResolvedMemorySearchConfig;
  protected readonly providerRequirement: MemoryEmbeddingProviderRequirement;
  private closePromise: Promise<void> | null = null;
  private publishedDatabaseReleased = false;
  protected providerUnavailableReason?: string;
  protected override providerLifecycle: MemoryProviderLifecycleState;
  protected batch: MemoryEmbeddingBatchConfig;
  protected publishedDatabase: MemoryIndexDatabase;
  protected readonly cache: { enabled: boolean; maxEntries?: number };
  private syncing: Promise<void> | null = null;
  private syncingMemoryWatchGeneration = 0;
  private readonly sessionSyncQueue = new MemoryTargetedSessionSyncQueue({
    isClosed: () => this.closing || this.closed,
    getSyncing: () => this.syncing,
    sync: (params) => this.syncAdmitted(params, { queuedSessionOwner: true }),
  });
  protected indexIdentityState: MemoryIndexIdentityState;

  static async get(params: {
    memoryFiles?: MemoryWorkspaceFiles;
    cfg: OpenClawConfig;
    agentId: string;
    purpose?: MemoryIndexManagerPurpose;
    inspectSources?: boolean;
    signal?: AbortSignal;
    acquireLocalService?: AcquireConfiguredProviderLocalService;
    runInBackgroundContext?: MemoryCoreRuntimeHost["runInBackgroundContext"];
    maintenanceSource?: MemoryIndexManager;
  }): Promise<MemoryIndexManager | null> {
    params.signal?.throwIfAborted();
    const source = params.maintenanceSource;
    const memoryFiles = source?.memoryFiles ?? params.memoryFiles;
    memoryFiles?.assertCurrent();
    const cfg = source?.cfg ?? params.cfg;
    const agentId = source?.agentId ?? normalizeAgentId(params.agentId);
    const purpose = normalizeMemoryIndexManagerPurpose(params.purpose);
    const managerRegistry = source?.managerRegistry ?? getMemoryIndexManagerRegistry();
    return await managerRegistry.acquire(
      { agentId, purpose },
      {
        acquireTimeoutMs: resolveTimeoutMs("memory.watcher-ready", 5_000, cfg),
        acquireSignal: params.signal,
        acquireTimeoutError: (watcherStartupPending) =>
          watcherStartupPending
            ? Object.assign(
                new Error(
                  "memory search is not ready yet: the previous memory manager is still " +
                    "closing while its workspace watcher starts. Check that the Gateway " +
                    "account can open the configured memory folders (including " +
                    "memory.search.extraPaths), then retry memory search.",
                ),
                { code: MEMORY_WATCHER_NOT_READY_CODE },
              )
            : new Error(
                "memory search is not ready yet: the previous memory manager is still " +
                  "retiring. Retry memory search.",
              ),
        prepare: async () => {
          const settings = source?.settings ?? resolveMemorySearchConfig(cfg, agentId);
          if (!settings) {
            return null;
          }
          const workspaceDir = source?.workspaceDir ?? resolveAgentWorkspaceDir(cfg, agentId);
          const providerRequirement =
            source?.providerRequirement ??
            resolveMemoryEmbeddingProviderRequirement({
              cfg,
              agentId,
              settings,
            });
          const sources = (await shouldIndexSessions(cfg, agentId))
            ? settings.sources
            : settings.searchSources;
          const key = resolveMemoryIndexManagerCacheKey({
            agentId,
            workspaceDir,
            settings: { ...settings, sources },
            providerRequirement,
            purpose,
            acquireLocalService: params.acquireLocalService,
          });
          const databaseOptions = captureMemoryDatabaseWriteOptions(
            agentId,
            settings.store.databasePath,
            source?.publishedDatabase,
          );
          return {
            key,
            create: async () => {
              let manager: MemoryIndexManager | undefined;
              let publishedDatabase: MemoryIndexDatabase | undefined;
              try {
                params.signal?.throwIfAborted();
                if (source && (!source.publishedDatabase.isOpen || purpose !== "maintenance")) {
                  throw new Error("Memory maintenance source connection is unavailable");
                }
                const effectiveSettings = resolveEffectiveMemorySearchSettings(settings);
                publishedDatabase = await MemoryIndexDatabase.openPublished({
                  agentId,
                  writeOptions: databaseOptions,
                  readOnly: purpose === "status",
                  allowExtension: effectiveSettings.store.vector.enabled,
                  maintenanceSource: source?.publishedDatabase,
                  schema: {
                    cacheEnabled: effectiveSettings.cache.enabled,
                    ftsEnabled: effectiveSettings.query.hybrid.enabled,
                    ftsTokenizer: effectiveSettings.store.fts.tokenizer,
                  },
                });
                manager = new MemoryIndexManager({
                  managerRegistry,
                  cacheKey: key,
                  cfg,
                  agentId,
                  workspaceDir,
                  memoryFiles,
                  settings,
                  sources,
                  providerRequirement,
                  purpose,
                  signal: params.signal,
                  acquireLocalService: params.acquireLocalService,
                  runInBackgroundContext: source?.backgroundRunner ?? params.runInBackgroundContext,
                  maintenanceSource: source,
                  databaseOptions,
                  publishedDatabase,
                });
                managerRegistry.track(manager, key);
                if (!publishedDatabase.facts.hasIndexedChunks) {
                  await manager.waitForMemoryWatcherReady(
                    purpose !== "default" ? params.signal : undefined,
                  );
                }
                if (purpose !== "default") {
                  params.signal?.throwIfAborted();
                }
                if (params.inspectSources) {
                  await manager.inspectDiagnosticSourceState();
                }
                if (purpose !== "default") {
                  params.signal?.throwIfAborted();
                }
                memoryFiles?.assertCurrent();
                return manager;
              } catch (error) {
                try {
                  if (manager) {
                    await manager.close();
                  } else if (publishedDatabase) {
                    try {
                      await publishedDatabase.closePublicationWorker();
                    } finally {
                      publishedDatabase.release();
                    }
                  }
                } catch (cleanupError) {
                  throw new AggregateError(
                    [error, cleanupError],
                    "Memory manager preparation cleanup failed",
                    { cause: cleanupError },
                  );
                }
                throw error;
              }
            },
            reuse: ({ closing, closed, publishedDatabase, memoryFiles: files, backgroundRunner }) =>
              !closing &&
              !closed &&
              publishedDatabase.isOpen &&
              files === memoryFiles &&
              backgroundRunner === (source?.backgroundRunner ?? params.runInBackgroundContext),
          };
        },
      },
    );
  }

  private constructor(params: {
    memoryFiles?: MemoryWorkspaceFiles;
    managerRegistry: MemoryManagerRegistry<MemoryIndexManager>;
    cacheKey: string;
    cfg: OpenClawConfig;
    agentId: string;
    workspaceDir: string;
    settings: ResolvedMemorySearchConfig;
    sources: ResolvedMemorySearchConfig["sources"];
    providerRequirement: MemoryEmbeddingProviderRequirement;
    purpose: MemoryIndexManagerPurpose;
    signal?: AbortSignal;
    acquireLocalService?: AcquireConfiguredProviderLocalService;
    runInBackgroundContext?: MemoryCoreRuntimeHost["runInBackgroundContext"];
    maintenanceSource?: MemoryIndexManager;
    databaseOptions: Parameters<typeof openOpenClawAgentSqliteWorkerStoreV2>[0] & { path: string };
    publishedDatabase: MemoryIndexDatabase;
  }) {
    super(
      params.maintenanceSource?.automaticRebuildNotice,
      params.purpose !== "default" ? params.signal : undefined,
    );
    this.managerRegistry = params.managerRegistry;
    const effectiveSettings = resolveEffectiveMemorySearchSettings(params.settings);
    this.cacheKey = params.cacheKey;
    this.acquireLocalService = params.acquireLocalService;
    this.backgroundRunner = params.runInBackgroundContext;
    this.purpose = params.purpose;
    this.cfg = params.cfg;
    this.agentId = params.agentId;
    this.workspaceDir = params.workspaceDir;
    this.memoryFiles = params.memoryFiles;
    this.settings = {
      ...effectiveSettings,
      store: { ...effectiveSettings.store, databasePath: params.databaseOptions.path },
    };
    this.providerRequirement = params.providerRequirement;
    this.providerLifecycle = { mode: "pending", requestedProvider: this.settings.provider };
    const source = params.maintenanceSource;
    const cachedProbe = source?.embeddingProbeCache.get(source.cacheKey);
    if (
      source?.embeddingBootstrapFailure &&
      cachedProbe?.result.ok === false &&
      cachedProbe.expireAtMs > performance.now()
    ) {
      this.embeddingBootstrapFailure = source.embeddingBootstrapFailure;
      this.providerUnavailableReason = source.embeddingBootstrapFailure.reason;
      this.embeddingProbeCache.set(this.cacheKey, cachedProbe);
    }
    for (const memorySource of params.sources) {
      this.sources.add(memorySource);
    }
    this.publishedDatabase = params.publishedDatabase;
    this.providerKey = this.computeProviderKey();
    this.cache = {
      enabled: effectiveSettings.cache.enabled,
      maxEntries: effectiveSettings.cache.maxEntries,
    };
    this.vector.enabled = effectiveSettings.store.vector.enabled;
    this.vector.extensionPath = effectiveSettings.store.vector.extensionPath;
    const meta = this.database.facts.meta;
    if (meta?.vectorDims) {
      this.vector.dims = meta.vectorDims;
    }
    this.indexIdentityState = this.resolveCurrentIndexIdentityState({
      meta,
      providerKeyKnown: false,
    });
    this.indexIdentityDirty =
      this.indexIdentityState.status === "mismatched" ||
      (this.indexIdentityState.status === "missing" && this.sources.has("memory"));
    const transient = this.purpose !== "default";
    const invalidatedSources = new Set(this.database.facts.invalidatedSources);
    this.memorySourceProvenanceRepairPending =
      this.sources.has("memory") && invalidatedSources.has("memory");
    this.dirty =
      (this.sources.has("memory") && (!transient || !meta)) ||
      this.memorySourceProvenanceRepairPending;
    if (this.sources.has("sessions") && invalidatedSources.has("sessions")) {
      this.sessionsDirty = true;
      this.sessionsFullRetryDirty = true;
    }
    this.batch = this.resolveBatchConfig();
    if (!transient) {
      markMemoryIndexingLive(this.agentId);
      this.runInBackgroundContext(() => {
        this.ensureWatcher();
        this.ensureSessionListener();
        void this.runInBackgroundContext(() => this.ensureSessionStartupCatchup()).catch(
          (err: unknown) => {
            log.warn("memory session startup catch-up failed: " + String(err));
          },
        );
      });
    }
  }

  async sync(params?: MemorySyncParams): Promise<void> {
    this.cliSignal?.throwIfAborted();
    if (this.purpose === "status") {
      throw new Error("Memory status managers are read-only");
    }
    if (this.closing || this.closed) {
      return;
    }
    if (!this.publishedDatabase.facts.hasIndexedChunks) {
      this.assertMemoryWatcherReadyForFirstBuild();
    }
    return await this.withManagerOperation(async () => {
      if (params?.reason === "voice-fast-context") {
        if (
          !this.sources.has("sessions") &&
          (await shouldIndexSessions(this.cfg, this.agentId, true))
        ) {
          await this.syncPublishedIndexInBackground({ reason: params.reason });
        }
        return;
      }
      if (hasTargetedSessionSyncParams(params) && this.sessionSyncQueue.hasPending) {
        return await this.sessionSyncQueue.enqueue(params);
      }
      return await this.syncAdmitted(params);
    });
  }

  protected async syncPublishedIndexInBackground(params: { reason: string }): Promise<void> {
    await this.syncing?.catch(() => undefined);
    if (this.reindexProgress) {
      return await this.syncBackground(params);
    }
    await this.syncOutcomes.track(() =>
      searchMaintenance.runMemorySearchMaintenance({
        reason: params.reason,
        owner: this,
        isOwnerClosing: () => this.closing || this.closed,
        syncManager: async (manager, syncParams) => {
          if (syncParams.reason === "voice-fast-context") {
            manager.sources.add("sessions");
            await manager.markSessionStartupCatchupDirtyFiles();
          }
          if (this.fallbackFrom) {
            await manager.withManagerOperation(async () => {
              await manager.ensureProviderInitialized();
              await manager.adoptPublishedFallbackProviderIfMatched();
            });
          }
          await manager.syncBackground(syncParams);
        },
        abortManager: (manager) => manager.beginClosing(),
        takeDirtyGeneration: () => this.takeSearchMaintenanceRequest(),
        restoreDirtyGeneration: (generation) => this.adoptReindexRetryState(generation),
        acquireManager: () =>
          MemoryIndexManager.get({
            cfg: this.cfg,
            agentId: this.agentId,
            purpose: "maintenance",
            acquireLocalService: this.acquireLocalService,
            maintenanceSource: this,
          }),
        onEmbeddingError:
          this.providerRequirement.mode === "optional"
            ? (e) =>
                this.markEmbeddingBootstrapFailure(e, { retainProvider: Boolean(this.provider) })
            : undefined,
      }),
    );
  }

  protected async syncAdmitted(
    params?: MemorySyncParams,
    options?: {
      allowEmbeddingBootstrapFallback?: boolean;
      queuedSessionOwner?: boolean;
      background?: boolean;
    },
  ): Promise<void> {
    this.cliSignal?.throwIfAborted();
    if (this.firstBuildWatcherPending) {
      if (options?.background && params?.reason === "watch") {
        this.deferWatchSyncUntilReady(() => this.syncInBackground(params));
        return;
      }
      this.assertMemoryWatcherReadyForFirstBuild();
    }
    if (this.syncing) {
      if (hasTargetedSessionSyncParams(params)) {
        if (options?.queuedSessionOwner) {
          await this.syncing.catch(() => undefined);
          if (this.closing || this.closed) {
            return;
          }
          return await this.syncAdmitted(params, options);
        }
        return this.sessionSyncQueue.enqueue(params);
      }
      try {
        const joinedWatchGeneration = this.syncingMemoryWatchGeneration;
        await this.joinIndexSync(this.syncing, options?.background);
        if (!this.closing && !this.closed) {
          const nextSync = this.syncing;
          if (nextSync !== null && this.syncingMemoryWatchGeneration > joinedWatchGeneration) {
            return await this.joinIndexSync(nextSync, options?.background);
          }
          if (this.dirty && this.memoryWatchGeneration > joinedWatchGeneration) {
            return await this.syncAdmitted(params, options);
          }
        }
        return;
      } catch (err) {
        this.cliSignal?.throwIfAborted();
        if (
          options?.allowEmbeddingBootstrapFallback &&
          this.providerRequirement.mode === "optional" &&
          (!this.providerInitialized || this.embeddingBootstrapFailure !== undefined)
        ) {
          if (!this.embeddingBootstrapFailure) {
            this.markEmbeddingBootstrapFailure(err);
          }
          return await this.syncAdmitted(params, options);
        }
        throw err;
      }
    }
    this.syncingMemoryWatchGeneration = this.memoryWatchGeneration;
    const run = async () => {
      if ((options?.background || options?.queuedSessionOwner) && this.sources.has("sessions")) {
        const current = getRuntimeConfigSnapshot();
        const inCall = params?.reason === "voice-fast-context";
        if (
          current &&
          current !== this.cfg &&
          !(await shouldIndexSessions(current, this.agentId, inCall))
        ) {
          return;
        }
      }
      this.setSyncBackground(options?.background);
      let outcome: MemorySyncOutcome;
      await this.publishedDatabase.withPublicationGeneration(async () => {
        const hadBootstrapFailure = this.embeddingBootstrapFailure !== undefined;
        let forceFtsOnly =
          this.embeddingBootstrapFailure !== undefined &&
          this.getCachedEmbeddingAvailability()?.ok === false;
        if (!forceFtsOnly) {
          try {
            await this.ensureProviderInitialized();
          } catch (err) {
            this.cliSignal?.throwIfAborted();
            if (this.providerRequirement.mode !== "optional") {
              throw err;
            }
            this.markEmbeddingBootstrapFailure(err);
            forceFtsOnly = true;
          }
          if (hadBootstrapFailure && !this.provider) {
            this.refreshEmbeddingBootstrapFailure(this.embeddingBootstrapFailure!);
            forceFtsOnly = true;
          }
        }

        const runGeneration = async (keywordOnly: boolean) => {
          this.cliSignal?.throwIfAborted();
          const dbPath = resolveUserPath(this.settings.store.databasePath);
          const lock = await waitForMemoryReindexLock(dbPath, { waitForActive: true });
          try {
            this.cliSignal?.throwIfAborted();
            try {
              await this.publishedDatabase.refreshFacts();
            } catch (error) {
              if (params?.force && !hasTargetedSessionSyncParams(params)) {
                this.markFailedFullReindexRetry({
                  memory: this.sources.has("memory"),
                  sessions: this.sources.has("sessions"),
                });
                this.recordFullReindexFailure(this.provider !== null);
              }
              throw error;
            }
            await this.publishedDatabase.closePublicationWorker();
            this.beginSyncProviderGeneration({ forceFtsOnly: keywordOnly });
            try {
              return await this.runSync(params).then(
                async (syncOutcome) => {
                  await this.publishedDatabase.closePublicationWorker();
                  return syncOutcome;
                },
                async (error: unknown) => {
                  const [cleanup] = await Promise.allSettled([
                    this.publishedDatabase.closePublicationWorker(),
                  ]);
                  if (cleanup.status === "rejected") {
                    throw new AggregateError(
                      [error, cleanup.reason],
                      `${String(error)}; Memory sync cleanup failed: ${String(cleanup.reason)}`,
                      { cause: error },
                    );
                  }
                  throw error;
                },
              );
            } finally {
              this.endSyncProviderGeneration();
            }
          } finally {
            await lock.release();
          }
        };
        try {
          outcome = await runGeneration(forceFtsOnly);
        } catch (err) {
          this.cliSignal?.throwIfAborted();
          const canDegrade =
            this.providerRequirement.mode === "optional" && isMemoryEmbeddingOperationError(err);
          if (!canDegrade) {
            throw err;
          }
          const failedProvider = this.provider?.id ?? this.settings.provider;
          this.markEmbeddingBootstrapFailure(err, {
            retainProvider: this.provider !== null,
            provider: failedProvider,
          });
          if (!options?.allowEmbeddingBootstrapFallback && !hadBootstrapFailure) {
            throw err;
          }
          forceFtsOnly = true;
          outcome = await runGeneration(true);
        }

        if (
          hadBootstrapFailure &&
          !forceFtsOnly &&
          this.provider &&
          this.refreshIndexIdentityDirty({ providerKeyKnown: true }).status === "valid" &&
          (await this.confirmEmbeddingBootstrapRecovery())
        ) {
          this.clearEmbeddingBootstrapFailureAfterRecovery();
        }
      });
      return outcome;
    };
    this.syncing = this.syncOutcomes.track(run).finally(() => {
      this.setSyncBackground(false);
      this.syncing = null;
    });
    return this.syncing;
  }

  /** @deprecated Use statusAsync. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  status(): MemoryProviderStatus {
    warnPluginSdkDeprecation({
      family: "memory-status",
      method: "MemorySearchManager.status",
      replacement: "MemorySearchManager.statusAsync",
    });
    if (this.closing || this.closed) {
      throw new Error("Memory index manager is closed");
    }
    if (this.database.admission?.engine === "postgres") {
      return this.publishedStatus();
    }
    return this.withPublishedDatabase(() =>
      this.publishedStatus(
        collectMemoryStatusSnapshot(
          this.database.hasIndex ? this.db : undefined,
          resolveUserPath(this.settings.store.databasePath),
          this.statusQuery(),
        ),
      ),
    );
  }

  statusAsync(options?: { includeCounts?: boolean }): Promise<MemoryProviderStatus> {
    return this.withManagerOperation(async () => {
      if (options?.includeCounts === false) {
        return this.publishedStatus();
      }
      const { agentId, path: databasePath } = this.publishedDatabase.writeOptions ?? {};
      if (!agentId || !databasePath) {
        throw new Error("Memory status requires its captured database target");
      }
      const snapshot = await runMemoryStatus({ agentId, databasePath }, this.statusQuery());
      return this.publishedStatus(await this.withStatusRefusalIdentity(snapshot));
    });
  }

  private statusQuery() {
    return {
      sources: Array.from(this.sources),
      cacheEnabled: this.cache.enabled,
      includeStorage: this.sourceInspections.size > 0,
    };
  }

  private publishedStatus(
    snapshot?: ReturnType<typeof collectMemoryStatusSnapshot>,
  ): MemoryProviderStatus {
    const aggregateState = snapshot?.aggregate;
    const refusal = this.projectStatusEmbeddingRefusal(snapshot?.embeddingRefusal);
    const keywordOnly = Boolean(this.embeddingBootstrapFailure || (refusal && !this.provider));
    if (keywordOnly) {
      this.refreshKeywordFallbackIndexIdentity();
    } else {
      this.refreshIndexIdentityDirty({
        providerKeyKnown: this.providerInitialized,
      });
    }
    const providerInfo = resolveStatusProviderInfo({
      provider: keywordOnly ? null : this.provider,
      providerInitialized: keywordOnly ? true : this.providerInitialized,
      requestedProvider: this.settings.provider,
      resolveConfiguredModel: () =>
        this.resolveConfiguredIndexIdentity()?.provider.model || this.settings.model,
    });
    const activeSemanticProbe = this.provider ? this.vector.semanticAvailable : undefined;
    const semanticAvailable = providerInfo.searchMode === "fts-only" ? false : activeSemanticProbe;
    return {
      backend: "builtin",
      files: aggregateState?.files,
      chunks: aggregateState?.chunks,
      dirty:
        this.dirty ||
        this.sessionsDirty ||
        this.indexIdentityDirty ||
        this.sessionBackgroundIndexing ||
        this.syncing !== null ||
        this.activeBackgroundCleanup.size > 0,
      lastSyncError: this.syncOutcomes.lastError,
      workspaceDir: this.workspaceDir,
      dbPath: this.settings.store.databasePath,
      storage: snapshot?.storage,
      provider: providerInfo.provider,
      model: providerInfo.model,
      requestedProvider: this.settings.provider,
      sources: Array.from(this.sources),
      extraPaths: this.settings.extraPaths,
      sourceCounts: aggregateState?.sourceCounts.map((entry) =>
        Object.assign(entry, this.sourceInspections.get(entry.source) ?? {}),
      ),
      cache: this.cache.enabled
        ? {
            enabled: true,
            entries: snapshot?.cacheEntries,
            maxEntries: this.cache.maxEntries,
          }
        : { enabled: false, maxEntries: this.cache.maxEntries },
      fts: {
        enabled: this.fts.enabled,
        available: this.fts.available,
        error: this.fts.loadError,
      },
      fallback: this.fallbackReason
        ? { from: this.fallbackFrom ?? "local", reason: this.fallbackReason }
        : undefined,
      vector: {
        enabled: this.vector.enabled,
        index: this.database.facts.vectorState,
        storeAvailable: this.vector.available ?? undefined,
        semanticAvailable,
        available: semanticAvailable,
        extensionPath: this.vector.extensionPath,
        loadError: this.vector.loadError,
        dims: this.vector.dims,
      },
      batch: {
        ...this.batch,
        failures: this.batchFailure.count,
        limit: this.batchFailureLimit,
        lastError: this.batchFailure.lastError,
        lastProvider: this.batchFailure.lastProvider,
      },
      custom: {
        watcher: this.memoryWatcherHealth,
        llamaCppRuntime: getLocalEmbeddingRuntimeFacts(this.provider),
        searchMode: providerInfo.searchMode,
        providerState: this.providerLifecycle,
        providerUnavailableReason: this.providerUnavailableReason,
        indexIdentity: this.indexIdentityState,
        automaticRebuildNotice: this.automaticRebuildNotice,
        embeddingRefusal: refusal,
      },
    };
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closePromise = this.withPublishedDatabase(() =>
      this.publishedDatabaseReleased ? this.retryFailedClose() : this.closeOnce(),
    );
    const endStopGrace = this.stopSyncWithGateway(this.managerRegistry.gatewaySignal);
    try {
      await this.closePromise;
      this.managerRegistry.deleteIfCurrent(this.cacheKey, this);
    } catch (err) {
      this.closePromise = null;
      throw err;
    } finally {
      endStopGrace();
    }
  }

  private async retryFailedClose(): Promise<void> {
    const errors: unknown[] = [];
    await this.closeWatchResources().catch((error: unknown) => errors.push(error));
    await this.discardReindex().catch((error: unknown) => errors.push(error));
    const retirementErrors = await this.drainPendingProviderRetirements();
    if (this.providersPendingRetirement.size > 0) {
      errors.push(toErrorObject(retirementErrors.at(-1), "Embedding provider retirement failed"));
    }
    if (!this.publishedDatabaseReleased) {
      try {
        await this.publishedDatabase.closePublicationWorker();
        this.publishedDatabase.release();
        this.publishedDatabaseReleased = true;
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "Memory manager cleanup failed");
    }
  }

  private async closeOnce(): Promise<void> {
    this.beginClosing();
    searchMaintenance.abortMemorySearchMaintenance(this);
    this.sessionSyncQueue.clear();
    await this.awaitManagerIdle();
    this.closed = true;
    const pendingProviderInit = this.providerInitPromise;
    const pendingFallbackInit = this.fallbackProviderInitPromise;
    const reportPendingWorkError = (err: unknown) => {
      log.warn(`memory close: pending manager work failed: ${formatErrorMessage(err)}`);
    };
    await pendingProviderInit?.catch(reportPendingWorkError);
    await pendingFallbackInit?.catch(reportPendingWorkError);
    await this.syncing?.catch(reportPendingWorkError);
    await this.retryFailedClose();
  }
}

const managerRegistryStore = createPluginRuntimeStore<MemoryManagerRegistry<MemoryIndexManager>>({
  key: "memory-core:manager-registry",
  errorMessage: "Memory manager registry is not initialized",
});

export function getMemoryIndexManagerRegistry(): MemoryManagerRegistry<MemoryIndexManager> {
  let registry = managerRegistryStore.tryGetRuntime();
  if (!registry) {
    registry = new MemoryManagerRegistry(getMemoryManagerLifecycle());
    managerRegistryStore.setRuntime(registry);
  }
  return registry;
}
