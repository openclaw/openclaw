import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import {
  isEmbeddingBatchUnavailableError,
  type EmbeddingInput,
  type MemoryEmbeddingProvider,
  type MemoryEmbeddingProviderRuntime,
} from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import { createSubsystemLogger } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  buildMultimodalChunkForIndexing,
  createMemorySearchDeadlineControl,
  MEMORY_SEARCH_DEADLINE_CONTROL,
  runWithConcurrency,
  type MemorySearchDeadlineControl,
  type MemorySource,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import {
  withMemoryWorkspaceLock,
  withMemoryWorkspacePreparation,
} from "../memory-workspace-lock.js";
import type { IndexedMemoryChunk } from "./manager-chunk-writer.js";
import { prepareMemoryIndexInWorker } from "./manager-cpu-worker-runtime.js";
import {
  MemoryManagerEmbeddingCacheOps,
  type MemoryEmbeddingCacheCandidate,
  type MemoryCachedEmbeddings,
} from "./manager-embedding-cache-ops.js";
import { createMemoryEmbeddingOperationError } from "./manager-embedding-errors.js";
import {
  embedMemoryDocuments,
  embedMemoryQuery,
  formatMemoryEmbeddingChunks,
  resolveMemoryIndexConcurrency,
  runMemoryEmbeddingBatchTimeoutRetry,
  runMemoryEmbeddingBatchRetryWithSplit,
  runMemoryEmbeddingRetryLoop,
} from "./manager-embedding-policy.js";
import { resolveChunkProvenance } from "./manager-index-preparation.js";
import {
  prepareSessionIndexSource,
  readMemoryIndexSource,
  verifyMemoryIndexFile,
} from "./manager-index-source.js";
import { memoryPublicationGroup } from "./manager-publication-transfer.js";
import {
  resolveMemoryIndexProviderIdentities,
  type MemoryIndexProviderIdentity,
} from "./manager-reindex-state.js";
import {
  retainIndexedSessionChunks,
  type PreparedMemoryIndexEntry,
} from "./manager-session-delta.js";
import type { MemorySourceIndexReplacement } from "./manager-source-index-kernel.js";
import type {
  MemoryIndexWorkItem,
  MemorySemanticProviderGeneration,
  MemorySyncProviderGeneration,
} from "./manager-sync-base.js";
import { logMemoryVectorDegradedWrite } from "./manager-vector-warning.js";
import { resolveMemoryPathClassification } from "./memory-path-provenance.js";
import { EMBEDDING_TIMEOUTS_MS, runEmbeddingOperationWithTimeout } from "./paused-deadline.js";

const EMBEDDING_BATCH_MAX_TOKENS = 8000;
const SOURCE_PUBLICATION_MAX_FILES = 8;
const SOURCE_PUBLICATION_MAX_ROWS = 128;
const SOURCE_WIDE_BATCH_MAX_FILES = 2048;
const SOURCE_WIDE_BATCH_MAX_REQUESTS = 50000;

const log = createSubsystemLogger("memory");

type MemoryIndexEntry = MemoryIndexWorkItem["entry"];
type MemoryPreparedPublication = {
  prepared: PreparedMemoryIndexEntry;
  embeddings: number[][];
  vectorReady: boolean;
};

export abstract class MemoryManagerEmbeddingOps extends MemoryManagerEmbeddingCacheOps {
  protected readonly batchFailureLimit = 2;
  protected batchFailure: { count: number; lastError?: string; lastProvider?: string } = {
    count: 0,
  };
  protected abstract markEmbeddingProviderFailure(err: unknown): void;
  private readonly activeProviderUses = new Map<MemoryEmbeddingProvider, Set<Promise<void>>>();
  private syncProviderGenerationRelease: (() => void) | null = null;
  private syncProviderGenerationOwners = 0;

  protected acquireProviderUse(provider: MemoryEmbeddingProvider): () => void {
    const completion = createDeferred();
    const uses = this.activeProviderUses.get(provider) ?? new Set<Promise<void>>();
    uses.add(completion.promise);
    this.activeProviderUses.set(provider, uses);
    return () => {
      if (!uses.delete(completion.promise)) {
        return;
      }
      completion.resolve();
      if (uses.size === 0) {
        this.activeProviderUses.delete(provider);
      }
    };
  }

