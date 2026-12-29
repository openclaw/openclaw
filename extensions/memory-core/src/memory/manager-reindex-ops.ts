import { randomUUID } from "node:crypto";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  createSubsystemLogger,
  resolveUserPath,
} from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { resolveEmbeddingInputFormatVersion } from "openclaw/plugin-sdk/memory-core-host-engine-indexing";
import {
  MEMORY_CHUNKING_VERSION,
  type MemorySyncParams,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { withMemoryWorkspaceLock } from "../memory-workspace-lock.js";
import { MemoryIndexDatabase } from "./manager-database-context.js";
import { cleanupAgedMemoryReindexTempFiles, removeMemoryDatabaseFiles } from "./manager-db.js";
import { withMemoryIndexGeneration } from "./manager-index-generation-lease.js";
import {
  publishPostgresMemoryStage,
  withPostgresMemoryReindex,
} from "./manager-postgres-reindex.js";
import {
  MEMORY_INDEX_PROVENANCE_VERSION,
  resolveConfiguredSourcesForMeta,
  type MemoryIndexMeta,
} from "./manager-reindex-state.js";
import { MEMORY_INDEX_META_KEY } from "./manager-retrieval-read.js";
import { readMemoryShadowIdentity } from "./manager-shadow-task.js";
import { MemoryManagerSourceSyncOps } from "./manager-source-sync-ops.js";
import type {
  MemoryReindexProgress,
  MemoryReindexRetryState,
  MemorySyncProgressState,
} from "./manager-sync-base.js";
import {
  MemoryBackgroundRebuildInterruptedError,
  hasTargetedSessionSyncParams,
  memorySessionSyncTargetKey,
} from "./manager-sync-control.js";

const log = createSubsystemLogger("memory");

export abstract class MemoryManagerReindexOps extends MemoryManagerSourceSyncOps {
  private reindexState?: {
    shadow: MemoryIndexDatabase;
    tempDbPath: string;
    originalDatabase: MemoryIndexDatabase;
    originalRevision: number;
    preserveSessions: boolean;
    originalRetryState: MemoryReindexRetryState;
    providerKey: string | null;
    publishedIdentity: string | null;
    progress: MemoryReindexProgress;
    startedAt: number;
  };

  protected override get reindexProgress(): MemoryReindexProgress | undefined {
    return this.reindexState?.progress;
  }

  protected async discardReindex(): Promise<void> {
    const state = this.reindexState;
    if (!state) {
      return;
    }
    try {
      if (state.progress.cachePrunePending) {
        await this.withPublishedDatabase(() => this.pruneEmbeddingCacheIfNeeded(true));
      }
    } finally {
      await state.shadow.closeShadow();
      this.reindexState = undefined;
      if (!state.shadow.postgresStageId) {
        state.shadow.assertShadowPath();
        await removeMemoryDatabaseFiles(state.tempDbPath);
      }
    }
  }

  protected async resumeReindex(params?: MemorySyncParams): Promise<boolean> {
    if (this.reindexState) {
      const state = this.reindexState;
      if (
        state.shadow.closed ||
        state.providerKey !== (this.syncProviderGeneration?.providerKey ?? this.providerKey) ||
        state.publishedIdentity !== this.publishedDatabase.facts.serialized ||
        (params?.force && !hasTargetedSessionSyncParams(params))
      ) {
        this.adoptReindexRetryState(state.originalRetryState);
        this.markFailedFullReindexRetry({
          memory: this.sources.has("memory"),
          sessions: this.sources.has("sessions"),
        });
        await this.discardReindex();
      } else {
        for (const file of params?.archiveFiles ?? []) {
          state.progress.changedSessionFiles.add(file);
        }
        for (const target of params?.sessions ?? []) {
          state.progress.changedSessionTargets.set(memorySessionSyncTargetKey(target), target);
        }
        return true;
      }
    }
    return false;
  }

  protected async runInPlaceReindex(
    progress?: MemorySyncProgressState,
    preserveSessions = this.reindexState?.preserveSessions ?? false,
    postgresStage?: MemoryIndexDatabase,
  ): Promise<void> {
    this.cliSignal?.throwIfAborted();
    if (this.publishedDatabase.admission?.engine === "postgres" && !postgresStage) {
      return withPostgresMemoryReindex(this.publishedDatabase, (stage) =>
        this.runInPlaceReindex(progress, preserveSessions, stage),
      );
    }
    const dbPath = resolveUserPath(this.settings.store.databasePath);
    const resuming = this.reindexState;
    const tempDbPath = resuming?.tempDbPath ?? `${dbPath}.memory-reindex-${randomUUID()}`;
    const originalDatabase = resuming?.originalDatabase ?? this.database;
    const originalRetryState = resuming?.originalRetryState ?? this.snapshotReindexRetryState();
    const withEmbeddings = this.syncProviderGeneration?.kind === "semantic";
    const weightsChanged = this.syncProviderGeneration?.provider?.weightsChanged;
    const shouldRetryMemoryOnFailure = this.sources.has("memory");
    const shouldRetrySessionsOnFailure = this.shouldSyncSessions(undefined, true);
    let suspended = false;
    try {
      if (!postgresStage && !resuming) {
        await cleanupAgedMemoryReindexTempFiles(dbPath);
      }
      this.cliSignal?.throwIfAborted();
      const originalRevision = resuming?.originalRevision ?? this.database.facts.revision;
      const shadow =
        resuming?.shadow ??
        postgresStage ??
        (await MemoryIndexDatabase.openShadow(tempDbPath, this.settings.store.vector.enabled));
      const state = (this.reindexState ??= {
        shadow,
        tempDbPath,
        originalDatabase,
        originalRevision,
        preserveSessions,
        originalRetryState,
        providerKey: this.syncProviderGeneration?.providerKey ?? this.providerKey,
        publishedIdentity: originalDatabase.facts.serialized,
        startedAt: Date.now(),
        progress: {
          memoryComplete: false,
          cachePrunePending: false,
          completedSessionFiles: new Set(),
          changedSessionFiles: new Set(),
          changedSessionTargets: new Map(),
          yielded: false,
        },
      });
      state.progress.yielded = false;
      if (!resuming) {
        shadow.vector.enabled = this.vector.enabled;
        shadow.vector.extensionPath = this.vector.extensionPath;
        shadow.fts.enabled = this.fts.enabled;
      }
      const rebuilt = await this.withReindexDatabase(shadow, async () => {
        this.cliSignal?.throwIfAborted();
        if (!resuming) {
          await shadow.admitSchema({
            cacheEnabled: this.cache.enabled,
            ftsEnabled: shadow.fts.enabled,
            ftsTokenizer: this.settings.store.fts.tokenizer,
            fresh: postgresStage ? undefined : true,
          });
        }
        let memoryWatchGeneration: number;
        do {
          memoryWatchGeneration = this.memoryWatchGeneration;
          await this.executeSourceSync({
            shouldSyncMemory:
              shouldRetryMemoryOnFailure && (!state.progress.memoryComplete || this.dirty),
            shouldSyncSessions: shouldRetrySessionsOnFailure,
            needsFullReindex: false,
            needsFullSessionReindex: true,
            progress,
          });
          if (state.progress.yielded) {
            suspended = true;
            return undefined;
          }
        } while (
          shadow.supportsReindexSuspension &&
          (this.memoryWatchGeneration !== memoryWatchGeneration ||
            state.progress.changedSessionFiles.size ||
            state.progress.changedSessionTargets.size)
        );
        const syncProvider = this.syncProviderGeneration
          ? this.syncProviderGeneration.provider
          : this.provider;
        const savedDims = preserveSessions ? originalDatabase.facts.meta?.vectorDims : undefined;
        if (savedDims && !shadow.facts.hasIndexedChunks) {
          await this.ensureVectorReady(savedDims);
        }
        const vectorIndexComplete =
          syncProvider === null || !shadow.facts.hasIndexedChunks || this.vector.available === true;
        const indexedSources = new Set(this.sources);
        if (
          preserveSessions &&
          (await originalDatabase.readSourceState({ source: "sessions" })).length > 0
        ) {
          indexedSources.add("sessions");
        }
        const nextMeta: MemoryIndexMeta = {
          model: syncProvider?.model ?? "fts-only",
          provider: syncProvider?.id ?? "none",
          providerKey: this.syncProviderGeneration
            ? this.syncProviderGeneration.providerKey
            : this.providerKey!,
          sources: resolveConfiguredSourcesForMeta(indexedSources),
          scopeHash: this.resolveConfiguredMemoryScopeHash(),
          chunkTokens: this.settings.chunking.tokens,
          chunkOverlap: this.settings.chunking.overlap,
          chunkingVersion: MEMORY_CHUNKING_VERSION,
          embeddingInputFormatVersion: resolveEmbeddingInputFormatVersion(
            syncProvider?.model ?? "",
          ),
          ftsTokenizer: this.settings.store.fts.tokenizer,
          provenanceVersion: MEMORY_INDEX_PROVENANCE_VERSION,
        };
        const embeddingDimensions =
          this.syncProviderGeneration?.kind === "semantic"
            ? this.syncProviderGeneration.embeddingDimensions
            : undefined;
        if (savedDims) {
          nextMeta.vectorDims = savedDims;
        } else if (embeddingDimensions) {
          nextMeta.vectorDims = embeddingDimensions;
        } else if (this.vector.available && this.vector.dims) {
          nextMeta.vectorDims = this.vector.dims;
        }

        this.cliSignal?.throwIfAborted();
        await this.database.writeMetadata(nextMeta);
        return {
          nextMeta,
          vectorIndexComplete,
        };
      });
      if (!rebuilt) {
        return;
      }
      await shadow.closeShadow();

      const publication = { kind: "write", signal: this.cliSignal } as const;
      await withMemoryWorkspaceLock(this.workspaceDir, async () => {
        await withMemoryIndexGeneration(dbPath, publication, async () => {
          this.cliSignal?.throwIfAborted();
          const assertCurrent = () => {
            weightsChanged?.throwIfAborted();
            if (
              this.closed ||
              this.publishedDatabase !== originalDatabase ||
              !originalDatabase.isOpen ||
              (!postgresStage && originalDatabase.readOnly)
            ) {
              throw new Error("Memory publication owner changed before reindex publication");
            }
            if (!postgresStage) {
              shadow.assertShadowPath();
            }
          };
          if (postgresStage) {
            await publishPostgresMemoryStage(
              this.publishedDatabase,
              postgresStage,
              originalRevision,
              rebuilt.vectorIndexComplete,
              preserveSessions,
              assertCurrent,
              this.cliSignal,
            );
            return;
          }
          await this.publishedDatabase.publishShadow(
            {
              sourcePath: tempDbPath,
              sourceIdentity: readMemoryShadowIdentity(tempDbPath),
              metaKey: MEMORY_INDEX_META_KEY,
              expectedRevision: originalRevision,
              sourceSchema: shadow.searchSchema,
              vectorIndexComplete: rebuilt.vectorIndexComplete,
              preserveSessions,
              extensionPath: shadow.vector.extensionPath,
            },
            assertCurrent,
            this.cliSignal ? { signal: this.cliSignal } : undefined,
          );
        });
      });

      this.resetVectorState(rebuilt.vectorIndexComplete);
      this.fts.available = shadow.fts.available;
      this.fts.loadError = shadow.fts.loadError;
      this.vector.dims = rebuilt.nextMeta.vectorDims;
      await this.retirePublishedEmbeddingCacheRows({ writtenSince: state.startedAt });
      await this.retirePublishedEmbeddingCacheRows({ writtenBefore: state.startedAt });
      await this.pruneEmbeddingCacheIfNeeded(true);
      state.progress.cachePrunePending = false;
      this.clearFullReindexRetryBackoff();
    } catch (err) {
      this.adoptReindexRetryState(originalRetryState);
      weightsChanged?.throwIfAborted();
      this.markFailedFullReindexRetry({
        memory: shouldRetryMemoryOnFailure,
        sessions: shouldRetrySessionsOnFailure,
      });
      if (!this.cliSignal?.aborted && !(err instanceof MemoryBackgroundRebuildInterruptedError)) {
        this.recordFullReindexFailure(withEmbeddings);
      }
      throw err;
    } finally {
      try {
        if (!suspended) {
          await this.discardReindex();
        }
      } catch (err) {
        log.warn(`failed to remove memory reindex shadow database: ${formatErrorMessage(err)}`);
      }
    }
  }
}
