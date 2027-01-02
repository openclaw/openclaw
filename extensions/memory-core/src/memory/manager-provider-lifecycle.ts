import { resolveAgentConfig } from "openclaw/plugin-sdk/agent-scope-runtime";
import { getAsyncWorkSignal } from "openclaw/plugin-sdk/concurrency-runtime";
import {
  formatErrorMessage,
  readErrorName,
  toErrorObject,
} from "openclaw/plugin-sdk/error-runtime";
import { listRegisteredMemoryEmbeddingProviderAdapters } from "openclaw/plugin-sdk/memory-core-host-embedding-registry";
import type {
  MemoryEmbeddingProvider,
  MemoryEmbeddingProviderAdapter,
} from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import {
  createSubsystemLogger,
  resolveUserPath,
  type OpenClawConfig,
  type ResolvedMemorySearchConfig,
} from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import type {
  MemoryEmbeddingProbeResult,
  MemorySearchRuntimeDebug,
  MemorySyncParams,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { redactSensitiveText } from "openclaw/plugin-sdk/security-runtime";
import { resolveEmbeddingProviderAdapterTransport } from "./embeddings.js";
import { MemoryManagerReloadError } from "./lifecycle.js";
import { runMemoryIndexState } from "./manager-cpu-worker-runtime.js";
import {
  MemoryEmbeddingRefusalOps,
  type MemoryEmbeddingBootstrapDebug,
  type MemoryEmbeddingProviderRequirement,
} from "./manager-embedding-refusal-ops.js";
import {
  resolveMemoryPrimaryProviderRequest,
  resolveMemoryProviderLifecycle,
} from "./manager-provider-state.js";
import type {
  MemoryEmbeddingProbeCacheEntry,
  MemoryIndexManagerPurpose,
} from "./manager-registry.js";
import {
  matchesPublishedSettings,
  resolveMemoryIndexProviderIdentities,
  type MemoryIndexIdentityState,
} from "./manager-reindex-state.js";
import type { MemoryRetrievalIndexState } from "./manager-retrieval-read.js";

const EMBEDDING_PROBE_CACHE_TTL_MS = 30_000;
const log = createSubsystemLogger("memory");

export function resolveEffectiveMemorySearchSettings(
  settings: ResolvedMemorySearchConfig,
): ResolvedMemorySearchConfig {
  if (settings.provider !== "none" || !settings.store.vector.enabled) {
    return settings;
  }
  return {
    ...settings,
    store: {
      ...settings.store,
      vector: {
        ...settings.store.vector,
        enabled: false,
      },
    },
  };
}

export function resolveMemoryEmbeddingProviderRequirement(params: {
  cfg: OpenClawConfig;
  agentId: string;
  settings: ResolvedMemorySearchConfig;
}): MemoryEmbeddingProviderRequirement {
  const agentEntry = resolveAgentConfig(params.cfg, normalizeAgentId(params.agentId));
  const configuredProvider = (
    agentEntry?.memory?.search?.provider ?? params.cfg.memory?.search?.provider
  )?.trim();
  if (params.settings.provider === "none" || configuredProvider?.toLowerCase() === "none") {
    return { mode: "fts-only", provider: params.settings.provider };
  }
  const adapterTransport = resolveEmbeddingProviderAdapterTransport(
    params.settings.provider,
    params.cfg,
  );
  if (
    !configuredProvider ||
    configuredProvider.toLowerCase() === "auto" ||
    adapterTransport === "local"
  ) {
    return { mode: "optional", provider: params.settings.provider };
  }
  return {
    mode: "required",
    provider: params.settings.provider,
    configuredProvider,
  };
}

export abstract class MemoryProviderLifecycle extends MemoryEmbeddingRefusalOps {
  protected abstract getEmbeddingProbeOwners(): readonly MemoryEmbeddingProviderAdapter[];
  protected abstract readonly embeddingProbeCache: Map<string, MemoryEmbeddingProbeCacheEntry>;
  protected abstract readonly cacheKey: string;
  protected abstract readonly purpose: MemoryIndexManagerPurpose;
  protected providerInitPromise: Promise<void> | null = null;
  protected embeddingBootstrapFailure?: MemoryEmbeddingBootstrapDebug;
  protected providerRetirementPromise: Promise<void> = Promise.resolve();
  protected providersPendingRetirement = new Set<MemoryEmbeddingProvider>();
  protected indexIdentityDirty = false;
  private primaryRecoveryPromise: Promise<void> | null = null;
  private primaryRecoveryRetryAt = 0;
  protected abstract indexIdentityState: MemoryIndexIdentityState;
  protected abstract syncAdmitted(
    params?: MemorySyncParams,
    options?: {
      allowEmbeddingBootstrapFallback?: boolean;
      queuedSessionOwner?: boolean;
      background?: boolean;
    },
  ): Promise<void>;

  protected async syncBackground(params: MemorySyncParams): Promise<void> {
    if (this.closing || this.closed) {
      return;
    }
    return await this.withManagerOperation(() =>
      this.syncAdmitted(params, { background: true, queuedSessionOwner: true }),
    );
  }

  protected markEmbeddingBootstrapFailure(
    err: unknown,
    options?: { retainProvider?: boolean; provider?: string },
  ): MemoryEmbeddingBootstrapDebug {
    if (err instanceof MemoryManagerReloadError) {
      throw err;
    }
    const rawErrorName = readErrorName(err).trim();
    const errorName = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(rawErrorName) ? rawErrorName : "";
    const message =
      redactSensitiveText(formatErrorMessage(err), { mode: "tools" }).trim() ||
      "embedding provider initialization failed";
    const reason = redactSensitiveText(
      errorName && errorName !== "Error" ? `${errorName}: ${message}` : message,
      { mode: "tools" },
    );
    const provider = options?.provider ?? this.provider?.id ?? this.settings.provider;
    const debug: MemoryEmbeddingBootstrapDebug = {
      ok: false,
      provider,
      reason,
      degradedTo: "keyword-only",
    };
    if (!options?.retainProvider) {
      this.provider = null;
      this.providerRuntime = undefined;
    }
    this.providerInitialized = true;
    this.providerUnavailableReason = reason;
    this.providerLifecycle = {
      mode: "degraded",
      providerId: provider,
      reason,
    };
    this.embeddingBootstrapFailure = debug;
    this.providerKey = this.computeProviderKey();
    this.batch = this.resolveBatchConfig();
    this.vector.semanticAvailable = false;
    this.cacheProbeResult({ ok: false, error: reason });
    return debug;
  }

  protected async ensureEmbeddingProviderForSearch(
    initialIndexState: MemoryRetrievalIndexState,
    onDebug?: (debug: MemorySearchRuntimeDebug) => void,
  ): Promise<boolean> {
    let indexState = initialIndexState;
    await this.recoverPrimaryProviderForSearch(indexState);
    const failure = this.embeddingBootstrapFailure;
    if (failure) {
      const cached = this.getCachedEmbeddingAvailability();
      if (cached?.ok === false) {
        onDebug?.({ backend: "builtin", embeddingBootstrap: failure });
        return true;
      }
    }
    try {
      await this.ensureProviderInitialized();
    } catch (err) {
      if (this.providerRequirement.mode !== "optional") {
        throw err;
      }
      const nextFailure = this.markEmbeddingBootstrapFailure(err);
      onDebug?.({ backend: "builtin", embeddingBootstrap: nextFailure });
      return true;
    }
    if (!failure) {
      return false;
    }
    if (!this.provider) {
      const nextFailure = this.refreshEmbeddingBootstrapFailure(failure);
      onDebug?.({ backend: "builtin", embeddingBootstrap: nextFailure });
      return true;
    }

    const currentIdentity = this.refreshIndexIdentityDirty({ providerKeyKnown: true, indexState });
    let activeFailure = failure;
    if (this.canDeferFormatUpgrade(currentIdentity, indexState.meta)) {
      onDebug?.({
        backend: "builtin",
        embeddingBootstrap: {
          ...failure,
          reason: "Embedding provider retry is pending until the memory index rebuild finishes.",
        },
      });
      return true;
    }
    if (currentIdentity.status !== "valid") {
      try {
        await this.syncAdmitted({ reason: "embedding-bootstrap-recovery", force: true });
      } catch (err) {
        this.cliSignal?.throwIfAborted();
        const message = redactSensitiveText(formatErrorMessage(err), { mode: "tools" });
        log.warn(`memory sync failed (embedding-bootstrap-recovery): ${message}`);
        activeFailure = this.markEmbeddingBootstrapFailure(err, { retainProvider: true });
      }
      indexState = await this.readRetrievalIndexState();
    }
    if (
      this.refreshIndexIdentityDirty({ providerKeyKnown: true, indexState }).status === "valid" &&
      (await this.confirmEmbeddingBootstrapRecovery())
    ) {
      this.vector.semanticAvailable =
        this.vector.enabled &&
        this.vector.available === true &&
        indexState.vectorState.state === "complete";
      this.clearEmbeddingBootstrapFailureAfterRecovery();
      return false;
    }
    activeFailure = this.embeddingBootstrapFailure ?? activeFailure;
    onDebug?.({ backend: "builtin", embeddingBootstrap: activeFailure });
    return true;
  }

  protected isKeywordCompatibleFormatUpgrade(state: MemoryIndexIdentityState): boolean {
    return (
      state.status === "mismatched" &&
      state.owner === "openclaw" &&
      state.versionOrder === "older" &&
      (state.chunkingVersionOnly === true || state.lexicalCompatible === true) &&
      this.fts.enabled &&
      this.fts.available
    );
  }

  private isSemanticChunkingUpgrade(
    state: MemoryIndexIdentityState,
    meta: MemoryRetrievalIndexState["meta"],
  ): boolean {
    return (
      this.purpose === "default" &&
      meta?.model !== "fts-only" &&
      state.status === "mismatched" &&
      state.code === "chunking_version" &&
      this.isKeywordCompatibleFormatUpgrade(state)
    );
  }

  protected canDeferFormatUpgrade(
    state: MemoryIndexIdentityState,
    meta: MemoryRetrievalIndexState["meta"],
  ): boolean {
    return (
      state.status === "mismatched" &&
      state.owner === "openclaw" &&
      !state.configurationChanged &&
      this.isSemanticChunkingUpgrade(state, meta)
    );
  }

  protected async hasPendingFormatUpgrade(): Promise<boolean> {
    await this.publishedDatabase.refreshFacts();
    const state = this.refreshIndexIdentityDirty({ providerKeyKnown: this.providerInitialized });
    return this.isSemanticChunkingUpgrade(state, this.database.facts.meta);
  }

  protected refreshEmbeddingBootstrapFailure(failure: MemoryEmbeddingBootstrapDebug) {
    const nextFailure = { ...failure, reason: this.providerUnavailableReason ?? failure.reason };
    this.embeddingBootstrapFailure = nextFailure;
    this.cacheProbeResult({ ok: false, error: nextFailure.reason });
    return nextFailure;
  }

  protected clearEmbeddingBootstrapFailureAfterRecovery(): void {
    this.embeddingBootstrapFailure = undefined;
    this.providerUnavailableReason = undefined;
    if (this.provider) {
      this.providerLifecycle = resolveMemoryProviderLifecycle({
        provider: this.provider,
        requestedProvider: this.settings.provider,
        fallbackFrom: this.fallbackFrom,
        fallbackReason: this.fallbackReason,
      });
    }
    this.embeddingProbeCache.delete(this.cacheKey);
  }

  protected async adoptPublishedFallbackProviderIfMatched(
    indexState?: MemoryRetrievalIndexState,
    releaseReadGeneration?: () => Promise<void>,
  ): Promise<boolean> {
    if (this.fallbackFrom || !this.provider) {
      return false;
    }
    const { fallbackRequest } = this.resolveConfiguredFallbackProvider();
    const meta = indexState ? indexState.meta : this.database.facts.meta;
    if (!fallbackRequest || !meta) {
      return false;
    }
    const identity = this.resolveConfiguredIndexIdentity(fallbackRequest);
    if (!identity || identity.provider.id !== meta.provider) {
      return false;
    }
    const matches = identity.cacheKeyData
      ? resolveMemoryIndexProviderIdentities({
          ...identity,
          documentPrefix: this.settings.inputFormat?.document,
        }).some(
          ({ model, providerKey }) =>
            model === meta.model && matchesPublishedSettings(providerKey, meta.providerKey),
        )
      : identity.provider.model === meta.model;
    if (!matches) {
      return false;
    }
    await releaseReadGeneration?.();
    const activated = await this.activateFallbackProvider(
      "published memory index uses the configured fallback provider",
    );
    return (
      activated &&
      this.refreshIndexIdentityDirty({
        providerKeyKnown: this.providerInitialized,
        indexState,
      }).status === "valid"
    );
  }

  protected async confirmEmbeddingBootstrapRecovery(): Promise<boolean> {
    const cached = this.getCachedEmbeddingAvailability();
    if (cached) {
      return cached.ok;
    }
    const provider = this.provider;
    if (!provider) {
      return false;
    }
    try {
      await this.probeEmbeddingProvider(provider, this.providerRuntime, this.cliSignal);
      this.cacheProbeResult({ ok: true });
      return true;
    } catch (err) {
      this.cliSignal?.throwIfAborted();
      this.markEmbeddingBootstrapFailure(err, {
        retainProvider: true,
        provider: provider.id,
      });
      return false;
    }
  }

  private async recoverPrimaryProviderForSearch(
    indexState: MemoryRetrievalIndexState,
  ): Promise<void> {
    if (this.primaryRecoveryPromise) {
      await this.primaryRecoveryPromise;
      return;
    }
    const fallback = this.provider;
    const meta = indexState.meta;
    if (
      !fallback ||
      !this.fallbackFrom ||
      !meta ||
      this.closed ||
      this.syncProviderGeneration ||
      performance.now() < this.primaryRecoveryRetryAt ||
      this.refreshIndexIdentityDirty({ providerKeyKnown: true, indexState }).status === "valid"
    ) {
      return;
    }
    this.primaryRecoveryRetryAt = performance.now() + EMBEDDING_PROBE_CACHE_TTL_MS;
    const recovery = (async () => {
      let candidate: MemoryEmbeddingProvider | null = null;
      try {
        const result = await this.createConfiguredEmbeddingProvider({
          ...resolveMemoryPrimaryProviderRequest({ settings: this.settings }),
          fallback: "none",
        });
        candidate = result.provider;
        if (
          !candidate ||
          !resolveMemoryIndexProviderIdentities({
            provider: candidate,
            cacheKeyData: result.runtime?.cacheKeyData,
            aliases: result.runtime?.indexIdentityAliases,
            documentPrefix: this.settings.inputFormat?.document,
          }).some(
            (identity) =>
              identity.provider === meta.provider &&
              identity.model === meta.model &&
              identity.providerKey === meta.providerKey,
          )
        ) {
          return;
        }
        await this.probeEmbeddingProvider(candidate, result.runtime);
        if (
          this.closed ||
          this.provider !== fallback ||
          this.syncProviderGeneration ||
          this.fallbackProviderInitPromise
        ) {
          return;
        }
        this.applyProviderResult(result);
        candidate = null;
        this.clearEmbeddingBootstrapFailureAfterRecovery();
        await this.retireProvider(fallback);
      } catch (err) {
        if (err instanceof MemoryManagerReloadError) {
          throw err;
        }
        log.debug(`memory embeddings: primary recovery deferred: ${formatErrorMessage(err)}`);
      } finally {
        if (candidate) {
          await this.retireProvider(candidate);
        }
      }
    })();
    this.primaryRecoveryPromise = recovery;
    try {
      await recovery;
    } finally {
      this.primaryRecoveryPromise = null;
    }
  }

  protected async ensureProviderInitialized(options?: { recheckRefusal?: boolean }): Promise<void> {
    if (this.providerInitialized) {
      const bootstrapRetryDue =
        this.embeddingBootstrapFailure !== undefined &&
        !this.provider &&
        this.getCachedEmbeddingAvailability() === null;
      if (!bootstrapRetryDue && !this.provider?.weightsChanged?.aborted) {
        await this.fallbackProviderInitPromise?.catch(() => undefined);
        return;
      }
      this.resetProviderInitializationForRetry();
    }
    if (this.settings.provider === "none") {
      this.applyProviderResult({
        provider: null,
        requestedProvider: "none",
        providerUnavailableReason: "No embedding provider available (FTS-only mode)",
      });
      return;
    }
    if (!this.providerInitPromise) {
      this.providerInitPromise = (async () => {
        await this.fallbackProviderInitPromise?.catch(() => undefined);
        await this.retireCurrentProvider();
        if (this.closed) {
          return;
        }
        const providerResult = await this.createConfiguredEmbeddingProvider(
          undefined,
          this.refusalCheckedProviderFactory(options?.recheckRefusal),
        );
        this.applyProviderResult(providerResult);
      })();
    }
    try {
      await this.providerInitPromise;
    } catch (err) {
      this.providerInitPromise = null;
      throw err;
    } finally {
      if (this.providerInitialized) {
        this.providerInitPromise = null;
      }
    }
  }

  protected resetProviderInitializationForRetry(): void {
    void this.retireCurrentProvider();
    this.providerInitialized = false;
    this.providerInitPromise = null;
    this.providerUnavailableReason = undefined;
    this.providerLifecycle = { mode: "pending", requestedProvider: this.settings.provider };
  }

  protected markEmbeddingProviderFailure(err: unknown): void {
    if (this.provider?.id !== "local") {
      this.markImplicitEmbeddingEndpointFailure(err);
      return;
    }
    const message = formatErrorMessage(err);
    const degradedProvider = this.provider;
    void this.retireCurrentProvider();
    this.providerUnavailableReason = `Local embeddings degraded: ${message}`;
    this.providerLifecycle = {
      mode: "degraded",
      providerId: degradedProvider.id,
      reason: message,
    };
    this.embeddingProbeCache.delete(this.cacheKey);
    this.providerKey = this.computeProviderKey();
    this.batch = this.resolveBatchConfig();
    this.vector.semanticAvailable = false;
    log.warn("memory embeddings: local provider degraded after an embedding failure", {
      error: message,
    });
  }

  protected override retireCurrentProvider(): Promise<void> {
    const provider = this.provider;
    if (provider) {
      this.provider = null;
      this.providerRuntime = undefined;
    }
    return this.retireProvider(provider);
  }

  protected retireProvider(provider: MemoryEmbeddingProvider | null): Promise<void> {
    if (provider) {
      this.providersPendingRetirement.add(provider);
    }
    if (this.providersPendingRetirement.size === 0) {
      return this.providerRetirementPromise;
    }
    const retirement = this.providerRetirementPromise
      .catch(() => {})
      .then(async () => {
        let firstError: unknown;
        let closeFailed = false;
        for (const pendingProvider of this.providersPendingRetirement) {
          try {
            await this.awaitProviderIdle(pendingProvider);
            await pendingProvider.close?.();
            this.providersPendingRetirement.delete(pendingProvider);
          } catch (err) {
            if (!closeFailed) {
              firstError = err;
            }
            closeFailed = true;
          }
        }
        if (closeFailed) {
          throw toErrorObject(firstError, "Embedding provider retirement failed");
        }
      });
    this.providerRetirementPromise = retirement;
    void retirement.catch((err: unknown) => {
      log.warn(`memory embeddings: failed to close previous provider: ${formatErrorMessage(err)}`);
    });
    return retirement;
  }

  protected async drainPendingProviderRetirements(): Promise<unknown[]> {
    try {
      await this.retireCurrentProvider();
      return [];
    } catch (err) {
      log.warn(`memory close: pending manager work failed: ${formatErrorMessage(err)}`);
      return [err];
    }
  }

  protected buildRequiredProviderUnavailableError(operation: "search" | "sync"): Error {
    const registeredProviderIds = listRegisteredMemoryEmbeddingProviderAdapters()
      .map((adapter) => adapter.id)
      .toSorted();
    const registeredProviders =
      registeredProviderIds.length > 0 ? registeredProviderIds.join(",") : "none";
    const reason =
      this.providerUnavailableReason ??
      (this.providerLifecycle.mode === "fts-only"
        ? this.providerLifecycle.reason
        : "provider is unavailable");
    return new Error(
      `Memory ${operation} unavailable: embedding provider "${this.settings.provider}" is configured but unavailable. ` +
        `Reason: ${reason}. ` +
        `agentId=${this.agentId} purpose=${this.purpose} lifecycle=${JSON.stringify(this.providerLifecycle)} ` +
        `registeredMemoryEmbeddingProviders=${registeredProviders}`,
    );
  }

  protected assertRequiredProviderAvailable(operation: "search" | "sync"): void {
    if (this.providerRequirement.mode === "required" && !this.provider) {
      const error = this.buildRequiredProviderUnavailableError(operation);
      this.resetProviderInitializationForRetry();
      throw error;
    }
  }

  protected async publishedRetrievalState(): Promise<MemoryRetrievalIndexState | undefined> {
    if (this.database.readOnly) {
      return undefined;
    }
    await this.database.refreshFacts();
    const { meta, hasIndexedChunks, hasIndexedSessions, vectorState } = this.database.facts;
    if (!hasIndexedChunks) {
      return undefined;
    }
    return {
      meta,
      hasIndexedChunks,
      hasIndexedSessions,
      hasFtsContent: false,
      vectorState:
        this.database.admission?.engine === "postgres" || (meta && meta.provider !== "none")
          ? vectorState
          : { state: "empty" },
    };
  }

  protected async readRetrievalIndexState(
    signal?: AbortSignal,
  ): Promise<MemoryRetrievalIndexState> {
    return (
      (await this.publishedRetrievalState()) ??
      (await runMemoryIndexState(
        { agentId: this.agentId, databasePath: resolveUserPath(this.settings.store.databasePath) },
        signal,
      ))
    );
  }

  protected refreshIndexIdentityDirty(params?: {
    providerKeyKnown?: boolean;
    indexState?: MemoryRetrievalIndexState;
  }) {
    const provider =
      this.settings.provider === "none"
        ? null
        : this.providerInitialized && this.providerLifecycle.mode !== "degraded"
          ? this.provider
          : undefined;
    const state = this.resolveCurrentIndexIdentityState({
      ...(provider !== undefined ? { provider } : {}),
      providerKeyKnown: params?.providerKeyKnown,
      ...(params?.indexState
        ? {
            meta: params.indexState.meta,
            hasIndexedChunks: params.indexState.hasIndexedChunks,
            hasIndexedSessions: params.indexState.hasIndexedSessions,
          }
        : {}),
    });
    return this.updateIndexIdentityState(state, params?.indexState);
  }

  protected refreshKeywordFallbackIndexIdentity(indexState?: MemoryRetrievalIndexState) {
    const meta = indexState ? indexState.meta : this.database.facts.meta;
    const state = this.resolveCurrentIndexIdentityState({
      meta,
      provider: meta && meta.provider !== "none" ? { id: meta.provider, model: meta.model } : null,
      providerKeyKnown: false,
      vectorReady: false,
      ...(indexState
        ? {
            hasIndexedChunks: indexState.hasIndexedChunks,
            hasIndexedSessions: indexState.hasIndexedSessions,
          }
        : {}),
    });
    return this.updateIndexIdentityState(state, indexState);
  }

  private updateIndexIdentityState(
    state: MemoryIndexIdentityState,
    indexState?: MemoryRetrievalIndexState,
  ): MemoryIndexIdentityState {
    if (indexState) {
      this.database.facts = {
        ...this.database.facts,
        meta: indexState.meta,
        serialized: indexState.meta ? JSON.stringify(indexState.meta) : null,
        hasIndexedChunks: indexState.hasIndexedChunks,
        hasIndexedSessions: indexState.hasIndexedSessions,
        vectorState: indexState.vectorState,
      };
    }
    this.indexIdentityState = state;
    this.indexIdentityDirty =
      state.status === "mismatched" ||
      (state.status === "missing" &&
        (this.sources.has("memory") || this.database.facts.hasIndexedChunks));
    return state;
  }

  protected async awaitManagerIdle(): Promise<void> {
    if (this.activeManagerOperations > 0) {
      await new Promise<void>((resolve) => {
        this.managerIdleWaiters.add(resolve);
      });
    }
    while (this.activeBackgroundCleanup.size > 0) {
      await Promise.all(Array.from(this.activeBackgroundCleanup));
    }
  }

  async probeVectorAvailability(): Promise<boolean> {
    return await this.withManagerOperation(async () => {
      if (!this.vector.enabled) {
        this.vector.semanticAvailable = false;
        return false;
      }
      await this.ensureProviderInitializedOrRefused();
      this.cliSignal?.throwIfAborted();
      if (!this.provider) {
        this.vector.semanticAvailable = false;
        return false;
      }
      const storeReady = await this.probeVectorStoreAvailabilityAdmitted();
      this.vector.semanticAvailable =
        storeReady && this.getCachedEmbeddingAvailability()?.ok !== false;
      return this.vector.semanticAvailable;
    });
  }

  async probeVectorStoreAvailability(): Promise<boolean> {
    return await this.withManagerOperation(() => this.probeVectorStoreAvailabilityAdmitted());
  }

  private async probeVectorStoreAvailabilityAdmitted(): Promise<boolean> {
    if (!this.vector.enabled) {
      this.vector.available = false;
      return false;
    }
    return await this.ensureVectorReady();
  }

  protected cacheProbeResult(result: MemoryEmbeddingProbeResult): MemoryEmbeddingProbeResult {
    this.embeddingProbeCache.set(this.cacheKey, {
      result,
      adapters: this.getEmbeddingProbeOwners(),
      checkedAtMs: Date.now(),
      expireAtMs: performance.now() + EMBEDDING_PROBE_CACHE_TTL_MS,
    });
    return result;
  }

  getCachedEmbeddingAvailability(): MemoryEmbeddingProbeResult | null {
    const cached = this.embeddingProbeCache.get(this.cacheKey);
    if (!cached) {
      return null;
    }
    const nowMs = performance.now();
    if (nowMs >= cached.expireAtMs) {
      this.embeddingProbeCache.delete(this.cacheKey);
      return null;
    }
    return {
      ...cached.result,
      checked: true,
      cached: true,
      checkedAtMs: cached.checkedAtMs,
      cacheExpiresAtMs: cached.checkedAtMs + EMBEDDING_PROBE_CACHE_TTL_MS,
    };
  }

  async probeEmbeddingAvailability(): Promise<MemoryEmbeddingProbeResult> {
    return await this.withManagerOperation(async () => {
      this.cliSignal?.throwIfAborted();
      const cached = this.getCachedEmbeddingAvailability();
      const recordedRefusal = cached ? undefined : this.readOnlyRecordedRefusal();
      if (cached || recordedRefusal) {
        return cached ?? this.cacheProbeResult({ ok: false, error: recordedRefusal });
      }
      await this.ensureProviderInitialized({ recheckRefusal: true });
      this.cliSignal?.throwIfAborted();
      await this.adoptPublishedFallbackProviderIfMatched();
      if (!this.provider) {
        return this.cacheProbeResult({
          ok: false,
          error:
            this.providerUnavailableReason ?? "No embedding provider available (FTS-only mode)",
        });
      }
      const workSignal = getAsyncWorkSignal();
      const signal =
        this.cliSignal && workSignal
          ? AbortSignal.any([this.cliSignal, workSignal])
          : (this.cliSignal ?? workSignal);
      try {
        await this.probeEmbeddingProvider(this.provider, this.providerRuntime, signal);
        await this.forgetEmbeddingRefusal();
        return this.cacheProbeResult({ ok: true });
      } catch (err) {
        signal?.throwIfAborted();
        const message = formatErrorMessage(err);
        return this.cacheProbeResult({ ok: false, error: message });
      }
    });
  }
}