  protected async awaitProviderIdle(provider: MemoryEmbeddingProvider): Promise<void> {
    const uses = this.activeProviderUses.get(provider);
    if (uses) {
      await Promise.all(uses);
    }
  }

  protected override beginSyncProviderGeneration(options?: { forceFtsOnly?: boolean }): void {
    if (this.syncProviderGeneration) {
      this.syncProviderGenerationOwners += 1;
      return;
    }
    const provider = options?.forceFtsOnly ? null : this.provider;
    const runtime = provider ? this.providerRuntime : undefined;
    const identities = resolveMemoryIndexProviderIdentities({
      provider,
      cacheKeyData: runtime?.cacheKeyData,
      aliases: runtime?.indexIdentityAliases,
      documentPrefix: this.settings.inputFormat?.document,
    });
    const generation = {
      database: this.database,
      cacheWritesInvalidated: false,
      providerKey: expectDefined(identities.at(0), "primary memory provider identity").providerKey,
      identities,
      ...(provider ? { embeddingDimensions: provider.dimensions } : {}),
    };
    this.syncProviderGeneration = provider
      ? { ...generation, kind: "semantic", provider, ...(runtime ? { runtime } : {}) }
      : { ...generation, kind: "fts-only", provider: null };
    this.syncProviderGenerationRelease = provider ? this.acquireProviderUse(provider) : null;
    this.syncProviderGenerationOwners = 1;
  }

  protected override endSyncProviderGeneration(): void {
    if (this.syncProviderGenerationOwners > 1) {
      this.syncProviderGenerationOwners -= 1;
      return;
    }
    this.syncProviderGenerationOwners = 0;
    this.syncProviderGeneration = null;
    this.syncProviderGenerationRelease?.();
    this.syncProviderGenerationRelease = null;
  }

  protected computeProviderKey(): string {
    return expectDefined(
      this.resolveProviderIndexIdentities().at(0),
      "primary memory provider identity",
    ).providerKey;
  }

  /** The provider could not confirm its own identity because model discovery failed. */
  private get providerIdentityUnconfirmed(): boolean {
    return this.providerRuntime?.indexIdentityUnconfirmed === true;
  }

  protected resolveProviderIndexIdentities(): MemoryIndexProviderIdentity[] {
    return this.adoptPublishedIdentityWhileUnconfirmed(
      resolveMemoryIndexProviderIdentities({
        provider: this.provider,
        cacheKeyData: this.providerRuntime?.cacheKeyData,
        aliases: this.providerRuntime?.indexIdentityAliases,
        documentPrefix: this.settings.inputFormat?.document,
      }),
    );
  }

  /**
   * An unread model digest is unknown, not changed. While the provider cannot confirm its
   * identity, the published key for the same provider and model stays in force, so search
   * reads its vectors instead of reporting a settings change (openclaw#211584). A model
   * change still mismatches on model, and the digest is compared again as soon as the
   * endpoint answers. Settings that only move the key (dimensions, base URL) stay
   * unverified until then - named here as an accepted, visible, self-healing gap.
   */
  private adoptPublishedIdentityWhileUnconfirmed(
    identities: MemoryIndexProviderIdentity[],
  ): MemoryIndexProviderIdentity[] {
    const [primary] = identities;
    const published = this.database.facts.meta;
    if (
      !this.providerIdentityUnconfirmed ||
      !primary ||
      !published?.providerKey ||
      published.provider !== primary.provider ||
      published.model !== primary.model
    ) {
      return identities;
    }
    return [{ ...primary, providerKey: published.providerKey }, ...identities.slice(1)];
  }

