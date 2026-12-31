import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { classifyMemoryMultimodalPath } from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import {
  createSubsystemLogger,
  resolveAgentDir,
  type ResolvedMemorySearchConfig,
} from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import type { SessionTranscriptCorpusEntry } from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import {
  formatMemoryIndexRebuildGuidance,
  normalizeExtraMemoryPathEntries,
  type MemorySyncParams,
  type MemorySyncProgressUpdate,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { resolveActiveMemoryRecallSources } from "./active-memory-session-sources.js";
import { createEmbeddingProvider, type EmbeddingProviderResult } from "./embeddings.js";
import { isMemoryEmbeddingOperationError } from "./manager-embedding-errors.js";
import {
  resolveMemoryProviderLifecycle,
  resolveFallbackCurrentProviderId,
  resolveMemoryFallbackProviderRequest,
  resolveMemoryPrimaryProviderRequest,
} from "./manager-provider-state.js";
import type { MemoryManagerProviderFactory } from "./manager-registry.js";
import { MemoryManagerReindexOps } from "./manager-reindex-ops.js";
import {
  canRepairIndexConfiguration,
  canUpgradeMemoryIndexProviderKey,
  isScopeOnlyMismatch,
  resolveConfiguredSourcesForMeta,
  resolveMemoryIndexIdentityState,
} from "./manager-reindex-state.js";
import type { MemoryEmbeddingBatchConfig, MemorySyncProgressState } from "./manager-sync-base.js";
import { hasTargetedSessionSyncParams } from "./manager-sync-control.js";
import { MEMORY_SYNC_DEFERRED, type MemorySyncOutcome } from "./manager-sync-outcome.js";

const log = createSubsystemLogger("memory");

export abstract class MemoryManagerSyncOps extends MemoryManagerReindexOps {
  protected readonly automaticRebuildNotice: { sequence: number; warning: string };
  private cacheRetireSince?: number;
  protected constructor(notice?: { sequence: number; warning: string }, cliSignal?: AbortSignal) {
    super(cliSignal);
    this.automaticRebuildNotice = notice ?? { sequence: 0, warning: "" };
  }

  protected recordAutomaticRebuild(): void {
    this.automaticRebuildNotice.sequence += 1;
    this.automaticRebuildNotice.warning = `Automatic memory index repair was requested. To rebuild manually, run: ${formatMemoryIndexRebuildGuidance({ requestedProvider: this.settings.provider }, this.agentId)}`;
  }

  protected takeSearchMaintenanceRequest() {
    const generation = this.takeReindexRetryStateForMaintenance();
    if (generation.memoryFullRetryDirty || generation.sessionsFullRetryDirty) {
      this.recordAutomaticRebuild();
    }
    return generation;
  }

  protected abstract readonly createProvider: MemoryManagerProviderFactory;
  protected fallbackProviderInitPromise: Promise<boolean> | null = null;
  protected providerInitialized = false;

  protected abstract beginSyncProviderGeneration(options?: { forceFtsOnly?: boolean }): void;
  protected abstract endSyncProviderGeneration(): void;

  protected override shouldDeferSourceWideBatch(): boolean {
    const generation = this.syncProviderGeneration;
    const provider = generation ? generation.provider : this.provider;
    const providerRuntime = generation
      ? generation.kind === "semantic"
        ? generation.runtime
        : undefined
      : this.providerRuntime;
    return Boolean(
      this.batch.enabled &&
      provider &&
      providerRuntime?.batchEmbed &&
      providerRuntime.sourceWideBatchEmbed === true,
    );
  }

  protected abstract retireCurrentProvider(): Promise<void>;

  private mediaFallbackOrigin?: ResolvedMemorySearchConfig["multimodal"];

  protected get configuredSettings() {
    return this.mediaFallbackOrigin
      ? { ...this.settings, multimodal: this.mediaFallbackOrigin }
      : this.settings;
  }

  protected applyProviderResult(result: EmbeddingProviderResult): void {
    if (result.skippedMedia?.length) {
      const { multimodal } = this.configuredSettings;
      this.mediaFallbackOrigin = multimodal;
      this.settings.multimodal = {
        ...multimodal,
        modalities: [],
        skippedModalities: [...(multimodal.skippedModalities ?? []), ...result.skippedMedia],
      };
    } else if (this.mediaFallbackOrigin) {
      this.settings.multimodal = this.mediaFallbackOrigin;
      this.mediaFallbackOrigin = undefined;
    }
    this.provider = result.provider;
    this.fallbackFrom = result.fallbackFrom;
    this.fallbackReason = result.fallbackReason;
    this.providerUnavailableReason = result.providerUnavailableReason;
    this.providerLifecycle = resolveMemoryProviderLifecycle(result);
    this.providerRuntime = result.runtime;
    this.providerInitialized = true;
    this.providerKey = this.computeProviderKey();
    this.batch = this.resolveBatchConfig();
  }

  protected createConfiguredEmbeddingProvider(
    request = resolveMemoryPrimaryProviderRequest({ settings: this.configuredSettings }),
    createProvider = this.createProvider,
  ) {
    return createEmbeddingProvider({
      createProvider,
      allowPartialMedia: this.settings.allowPartialMedia,
      ...(this.cliSignal ? { signal: this.cliSignal } : {}),
      config: this.cfg,
      agentDir: resolveAgentDir(this.cfg, this.agentId),
      ...(this.acquireLocalService ? { acquireLocalService: this.acquireLocalService } : {}),
      ...request,
    });
  }

  protected resolveConfiguredFallbackProvider() {
    const currentProviderId = resolveFallbackCurrentProviderId({
      provider: this.provider,
      lifecycle: this.providerLifecycle,
    });
    const fallbackRequest = resolveMemoryFallbackProviderRequest({
      cfg: this.cfg,
      settings: this.settings,
      currentProviderId,
    });
    return { currentProviderId, fallbackRequest };
  }

  private createSyncProgress(
    onProgress: (update: MemorySyncProgressUpdate) => void,
  ): MemorySyncProgressState {
    const state: MemorySyncProgressState = {
      completed: 0,
      total: 0,
      label: undefined,
      report: (update) => {
        if (update.label) {
          state.label = update.label;
        }
        const label =
          update.total > 0 && state.label
            ? `${state.label} ${update.completed}/${update.total}`
            : state.label;
        onProgress({
          completed: update.completed,
          total: update.total,
          label,
        });
      },
    };
    return state;
  }

  private assertFtsOnlySyncAllowed(): void {
    const provider = this.syncProviderGeneration
      ? this.syncProviderGeneration.provider
      : this.provider;
    if (provider) {
      return;
    }
    this.assertRequiredProviderAvailable("sync");
    const existingMeta = this.database.facts.meta;
    if (
      !existingMeta ||
      existingMeta.model === "fts-only" ||
      !this.settings.provider ||
      this.settings.provider === "none"
    ) {
      return;
    }
    const providerFailure = this.providerUnavailableReason;
    this.resetProviderInitializationForRetry();
    throw new Error(
      `Memory sync aborted: embedding provider "${this.settings.provider}" is configured but unavailable. ` +
        `Refusing to run sync in fts-only fallback mode to protect existing vector index (current model: ${existingMeta.model}).` +
        (providerFailure ? ` Provider failure: ${providerFailure}` : ""),
    );
  }

  private matchesTextScope(scopeHash: string): boolean {
    const { multimodal, extraPaths } = this.settings;
    const matches = (paths: typeof extraPaths) =>
      [false, true].some(
        (enabled) =>
          scopeHash ===
          this.resolveConfiguredMemoryScopeHash(
            { enabled, modalities: [], maxFileBytes: multimodal.maxFileBytes },
            paths,
          ),
      );
    if (matches(extraPaths)) {
      return true;
    }
    const allMedia: typeof multimodal = { ...multimodal, modalities: ["image", "audio"] };
    const isMediaOnly = (entry: (typeof extraPaths)[number]) => {
      if (typeof entry === "string" || !entry.pattern) {
        return false;
      }
      const [root] = normalizeExtraMemoryPathEntries(this.workspaceDir, [entry]);
      if (!root || /\.md$/iu.test(root.path)) {
        return false;
      }
      const match = /^(?:\*\*\/)?\*\.(?:([a-z0-9]+)|\{([a-z0-9]+(?:,[a-z0-9]+)+)\})$/iu.exec(
        entry.pattern,
      );
      const suffixes = match?.[1] ?? match?.[2];
      return suffixes
        ?.split(",")
        .every((ext) => classifyMemoryMultimodalPath(`file.${ext}`, allMedia));
    };
    const previous = extraPaths.filter((entry) => !isMediaOnly(entry));
    const removed = extraPaths.length - previous.length;
    if (removed === 0) {
      return false;
    }
    if (matches(previous)) {
      return true;
    }
    const last = extraPaths.at(-1);
    return (
      removed > 1 &&
      last !== undefined &&
      isMediaOnly(last) === true &&
      matches(extraPaths.slice(0, -1))
    );
  }

  protected async runSync(params?: MemorySyncParams): Promise<MemorySyncOutcome> {
    this.cliSignal?.throwIfAborted();
    const hasTargetSessionRequest = hasTargetedSessionSyncParams(params);
    let needsFullReindex = Boolean(params?.force && !hasTargetSessionRequest);
    const isSearchBootstrap = params?.reason === "search-bootstrap";
    const syncProvider = this.syncProviderGeneration
      ? this.syncProviderGeneration.provider
      : this.provider;
    const progress = params?.progress ? this.createSyncProgress(params.progress) : undefined;
    let hasTargetArchiveFiles = hasTargetSessionRequest;
    let recoveringSessionFullRetry = false;
    const sessionsPaused =
      !this.sources.has("sessions") && this.settings.sources.includes("sessions");
    let syncingSources = false;
    const cacheWrittenSince = this.cacheRetireSince ?? Date.now();
    let memoryPublished = false;
    try {
      if (await this.resumeReindex(params)) {
        needsFullReindex = true;
        hasTargetArchiveFiles = false;
        syncingSources = true;
        await this.runInPlaceReindex(progress);
        return;
      }
      if (!needsFullReindex && this.sources.has("sessions")) {
        const excluded = await resolveActiveMemoryRecallSources({
          rows: await this.database.readSourceState({ source: "sessions" }),
          cfg: this.cfg,
          agentId: this.agentId,
        });
        for (const row of excluded) {
          await this.deleteIndexedFile(row.path, "sessions", row.hash);
        }
      } else if (!this.sources.has("sessions") && params?.reason === "reconcile") {
        const rows = await this.database.readSourceState({ source: "sessions" });
        if (rows.length > 0) {
          const entries = await this.listSessionCorpusEntries();
          const retained = new Set(entries.map((entry) => this.sessionPathForCorpusEntry(entry)));
          if (this.database.facts.hasVectorTable) {
            await this.ensureVectorReady();
          }
          await this.deleteStaleSourceFiles("sessions", rows, retained);
        }
      }
      this.assertFtsOnlySyncAllowed();

      if (progress) {
        progress.report({
          completed: progress.completed,
          total: progress.total,
          label: "Loading vector extension…",
        });
      }
      const vectorReady = syncProvider ? await this.ensureVectorReady() : false;
      this.cliSignal?.throwIfAborted();
      const meta = this.database.facts.meta;
      if (this.database.ensuredVectorDimensions !== meta?.vectorDims) {
        this.database.ensuredVectorDimensions = undefined;
      }
      const targetSessionSync = hasTargetSessionRequest
        ? await this.resolveTargetSessionSyncPlan({
            sessions: params?.sessions,
            archiveFiles: params?.archiveFiles,
          })
        : null;
      const targetArchiveFiles = targetSessionSync?.targetArchiveFiles ?? null;
      hasTargetArchiveFiles = targetArchiveFiles !== null;
      if (
        (params?.reason === "cli" || params?.reason === "cli-search") &&
        !params.force &&
        !hasTargetArchiveFiles
      ) {
        await this.markSessionStartupCatchupDirtyFiles();
      }
      const syncProviderKey = this.syncProviderGeneration
        ? this.syncProviderGeneration.providerKey
        : this.providerKey;
      const syncProviderIdentities =
        this.syncProviderGeneration?.identities ?? this.resolveProviderIndexIdentities();
      const hasIndexedChunks = this.database.facts.hasIndexedChunks;
      const identityParams = {
        meta,
        provider: syncProvider,
        providerKey: syncProviderKey ?? undefined,
        providerAliases: syncProviderIdentities.slice(1),
        providerRebuildFrom: this.syncProviderGeneration
          ? this.syncProviderGeneration.kind === "semantic"
            ? this.syncProviderGeneration.runtime?.indexRebuildFrom
            : undefined
          : this.providerRuntime?.indexRebuildFrom,
        documentPrefix: this.settings.inputFormat?.document,
        configuredSources: resolveConfiguredSourcesForMeta(this.settings.sources),
        configuredScopeHash: this.resolveConfiguredMemoryScopeHash(),
        chunkTokens: this.settings.chunking.tokens,
        chunkOverlap: this.settings.chunking.overlap,
        vectorReady,
        hasIndexedChunks,
        hasIndexedSessions: this.database.facts.hasIndexedSessions,
        ftsTokenizer: this.settings.store.fts.tokenizer,
      };
      let indexIdentity = resolveMemoryIndexIdentityState(identityParams);
      const media =
        this.syncProviderGeneration?.kind === "semantic"
          ? this.syncProviderGeneration.runtime?.inlineMedia
          : undefined;
      if (
        indexIdentity.status === "mismatched" &&
        indexIdentity.code === "scope" &&
        media?.preservesTextEmbeddings === true &&
        this.settings.multimodal.enabled &&
        this.settings.multimodal.modalities.length > 0 &&
        this.sources.has("memory") &&
        !params?.force &&
        !hasTargetSessionRequest &&
        !this.memoryFullRetryDirty &&
        !this.sessionsFullRetryDirty &&
        hasIndexedChunks &&
        meta?.providerKey &&
        meta.providerKey === syncProviderKey &&
        meta.model === syncProvider?.model &&
        meta.scopeHash &&
        this.matchesTextScope(meta.scopeHash) &&
        resolveMemoryIndexIdentityState({
          ...identityParams,
          configuredScopeHash: meta.scopeHash,
        }).status === "valid"
      ) {
        const database = this.database;
        const expanded = await database.updateIndexStructure(
          {
            type: "index.expandMediaScope",
            input: { meta, scopeHash: identityParams.configuredScopeHash },
          },
          () => this.assertDatabaseMutationCurrent(database),
        );
        if (!expanded) {
          return MEMORY_SYNC_DEFERRED;
        }
        this.dirty = true;
        indexIdentity = { status: "valid" };
      }
      if (
        meta &&
        syncProviderKey &&
        canUpgradeMemoryIndexProviderKey(indexIdentity, meta, syncProviderIdentities)
      ) {
        const database = this.database;
        const upgraded = await database.updateIndexStructure(
          { type: "index.upgradeProviderKey", input: { meta, providerKey: syncProviderKey } },
          () => this.assertDatabaseMutationCurrent(database),
        );
        if (!upgraded) {
          return MEMORY_SYNC_DEFERRED;
        }
      }
      if (hasTargetSessionRequest && !hasTargetArchiveFiles) {
        return;
      }
      if (
        indexIdentity.status === "mismatched" &&
        indexIdentity.owner === "openclaw" &&
        indexIdentity.versionOrder === "newer" &&
        params?.reason !== "cli"
      ) {
        needsFullReindex = true;
        return;
      }
      const needsInitialIndex = indexIdentity.status !== "valid" && !hasIndexedChunks;
      const needsFtsOnlyClassification =
        indexIdentity.status === "missing" &&
        hasIndexedChunks &&
        syncProvider === null &&
        Boolean(this.settings.provider) &&
        this.settings.provider !== "none";
      const hasOnlyFtsChunks = needsFtsOnlyClassification && !this.database.facts.hasSemanticChunks;
      const canRebuildMissingIdentity =
        syncProvider !== null ||
        !this.settings.provider ||
        this.settings.provider === "none" ||
        hasOnlyFtsChunks;
      const needsMissingIdentityReindex =
        indexIdentity.status === "missing" && !hasTargetArchiveFiles && canRebuildMissingIdentity;
      const needsExplicitIdentityReindex =
        params?.reason === "cli" && indexIdentity.status !== "valid" && !hasTargetArchiveFiles;
      const needsRuntimeVersionReindex =
        indexIdentity.status === "mismatched" &&
        indexIdentity.owner === "openclaw" &&
        !hasTargetArchiveFiles;
      const needsConfigurationReindex =
        !hasTargetArchiveFiles && canRepairIndexConfiguration(indexIdentity, meta);
      const canRunRetryFullReindex =
        indexIdentity.status !== "missing" || needsInitialIndex || canRebuildMissingIdentity;
      const retryFullReindexRequested = this.memoryFullRetryDirty || this.sessionsFullRetryDirty;
      const fullRetryRemainsAfterTargetSync = hasTargetArchiveFiles && retryFullReindexRequested;
      const retryFullReindexBackedOff =
        retryFullReindexRequested &&
        (!params?.force || params.reason === "embedding-bootstrap-recovery") &&
        !(this.fullReindexRetryBackoff.failedWithEmbeddings && !syncProvider) &&
        performance.now() < this.fullReindexRetryBackoff.retryAt;
      const deferAutomaticFullReindex = retryFullReindexBackedOff && !needsExplicitIdentityReindex;
      if (deferAutomaticFullReindex && !hasTargetArchiveFiles) {
        this.requestSessionIndexRetry();
        return MEMORY_SYNC_DEFERRED;
      }
      needsFullReindex =
        (params?.force && !hasTargetArchiveFiles) ||
        needsExplicitIdentityReindex ||
        (!deferAutomaticFullReindex &&
          (needsInitialIndex ||
            needsMissingIdentityReindex ||
            needsRuntimeVersionReindex ||
            needsConfigurationReindex)) ||
        (!hasTargetArchiveFiles &&
          !deferAutomaticFullReindex &&
          ((this.memoryFullRetryDirty && canRunRetryFullReindex) ||
            (this.sessionsFullRetryDirty &&
              indexIdentity.status !== "valid" &&
              canRunRetryFullReindex)));
      const needsFullSessionReindex =
        needsFullReindex ||
        (this.sessionsFullRetryDirty && !hasTargetArchiveFiles && !deferAutomaticFullReindex) ||
        isSearchBootstrap;
      if (indexIdentity.status !== "valid" && !needsFullReindex) {
        this.dirty = true;
        const sessionsDirty = this.markTargetArchiveFilesDirty(targetArchiveFiles);
        if (sessionsDirty) {
          this.sessionsDirty = true;
        }
        return fullRetryRemainsAfterTargetSync ? MEMORY_SYNC_DEFERRED : undefined;
      }
      if (!needsFullSessionReindex) {
        if (this.sources.has("sessions") && targetArchiveFiles) {
          this.sessionsDirty = this.markTargetArchiveFilesDirty(targetArchiveFiles);
        }
        if (
          await this.syncTargetedSessions(
            targetArchiveFiles,
            targetSessionSync?.corpusEntries,
            progress,
          )
        ) {
          return fullRetryRemainsAfterTargetSync ? MEMORY_SYNC_DEFERRED : undefined;
        }
      }
      syncingSources = true;
      if (needsFullReindex) {
        if (params?.reason !== "cli") {
          this.recordAutomaticRebuild();
        }
        const preserveSessions =
          sessionsPaused &&
          (indexIdentity.status === "valid" || isScopeOnlyMismatch(indexIdentity));
        await this.runInPlaceReindex(progress, preserveSessions);
        return;
      }

      const shouldSyncMemory =
        this.sources.has("memory") && (this.dirty || isSearchBootstrap || params?.reason === "cli");
      const shouldSyncSessions = this.shouldSyncSessions(params, needsFullSessionReindex);
      recoveringSessionFullRetry = this.sessionsFullRetryDirty && shouldSyncSessions;

      await this.executeSourceSync({
        shouldSyncMemory,
        shouldSyncSessions,
        needsFullReindex,
        needsFullSessionReindex,
        targetArchiveFiles: targetArchiveFiles ? Array.from(targetArchiveFiles) : undefined,
        progress: progress ?? undefined,
      });
      memoryPublished = shouldSyncMemory;
      if (recoveringSessionFullRetry && !this.memoryFullRetryDirty) {
        this.clearFullReindexRetryBackoff();
      }
    } catch (err) {
      const changed = syncProvider?.weightsChanged;
      if (
        changed?.aborted &&
        err === changed.reason &&
        params?.reason !== "cli" &&
        !params?.force
      ) {
        return MEMORY_SYNC_DEFERRED;
      }
      if (!syncingSources) {
        throw err;
      }
      this.dirty ||= this.sources.has("memory");
      if (recoveringSessionFullRetry && !this.memoryFullRetryDirty) {
        this.markFailedFullReindexRetry({ memory: false, sessions: true });
        this.recordFullReindexFailure(syncProvider !== null);
      }
      const reason = formatErrorMessage(err);
      const shouldFallback = isMemoryEmbeddingOperationError(err);
      if (shouldFallback) {
        this.endSyncProviderGeneration();
        if (
          sessionsPaused &&
          this.settings.fallback !== "none" &&
          (await this.database.readSourceState({ source: "sessions" })).length > 0
        ) {
          throw err;
        }
      }
      const activated = shouldFallback && (await this.activateFallbackProvider(reason));
      if (activated) {
        if (
          (needsFullReindex || isSearchBootstrap || params?.reason === "cli") &&
          !hasTargetArchiveFiles
        ) {
          needsFullReindex = true;
          this.beginSyncProviderGeneration();
          await this.runInPlaceReindex(progress);
        } else {
          this.requestSessionIndexRetry(true);
        }
        return;
      }
      if (!this.provider && this.fts.enabled && isMemoryEmbeddingOperationError(err)) {
        this.requestSessionIndexRetry();
        this.syncOutcomes.recordFailure(err);
        log.warn(`memory embeddings unavailable; leaving memory index dirty: ${reason}`);
        return;
      }
      throw err;
    } finally {
      if (!needsFullReindex) {
        if (memoryPublished && !this.dirty && !this.memoryFullRetryDirty) {
          this.cacheRetireSince = undefined;
          await this.retirePublishedEmbeddingCacheRows({ writtenSince: cacheWrittenSince });
        } else {
          this.cacheRetireSince = cacheWrittenSince;
        }
        await this.pruneEmbeddingCacheIfNeeded();
      }
    }
  }

  protected markTargetArchiveFilesDirty(targetArchiveFiles?: Iterable<string> | null): boolean {
    for (const file of targetArchiveFiles ?? []) {
      this.sessionsDirtyFiles.add(file);
    }
    return this.sessionsDirtyFiles.size > 0;
  }

  protected async syncTargetedSessions(
    targetArchiveFiles: Set<string> | null,
    corpusEntries?: readonly SessionTranscriptCorpusEntry[],
    progress?: MemorySyncProgressState,
  ): Promise<boolean> {
    if (!this.sources.has("sessions") || !targetArchiveFiles) {
      return false;
    }
    const { sessionsDirtyFiles, sessionsFullRetryDirty, sessionsReconcileDirty } = this;
    let failure: { error: unknown } | undefined;
    try {
      await this.syncArchiveFiles({
        needsFullReindex: false,
        targetArchiveFiles: Array.from(targetArchiveFiles),
        progress,
        corpusEntries,
      });
      for (const file of targetArchiveFiles) {
        sessionsDirtyFiles.delete(file);
      }
    } catch (error) {
      const reason = formatErrorMessage(error);
      const shouldFallback = isMemoryEmbeddingOperationError(error);
      if (shouldFallback) {
        this.endSyncProviderGeneration();
      }
      if (!shouldFallback || !(await this.activateFallbackProvider(reason))) {
        throw error;
      }
      for (const file of targetArchiveFiles) {
        sessionsDirtyFiles.add(file);
      }
      failure = { error };
    }
    this.sessionsDirty =
      sessionsFullRetryDirty || sessionsReconcileDirty || sessionsDirtyFiles.size > 0;
    if (failure) {
      this.requestSessionIndexRetry(true);
      this.syncOutcomes.recordFailure(failure.error);
    }
    return true;
  }

  protected resolveBatchConfig(): MemoryEmbeddingBatchConfig {
    const batch = this.settings.remote?.batch;
    const enabled = Boolean(batch?.enabled && this.provider && this.providerRuntime?.batchEmbed);
    return {
      enabled,
      wait: batch?.wait ?? true,
      concurrency: Math.max(1, batch?.concurrency ?? 2),
      pollIntervalMs: batch?.pollIntervalMs ?? 2000,
      timeoutMs: resolveTimerTimeoutMs((batch?.timeoutMinutes ?? 60) * 60 * 1000, 60 * 60_000),
    };
  }

  protected async activateFallbackProvider(reason: string): Promise<boolean> {
    this.cliSignal?.throwIfAborted();
    if (this.closed) {
      return false;
    }
    const pending = this.fallbackProviderInitPromise;
    if (pending) {
      return await pending;
    }
    const activation = this.activateFallbackProviderOnce(reason);
    this.fallbackProviderInitPromise = activation;
    try {
      return await activation;
    } finally {
      if (this.fallbackProviderInitPromise === activation) {
        this.fallbackProviderInitPromise = null;
      }
    }
  }

  private async activateFallbackProviderOnce(reason: string): Promise<boolean> {
    const { currentProviderId, fallbackRequest } = this.resolveConfiguredFallbackProvider();
    if (!fallbackRequest || !currentProviderId) {
      return false;
    }
    if (this.fallbackFrom) {
      return false;
    }

    this.providerLifecycle = {
      mode: "degraded",
      providerId: currentProviderId,
      reason,
    };
    await this.retireCurrentProvider();
    if (this.closed) {
      return false;
    }

    let fallbackResult;
    try {
      fallbackResult = await this.createConfiguredEmbeddingProvider(fallbackRequest);
    } catch (err) {
      this.resetProviderInitializationForRetry();
      throw err;
    }
    if (!fallbackResult.provider) {
      this.resetProviderInitializationForRetry();
      return false;
    }

    this.applyProviderResult({
      ...fallbackResult,
      requestedProvider: currentProviderId,
      fallbackFrom: currentProviderId,
      fallbackReason: reason,
      providerUnavailableReason: undefined,
    });
    log.warn(`memory embeddings: switched to fallback provider (${fallbackRequest.provider})`, {
      reason,
    });
    return true;
  }
}