  private async embedChunksWithBatch(
    candidates: MemoryEmbeddingCacheCandidate[],
    source: string,
    generation: MemorySemanticProviderGeneration,
    debugContext: Record<string, unknown> = {},
    cached?: MemoryCachedEmbeddings,
  ): Promise<number[][]> {
    const provider = generation.provider;
    const batchEmbed = generation.runtime?.batchEmbed;
    if (!this.batch.enabled || !batchEmbed) {
      return this.embedChunksInBatches(candidates, generation, EMBEDDING_BATCH_MAX_TOKENS, cached);
    }
    const { embeddings, missing, missingCandidates } =
      cached ?? (await this.collectCachedEmbeddings(candidates, generation));
    if (missing.length === 0) {
      return embeddings;
    }

    const missingChunks = missingCandidates.map((candidate) => candidate.chunk);
    const batchResult = this.batch.enabled
      ? await runMemoryEmbeddingBatchTimeoutRetry({
          onRetry: () =>
            log.warn(`memory embeddings: ${provider.id} batch timed out; retrying once`),
          run: () =>
            batchEmbed({
              agentId: this.agentId,
              chunks: formatMemoryEmbeddingChunks(
                missingChunks,
                provider.model,
                this.settings.inputFormat,
              ),
              ...(this.settings.inputFormat ? { documentFormatApplied: true } : {}),
              wait: this.batch.wait,
              concurrency: this.batch.concurrency,
              pollIntervalMs: this.batch.pollIntervalMs,
              timeoutMs: this.batch.timeoutMs,
              debug: (message, data) =>
                log.debug(message, { ...data, source, chunks: candidates.length, ...debugContext }),
            }),
        })
      : null;
    // Completion accounting is synchronous: concurrent batches cannot interleave updates.
    if (batchResult?.kind === "success") {
      if (this.batchFailure.count > 0) {
        log.debug("memory embeddings: batch recovered; resetting failure count");
      }
      // An in-flight success clears failures without re-enabling disabled batching.
      this.batchFailure = { count: 0 };
    } else if (batchResult) {
      const message = formatErrorMessage(batchResult.error);
      const forceDisable = isEmbeddingBatchUnavailableError(batchResult.error);
      if (this.batch.enabled) {
        const count =
          this.batchFailure.count + (forceDisable ? this.batchFailureLimit : batchResult.attempts);
        this.batchFailure = { count, lastError: message, lastProvider: provider.id };
        this.batch.enabled = !(forceDisable || count >= this.batchFailureLimit);
      }
      const suffix = this.batch.enabled ? "keeping batch enabled" : "disabling batch";
      log.warn(
        `memory embeddings: ${provider.id} batch failed (${this.batchFailure.count}/${this.batchFailureLimit}); ${suffix}; falling back to non-batch embeddings: ${message}`,
      );
    }
    if (batchResult?.kind !== "success" || batchResult.value === null) {
      return this.embedChunksInBatches(candidates, generation, EMBEDDING_BATCH_MAX_TOKENS, {
        embeddings,
        missing,
        missingCandidates,
      });
    }
    await this.persistGeneratedEmbeddings(missingCandidates, batchResult.value, generation);
    for (const [index, item] of missing.entries()) {
      embeddings[item] = batchResult.value[index] ?? [];
    }
    return embeddings;
  }

  protected override async embedBatchWithRetry(
    inputs: Array<string | EmbeddingInput>,
    generation?: MemorySemanticProviderGeneration,
    cacheCandidates?: MemoryEmbeddingCacheCandidate[],
  ): Promise<number[][]> {
    if (inputs.length === 0) {
      return [];
    }
    const provider = generation?.provider ?? this.provider;
    if (!provider) {
      throw new Error("Cannot embed batch in FTS-only mode (no embedding provider)");
    }
    const structured = inputs.some((input) => typeof input !== "string");
    const label = structured ? "structured batch" : "batch";
    const signal = this.backgroundEmbeddingController?.signal;
    const requestItems = inputs.map((input, index) => ({
      input,
      cacheCandidate: cacheCandidates?.[index],
    }));
    try {
      return await runMemoryEmbeddingBatchRetryWithSplit({
        items: requestItems,
        signal,
        maxInputsPerRequest: provider.maxInputsPerRequest,
        run: async (batchItems) => {
          const timeoutMs = this.resolveEmbeddingTimeout("batch", provider, generation?.runtime);
          log.debug(`memory embeddings: ${label} start`, {
            provider: provider.id,
            items: batchItems.length,
            timeoutMs,
          });
          const result = await runEmbeddingOperationWithTimeout({
            timeoutMs,
            signal,
            message: `memory embeddings batch timed out after ${Math.round(timeoutMs / 1000)}s`,
            run: async (operationSignal) =>
              await embedMemoryDocuments(
                provider,
                batchItems.map((item) => item.input),
                this.settings.inputFormat,
                { signal: operationSignal },
              ),
          });
          if (!structured) {
            log.debug("memory embeddings: batch completed", {
              provider: provider.id,
              items: batchItems.length,
            });
          }
          return result;
        },
        onSuccess: async (batchItems, batchEmbeddings) => {
          if (!generation) {
            return;
          }
          const batchCandidates = batchItems.flatMap((item) =>
            item.cacheCandidate ? [item.cacheCandidate] : [],
          );
          if (batchCandidates.length !== batchItems.length) {
            return;
          }
          await this.persistGeneratedEmbeddings(batchCandidates, batchEmbeddings, generation);
        },
        waitForRetry: async (delayMs) => {
          await this.waitForEmbeddingRetry(
            delayMs,
            structured ? "retrying structured batch" : "retrying",
            signal,
          );
        },
        onSplit: ({ itemCount, splitAt }) => {
          log.warn(
            `memory embeddings ${label} failed; splitting ${itemCount} inputs into ${Math.ceil(itemCount / splitAt)} batches of at most ${splitAt}`,
          );
        },
      });
    } catch (err) {
      signal?.throwIfAborted();
      if (!structured) {
        log.debug("memory embeddings: batch failed", {
          provider: provider.id,
          error: formatErrorMessage(err),
        });
      }
      this.markEmbeddingProviderFailure(err);
      throw createMemoryEmbeddingOperationError({
        operation: structured ? "structured-batch" : "batch",
        providerId: provider.id,
        cause: err,
      });
    }
  }

  private async waitForEmbeddingRetry(
    delayMs: number,
    action: string,
    signal?: AbortSignal,
  ): Promise<void> {
    log.warn(`memory embeddings retryable error; ${action} in ${delayMs}ms`);
    await sleepWithAbort(delayMs, signal);
  }

  private resolveEmbeddingTimeout(
    kind: "query" | "batch",
    provider: MemoryEmbeddingProvider | null = this.provider,
    providerRuntime: MemoryEmbeddingProviderRuntime | undefined = this.providerRuntime,
  ): number {
    const defaults = EMBEDDING_TIMEOUTS_MS[kind];
    const runtimeTimeoutMs =
      kind === "query"
        ? providerRuntime?.inlineQueryTimeoutMs
        : providerRuntime?.inlineBatchTimeoutMs;
    return typeof runtimeTimeoutMs === "number" && runtimeTimeoutMs > 0
      ? resolveTimerTimeoutMs(runtimeTimeoutMs, defaults.remote)
      : defaults[provider?.id === "local" ? "local" : "remote"];
  }

  protected async probeEmbeddingProvider(
    provider: MemoryEmbeddingProvider,
    providerRuntime: MemoryEmbeddingProviderRuntime | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    const timeoutMs = this.resolveEmbeddingTimeout("query", provider, providerRuntime);
    const deadlineControl = createMemorySearchDeadlineControl();
    try {
      await runEmbeddingOperationWithTimeout({
        timeoutMs,
        message: `memory embedding probe timed out after ${Math.round(timeoutMs / 1000)}s`,
        signal,
        deadlineControl,
        run: (operationSignal) =>
          embedMemoryQuery(provider, "ping", this.settings, {
            signal: operationSignal,
            [MEMORY_SEARCH_DEADLINE_CONTROL]: deadlineControl,
          }),
      });
    } catch (error) {
      // An interrupted check says nothing about the provider's health.
      if (provider === this.provider && !signal?.aborted) {
        this.markEmbeddingProviderFailure(error);
      }
      throw error;
    }
  }

  protected async embedQueryWithRetry(
    text: string,
    signal?: AbortSignal,
    providerOverride?: MemoryEmbeddingProvider,
    providerRuntimeOverride?: MemoryEmbeddingProviderRuntime,
    deadlineControl?: MemorySearchDeadlineControl,
  ): Promise<number[]> {
    const provider = providerOverride ?? this.provider;
    const providerRuntime = providerOverride ? providerRuntimeOverride : this.providerRuntime;
    if (!provider) {
      throw new Error("Cannot embed query in FTS-only mode (no embedding provider)");
    }
    try {
      return await runMemoryEmbeddingRetryLoop({
        profile: "query",
        run: async () => {
          signal?.throwIfAborted();
          const timeoutMs = this.resolveEmbeddingTimeout("query", provider, providerRuntime);
          log.debug("memory embeddings: query start", { provider: provider.id, timeoutMs });
          return await runEmbeddingOperationWithTimeout({
            timeoutMs,
            message: `memory embeddings query timed out after ${Math.round(timeoutMs / 1000)}s`,
            signal,
            deadlineControl,
            run: async (opSignal) =>
              await embedMemoryQuery(provider, text, this.settings, {
                signal: opSignal,
                ...(deadlineControl ? { [MEMORY_SEARCH_DEADLINE_CONTROL]: deadlineControl } : {}),
              }),
          });
        },
        signal,
        waitForRetry: async (delayMs) => {
          await this.waitForEmbeddingRetry(delayMs, "retrying query", signal);
        },
      });
    } catch (err) {
      throw createMemoryEmbeddingOperationError({
        operation: "query",
        providerId: provider.id,
        cause: err,
      });
    }
  }

  protected async withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    message: string,
  ): Promise<T> {
    return await runEmbeddingOperationWithTimeout({ timeoutMs, message, run: () => promise });
  }

  protected getIndexConcurrency(): number {
    const runtime = this.syncProviderGeneration
      ? this.syncProviderGeneration.kind === "semantic"
        ? this.syncProviderGeneration.runtime
        : undefined
      : this.providerRuntime;
    return resolveMemoryIndexConcurrency(this.batch, runtime);
  }

  private sourceReplacement(
    {
      prepared: { entry, source, chunks, retained, removedIds },
      embeddings,
      vectorReady,
    }: MemoryPreparedPublication,
    generation: MemorySyncProviderGeneration | null,
  ): MemorySourceIndexReplacement {
    return {
      entry: { path: entry.path, hash: entry.hash, mtimeMs: entry.mtimeMs, size: entry.size },
      chunks,
      embeddings,
      model: generation?.provider?.model ?? "fts-only",
      now: Date.now(),
      vectorReady,
      retained,
      removedIds,
      ...(source === "sessions"
        ? {
            source,
            agentId: this.agentId,
            sessionId: expectDefined(entry.sessionId, "memory index session identity"),
          }
        : { source }),
    };
  }

  private async writeChunkGroup(
    items: MemoryPreparedPublication[],
    generation: MemorySyncProviderGeneration | null,
  ): Promise<void> {
    const database = this.database;
    const sourceDatabase = generation?.database ?? this.publishedDatabase;
    await withMemoryWorkspaceLock(this.workspaceDir, async () => {
      const assertCurrent = () => {
        this.memoryFiles?.assertCurrent();
        if (
          this.closed ||
          database.closed ||
          !database.isOpen ||
          this.database !== database ||
          sourceDatabase !== this.publishedDatabase ||
          sourceDatabase.closed ||
          !sourceDatabase.isOpen ||
          (generation && this.syncProviderGeneration !== generation)
        ) {
          throw new Error("Memory source owner changed before replacement");
        }
      };
      const activeItems = [...items];
      const replacements = activeItems.map((item) => this.sourceReplacement(item, generation));
      const prepare = async (): Promise<boolean> => {
        for (let index = activeItems.length - 1; index >= 0; index--) {
          const { entry, source } = activeItems[index]!.prepared;
          if (
            source === "memory" &&
            !(await verifyMemoryIndexFile(
              replacements[index]!,
              entry.absPath,
              this.workspaceDir,
              this.settings.multimodal,
              this.memoryFiles,
            ))
          ) {
            this.dirty = true;
            log.debug("memory source changed while indexing; queued incremental retry", {
              path: entry.path,
            });
            // A changed file must not veto unrelated sources in the same transaction.
            activeItems.splice(index, 1);
            replacements.splice(index, 1);
          }
        }
        assertCurrent();
        return replacements.length > 0;
      };
      const batch =
        replacements.length > 1 && memoryPublicationGroup(replacements)
          ? replacements
          : expectDefined(replacements[0], "memory source publication");
      const published = await database.replaceSource(batch, assertCurrent, prepare);
      if (!published) {
        return;
      }
      for (const {
        prepared: { chunks },
        vectorReady,
      } of activeItems) {
        database.vectorDegradedWriteWarningShown = logMemoryVectorDegradedWrite({
          vectorEnabled: this.vector.enabled,
          vectorReady,
          chunkCount: chunks.length,
          warningShown: database.vectorDegradedWriteWarningShown,
          loadError: this.vector.loadError,
          warn: (message) => log.warn(message),
        });
      }
    }).catch((error: unknown) => {
      this.markFailedFullReindexRetry({
        memory: false,
        sessions: items.some((item) => item.prepared.source === "sessions"),
      });
      throw error;
    });
  }

  private async prepareIndexEntry(
    entry: MemoryIndexEntry,
    source: MemorySource,
    generation: MemorySyncProviderGeneration | null,
    retain = true,
  ): Promise<PreparedMemoryIndexEntry | null> {
    const kind = entry.kind;
    const prepare = async (): Promise<PreparedMemoryIndexEntry | null> => {
      if (kind === "multimodal") {
        const multimodalChunk: Awaited<
          ReturnType<NonNullable<typeof this.memoryFiles>["buildMultimodalChunk"]>
        > = await (this.memoryFiles?.buildMultimodalChunk ?? buildMultimodalChunkForIndexing)(
          entry,
        );
        if (!multimodalChunk) {
          this.dirty = true;
          await this.deleteIndexedFile(entry.path, source);
          return null;
        }
        const pathClassification = await resolveMemoryPathClassification({
          absolutePath: entry.absPath,
          source,
          workspaceDir: this.workspaceDir,
          readSource: this.memoryFiles ? multimodalChunk : undefined,
        });
        const chunk: IndexedMemoryChunk = {
          ...multimodalChunk.chunk,
          importance: null,
          triggers: null,
          projectKey: null,
        };
        chunk.provenance = resolveChunkProvenance(
          entry,
          source,
          chunk,
          pathClassification.originClass,
        );
        return {
          entry,
          source,
          chunks: [chunk],
          structuredInputBytes: multimodalChunk.structuredInputBytes,
        };
      }

      const settings = {
        entry: { path: entry.path, mtimeMs: entry.mtimeMs },
        chunking: this.settings.chunking,
        provider:
          generation?.kind === "semantic"
            ? { id: generation.provider.id, maxInputTokens: generation.provider.maxInputTokens }
            : undefined,
        hardMaxInputTokens: EMBEDDING_BATCH_MAX_TOKENS,
      };
      if (source === "sessions" && entry.streamSessionExport) {
        const prepared = await prepareSessionIndexSource(entry, settings, this.workspaceDir);
        this.dirty ||= !prepared;
        return prepared && { entry, source, chunks: prepared.chunks };
      }
      const read = await readMemoryIndexSource({
        absolutePath: entry.absPath,
        workspaceDir: this.workspaceDir,
        source,
        memoryFiles: this.memoryFiles,
      });
      if (!read) {
        this.dirty = true;
        return null;
      }
      const prepared = await prepareMemoryIndexInWorker({
        ...settings,
        source,
        content: read.content,
        pathClassification: read.pathClassification,
      });
      return {
        entry:
          prepared.contentHash !== undefined ? { ...entry, hash: prepared.contentHash } : entry,
        source,
        chunks: prepared.chunks,
      };
    };
    const preparedEntry =
      source === "sessions" && kind !== "multimodal" && entry.streamSessionExport
        ? await withMemoryWorkspacePreparation(this.workspaceDir, prepare)
        : await withMemoryWorkspaceLock(this.workspaceDir, prepare);
    if (!preparedEntry || !retain) {
      return preparedEntry;
    }
    const database = this.database;
    return await retainIndexedSessionChunks(preparedEntry, database, generation, () => {
      if (this.closed || database.closed || this.database !== database) {
        throw new Error("Memory source owner changed before delta planning");
      }
    });
  }

  protected override async indexFiles(
    items: MemoryIndexWorkItem[],
  ): Promise<MemoryIndexWorkItem[]> {
    if (items.length === 0) {
      return [];
    }
    this.beginSyncProviderGeneration();
    try {
      return await this.indexFilesWithGeneration(items, this.syncProviderGeneration);
    } finally {
      this.endSyncProviderGeneration();
    }
  }

  private async indexFilesWithGeneration(
    items: MemoryIndexWorkItem[],
    generation: MemorySyncProviderGeneration | null,
  ): Promise<MemoryIndexWorkItem[]> {
    const prepared: Array<{ work: MemoryIndexWorkItem; value: PreparedMemoryIndexEntry }> = [];
    let preparedRequestCount = 0;
    let next = 0;
    while (next < items.length && prepared.length < SOURCE_WIDE_BATCH_MAX_FILES) {
      if (this.shouldYieldSessionIndexing()) {
        return [...prepared.map((item) => item.work), ...items.slice(next)];
      }
      const work = items[next++]!;
      // Multimodal rejection has a source-specific recovery path.
      if (work.entry.kind === "multimodal") {
        await this.indexFileWithGeneration(work.entry, work.source, generation);
        continue;
      }
      const value = await this.prepareIndexEntry(work.entry, work.source, generation);
      if (value) {
        prepared.push({ work, value });
        preparedRequestCount += value.chunks.length;
        if (preparedRequestCount >= SOURCE_WIDE_BATCH_MAX_REQUESTS) {
          break;
        }
      }
    }
    if (this.shouldYieldSessionIndexing()) {
      return [...prepared.map((item) => item.work), ...items.slice(next)];
    }
    const candidates = prepared.flatMap(({ value }) =>
      value.chunks.map((chunk) => ({ chunk, entry: value.entry, source: value.source })),
    );
    let embeddings: number[][] = [];
    if (generation?.kind === "semantic" && candidates.length > 0) {
      const cached = await this.collectCachedEmbeddings(candidates, generation);
      if (!this.batch.enabled) {
        embeddings = await this.embedChunksInBatches(
          candidates,
          generation,
          EMBEDDING_BATCH_MAX_TOKENS,
          cached,
        );
      } else {
        const sourceWide = generation.runtime?.sourceWideBatchEmbed === true;
        const requestSizes = sourceWide
          ? Array.from(
              { length: Math.ceil(candidates.length / SOURCE_WIDE_BATCH_MAX_REQUESTS) },
              (_, index) =>
                Math.min(
                  SOURCE_WIDE_BATCH_MAX_REQUESTS,
                  candidates.length - index * SOURCE_WIDE_BATCH_MAX_REQUESTS,
                ),
            )
          : prepared.map((item) => item.value.chunks.length);
        const resolved = new Map(
          candidates.flatMap((candidate, index) =>
            cached.embeddings[index]?.length
              ? [[candidate.chunk.hash, cached.embeddings[index]!] as const]
              : [],
          ),
        );
        let offset = 0;
        const requests = requestSizes.map((size) => {
          const batchCandidates = candidates.slice(offset, offset + size);
          offset += size;
          return async () => {
            const known = batchCandidates.map(
              (candidate) => resolved.get(candidate.chunk.hash) ?? [],
            );
            const missing = known.flatMap((embedding, index) =>
              embedding.length > 0 ? [] : [index],
            );
            const batchEmbeddings = await this.embedChunksWithBatch(
              batchCandidates,
              batchCandidates[0]?.source ?? "unknown",
              generation,
              {},
              {
                embeddings: known,
                missing,
                missingCandidates: missing.map((index) => batchCandidates[index]!),
              },
            );
            for (const [index, candidate] of batchCandidates.entries()) {
              const embedding = batchEmbeddings[index];
              if (embedding?.length) {
                resolved.set(candidate.chunk.hash, embedding);
              }
            }
            return batchEmbeddings;
          };
        });
        embeddings = (
          await runWithConcurrency(requests, sourceWide ? 1 : this.getIndexConcurrency())
        ).flat();
      }
    }
    const sample = embeddings.find((embedding) => embedding.length > 0);
    const vectorReady = sample ? await this.ensureVectorReady(sample.length) : false;
    let offset = 0;
    let cursor = 0;
    while (cursor < prepared.length) {
      if (this.shouldYieldSessionIndexing()) {
        return [...prepared.slice(cursor).map((item) => item.work), ...items.slice(next)];
      }
      const group: MemoryPreparedPublication[] = [];
      const groupStart = offset;
      let rows = 0;
      while (cursor < prepared.length && group.length < SOURCE_PUBLICATION_MAX_FILES) {
        const item = prepared[cursor]!.value;
        const rowCount =
          item.chunks.length + (item.retained?.length ?? 0) + (item.removedIds?.length ?? 0);
        const publication = {
          prepared: item,
          embeddings: embeddings.slice(offset, offset + item.chunks.length),
          vectorReady,
        };
        if (
          group.length > 0 &&
          (group[0]!.prepared.source !== item.source ||
            rows + rowCount > SOURCE_PUBLICATION_MAX_ROWS ||
            !memoryPublicationGroup(
              [...group, publication].map((source) => this.sourceReplacement(source, generation)),
            ))
        ) {
          break;
        }
        group.push(publication);
        rows += rowCount;
        offset += item.chunks.length;
        cursor++;
      }
      await this.writeChunkGroup(group, generation);
      // Publication has settled; later groups must not retain completed vectors.
      // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- Completed slots are never read or mutated.
      embeddings.fill([], groupStart, offset);
      for (const item of group) {
        item.embeddings = [];
      }
    }
    return next < items.length
      ? await this.indexFilesWithGeneration(items.slice(next), generation)
      : [];
  }

  protected async indexFile(entry: MemoryIndexEntry, source: MemorySource): Promise<void> {
    this.beginSyncProviderGeneration();
    try {
      await this.indexFileWithGeneration(entry, source, this.syncProviderGeneration);
    } finally {
      this.endSyncProviderGeneration();
    }
  }

  private async indexFileWithGeneration(
    entry: MemoryIndexEntry,
    source: MemorySource,
    generation: MemorySyncProviderGeneration | null,
    retain = true,
  ): Promise<void> {
    // Multimodal files require an embedding provider; skip in FTS-only mode.
    if (generation?.kind !== "semantic" && entry.kind === "multimodal") {
      return;
    }
    const prepared = await this.prepareIndexEntry(entry, source, generation, retain);
    if (!prepared) {
      return;
    }
    // An unchanged or truncated session has nothing to embed.
    if (generation?.kind !== "semantic" || prepared.chunks.length === 0) {
      return await this.writeChunkGroup(
        [{ prepared, embeddings: [], vectorReady: false }],
        generation,
      );
    }

    let embeddings: number[][];
    try {
      const candidates = prepared.chunks.map((chunk) => ({
        chunk,
        entry: prepared.entry,
        source: prepared.source,
      }));
      embeddings = await this.embedChunksWithBatch(candidates, source, generation);
    } catch (err) {
      const message = formatErrorMessage(err);
      if (
        entry.kind === "multimodal" &&
        /(413|payload too large|request too large|input too large|too many tokens|input limit|request size)/i.test(
          message,
        )
      ) {
        log.warn("memory embeddings: skipping multimodal file rejected as too large", {
          path: entry.path,
          bytes: prepared.structuredInputBytes,
          provider: generation.provider.id,
          model: generation.provider.model,
          error: message,
        });
        return await this.writeChunkGroup(
          [{ prepared: { ...prepared, chunks: [] }, embeddings: [], vectorReady: false }],
          generation,
        );
      }
      throw err;
    }
    const sample = embeddings.find((embedding) => embedding.length > 0);
    const vectorReady = sample ? await this.ensureVectorReady(sample.length) : false;
    await this.writeChunkGroup([{ prepared, embeddings, vectorReady }], generation);
  }
}
