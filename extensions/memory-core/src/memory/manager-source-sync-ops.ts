import { createSubsystemLogger } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { hashText } from "openclaw/plugin-sdk/memory-core-host-engine-indexing";
import {
  sessionPathForSessionIdentity,
  streamSessionEntries,
  streamSessionEntry,
  type SessionEntrySummary,
  type SessionTranscriptCorpusEntry,
} from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import {
  runWithConcurrency,
  type MemorySource,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import {
  listHistoricalMemoryArtifactWrites,
  normalizeMemoryArtifactRelativePath,
} from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import { withMemoryWorkspaceLock } from "../memory-workspace-lock.js";
import { MemoryIndexRevisionConflictError } from "./manager-db-kernel.js";
import type { MemoryIndexEntry } from "./manager-index-preparation.js";
import { readMemoryIndexSource } from "./manager-index-source.js";
import { MemoryManagerSessionSyncOps } from "./manager-session-sync-ops.js";
import {
  isMemorySessionIndexable,
  resolveMemorySessionSyncPlan,
} from "./manager-session-sync-state.js";
import {
  createUnreadableMemoryRowRetention,
  describeUnreadableMemoryDirectory,
  describeUnreadableMemoryFile,
  resolveMemorySourceFileEntries,
  type MemorySourceFileStateRow,
  type UnreadableMemoryDirectories,
} from "./manager-source-state.js";
import type {
  MemoryIndexWorkItem,
  MemorySourceSyncPlan,
  MemorySyncProgressState,
} from "./manager-sync-base.js";

const SOURCE_SYNC_YIELD_INTERVAL_MS = 12;
const SOURCE_WIDE_SESSION_INDEX_FLUSH_FILES = 128;
const log = createSubsystemLogger("memory");

function createSourceSyncYield(total: number): () => Promise<void> {
  let completed = 0;
  let workStartedAt = performance.now();
  let pendingYield: Promise<void> | undefined;
  return async () => {
    completed += 1;
    if (
      !pendingYield &&
      completed < total &&
      performance.now() - workStartedAt >= SOURCE_SYNC_YIELD_INTERVAL_MS
    ) {
      pendingYield = new Promise<void>((resolve) => {
        setImmediate(() => {
          workStartedAt = performance.now();
          pendingYield = undefined;
          resolve();
        });
      });
    }
    if (pendingYield) {
      await pendingYield;
    }
  };
}

export abstract class MemoryManagerSourceSyncOps extends MemoryManagerSessionSyncOps {
  protected reportedUnreadableDirectories: UnreadableMemoryDirectories = new Map();
  protected reportedUnreadableFiles: ReadonlyMap<string, string> = new Map();
  protected async deleteIndexedFile(
    pathname: string,
    source: MemorySource,
    expectedHash?: string | null,
  ): Promise<void> {
    await withMemoryWorkspaceLock(this.workspaceDir, async () => {
      const database = this.database;
      const assertCurrent = () => {
        if (
          this.closed ||
          database.closed ||
          database.readOnly ||
          !database.isOpen ||
          this.database !== database
        ) {
          throw new Error("Memory source owner changed before deletion");
        }
      };
      const capturedHash =
        expectedHash === undefined
          ? await database.read(
              { type: "source.hash", input: { path: pathname, source } },
              assertCurrent,
            )
          : (expectedHash ?? undefined);
      assertCurrent();
      await database.deleteSource(
        { path: pathname, source, expectedHash: capturedHash },
        assertCurrent,
      );
    });
  }

  protected async deleteStaleSourceFiles(
    source: MemorySource,
    rows: MemorySourceFileStateRow[],
    activePaths: Set<string> | null,
    retainedBy?: (rowPath: string) => string | undefined,
  ): Promise<void> {
    if (activePaths === null) {
      return;
    }
    const yieldAfterRow = createSourceSyncYield(rows.length);
    for (const row of rows) {
      this.cliSignal?.throwIfAborted();
      try {
        if (!activePaths.has(row.path) && retainedBy?.(row.path) === undefined) {
          await this.deleteIndexedFile(row.path, source, row.hash);
        }
      } finally {
        await yieldAfterRow();
      }
    }
  }

  protected override async syncMemoryFiles(params: {
    needsFullReindex: boolean;
    progress?: MemorySyncProgressState;
    deferIndex?: boolean;
  }): Promise<MemorySourceSyncPlan | undefined> {
    this.clearMemoryRetryState();

    const unreadableDirectories = new Map<string, string | undefined>();
    const unreadableFiles = new Map<string, string>();
    const fileEntries = await resolveMemorySourceFileEntries({
      signal: this.cliSignal,
      files: this.memoryFiles,
      workspaceDir: this.workspaceDir,
      settings: this.settings,
      concurrency: this.getIndexConcurrency(),
      onUnreadableDirectory: (directory, code) => unreadableDirectories.set(directory, code),
      onUnreadableFile: (file, code) => unreadableFiles.set(file, code),
    });
    const listedPaths = new Set(fileEntries.map((entry) => entry.path));
    const retainedBy = createUnreadableMemoryRowRetention({
      workspaceDir: this.workspaceDir,
      settings: this.settings,
      unreadableDirectories,
      unreadableFiles,
      listedPaths,
    });
    if (
      (unreadableDirectories.size || unreadableFiles.size) &&
      this.database !== this.publishedDatabase
    ) {
      for (const row of await this.publishedDatabase.readSourceState({ source: "memory" })) {
        const directory = retainedBy(row.path);
        if (directory !== undefined) {
          if (unreadableFiles.has(directory)) {
            throw new Error(
              `memory index rebuild stopped: memory file "${directory}" cannot be read (${unreadableFiles.get(directory)}) and has indexed notes, so rebuilding would remove them. Make the file readable or remove it from the memory paths, then rebuild.`,
            );
          }
          const code = unreadableDirectories.get(directory);
          throw new Error(
            `memory index rebuild stopped: memory folder "${directory || "."}" cannot be read${code ? ` (${code})` : ""} and has indexed notes such as ${row.path}, so rebuilding would remove them. Make the folder readable or remove it from the memory paths, then rebuild.`,
          );
        }
      }
    }
    for (const [directory, code] of unreadableDirectories) {
      if (!this.reportedUnreadableDirectories.has(directory)) {
        log.warn(`memory sync: ${describeUnreadableMemoryDirectory(directory, code)}`);
      }
    }
    this.reportedUnreadableDirectories = unreadableDirectories;
    for (const [file, code] of unreadableFiles) {
      if (!this.reportedUnreadableFiles.has(file)) {
        log.warn(`memory sync: ${describeUnreadableMemoryFile(file, code)}`);
      }
    }
    this.reportedUnreadableFiles = unreadableFiles;
    log.debug("memory sync: indexing memory files", {
      files: fileEntries.length,
      needsFullReindex: params.needsFullReindex,
      batch: this.batch.enabled,
      concurrency: this.getIndexConcurrency(),
    });
    const existingRows = await this.database.readSourceState({
      source: "memory",
      includeFileQuarantine: true,
    });
    this.cliSignal?.throwIfAborted();
    const existingByPath = new Map(existingRows.map((row) => [row.path, row]));
    const isFileQuarantine = (row: MemorySourceFileStateRow) =>
      row.fileQuarantine && normalizeMemoryArtifactRelativePath(row.path) !== undefined;
    const retainedHistory = existingRows.some(isFileQuarantine)
      ? await listHistoricalMemoryArtifactWrites({
          workspaceDir: this.workspaceDir,
          resourceId: this.memoryFiles ? undefined : null,
        }).catch((error: unknown) => {
          log.warn("memory sync: retained file provenance is unavailable: " + String(error));
          return undefined;
        })
      : [];
    const historicalQuarantine = new Set(
      retainedHistory
        ?.filter((entry) => entry.provenance.originClass === "untrusted")
        .map((entry) => JSON.stringify([entry.relativePath, entry.provenance.fileHash])),
    );
    if (params.progress) {
      params.progress.total += fileEntries.length;
      params.progress.report({
        completed: params.progress.completed,
        total: params.progress.total,
        label: this.batch.enabled ? "Indexing memory files (batch)..." : "Indexing memory files…",
      });
    }

    const deleteStaleRows = () =>
      this.deleteStaleSourceFiles("memory", existingRows, listedPaths, retainedBy);

    const indexItems: MemoryIndexWorkItem[] = [];
    for (const entry of fileEntries) {
      this.cliSignal?.throwIfAborted();
      const existing = existingByPath.get(entry.path);
      if (!params.needsFullReindex && existing?.hash === entry.hash) {
        const fileQuarantine = isFileQuarantine(existing);
        const repairCandidate =
          fileQuarantine &&
          typeof existing.mtime === "number" &&
          entry.kind !== "multimodal" &&
          historicalQuarantine.has(JSON.stringify([entry.path, entry.hash]));
        const indexedSource = repairCandidate
          ? await readMemoryIndexSource({
              absolutePath: entry.absPath,
              workspaceDir: this.workspaceDir,
              source: "memory",
              memoryFiles: this.memoryFiles,
            })
          : undefined;
        const restoreProvenance =
          indexedSource?.pathClassification.originClass === "agent" &&
          hashText(indexedSource.content) === entry.hash;
        const unresolvedRepair =
          (fileQuarantine && retainedHistory === undefined) ||
          (repairCandidate && !restoreProvenance);
        if (unresolvedRepair) {
          this.dirty = true;
        }
        const refreshMetadata =
          (!fileQuarantine || restoreProvenance) &&
          (existing.mtime !== entry.mtimeMs || existing.size !== entry.size);
        if (restoreProvenance || refreshMetadata) {
          await withMemoryWorkspaceLock(this.workspaceDir, async () => {
            this.cliSignal?.throwIfAborted();
            const database = this.database;
            const assertCurrent = () => this.assertDatabaseMutationCurrent(database);
            assertCurrent();
            if (restoreProvenance && typeof existing.mtime === "number") {
              const restored = await database.restoreFileProvenance(
                {
                  path: entry.path,
                  expectedHash: entry.hash,
                  observedAt: Math.max(0, Math.floor(existing.mtime)),
                },
                assertCurrent,
              );
              if (!restored) {
                return;
              }
            }
            if (
              refreshMetadata &&
              !(await database.refreshSourceState(
                {
                  path: entry.path,
                  source: "memory",
                  hash: entry.hash,
                  mtime: entry.mtimeMs,
                  size: entry.size,
                  expectedHash: existing.hash,
                },
                assertCurrent,
              ))
            ) {
              throw new MemoryIndexRevisionConflictError(
                `Memory source ${entry.path} changed during metadata refresh; retry incremental sync.`,
              );
            }
          });
        }
        this.advanceSyncProgress(params.progress);
        continue;
      }
      indexItems.push({ entry, source: "memory" });
    }
    if (this.batch.enabled) {
      if (params.deferIndex) {
        return { indexItems, finalize: deleteStaleRows };
      }
      await this.indexQueuedFiles(indexItems, params.progress);
    } else {
      const tasks = indexItems.map(({ entry }) => async () => {
        this.cliSignal?.throwIfAborted();
        await this.indexFile(entry, "memory");
        this.advanceSyncProgress(params.progress);
      });
      await runWithConcurrency(tasks, this.getIndexConcurrency());
    }

    await deleteStaleRows();
    return undefined;
  }

  protected override async syncArchiveFiles(params: {
    needsFullReindex: boolean;
    targetArchiveFiles?: string[];
    corpusEntries?: readonly SessionTranscriptCorpusEntry[];
    progress?: MemorySyncProgressState;
    prefixIndexItems?: MemoryIndexWorkItem[];
  }): Promise<void> {
    const rebuild = this.reindexProgress;
    if (rebuild && (rebuild.changedSessionFiles.size || rebuild.changedSessionTargets.size)) {
      const priorCorpus = rebuild.corpusEntries ?? [];
      const changedFiles = [
        ...(this.normalizeTargetArchiveFiles([...rebuild.changedSessionFiles], priorCorpus, true) ??
          []),
        ...this.resolveArchiveFilesForSyncTargets(
          rebuild.changedSessionTargets.values(),
          priorCorpus,
        ),
      ];
      for (const file of changedFiles) {
        rebuild.completedSessionFiles.delete(file);
      }
      rebuild.corpusEntries = undefined;
      for (const file of rebuild.changedSessionFiles) {
        this.sessionPendingFiles.delete(file);
      }
      for (const key of rebuild.changedSessionTargets.keys()) {
        this.sessionPendingTargets.delete(key);
      }
      rebuild.changedSessionFiles.clear();
      rebuild.changedSessionTargets.clear();
    }
    const corpusEntries =
      params.corpusEntries ?? rebuild?.corpusEntries ?? (await this.listSessionCorpusEntries());
    if (rebuild) {
      rebuild.corpusEntries = corpusEntries;
    }
    const targetArchiveFiles = params.needsFullReindex
      ? null
      : this.normalizeTargetArchiveFiles(params.targetArchiveFiles, corpusEntries, true);
    const corpusEntryByPath = new Map<string, SessionTranscriptCorpusEntry>(
      corpusEntries.map((entry) => [entry.sessionFile, entry]),
    );
    const corpusEntryForPath = (file: string): SessionTranscriptCorpusEntry => {
      const entry = corpusEntryByPath.get(file);
      if (!entry) {
        throw new Error(`Missing session corpus entry for ${file}`);
      }
      return entry;
    };
    const allFiles = targetArchiveFiles
      ? Array.from(targetArchiveFiles)
      : corpusEntries.map((entry) => entry.sessionFile);
    const files = rebuild
      ? allFiles.filter((file) => !rebuild.completedSessionFiles.has(file))
      : allFiles;
    const sessionPlan = resolveMemorySessionSyncPlan({
      needsFullReindex: params.needsFullReindex,
      files: allFiles,
      targetSessionFiles: targetArchiveFiles,
      existingRows: targetArchiveFiles
        ? null
        : await this.database.readSourceState({
            source: "sessions",
          }),
      sessionPathForFile: (file) => this.sessionPathForCorpusEntry(corpusEntryForPath(file)),
    });
    const { activePaths, existingRows, indexAll } = sessionPlan;
    const sourceRows = new Map(
      (
        existingRows ??
        (await this.database.readSourceState({
          source: "sessions",
          paths: files.map((file) => this.sessionPathForCorpusEntry(corpusEntryForPath(file))),
        }))
      ).map((row) => [row.path, row]),
    );
    log.debug("memory sync: indexing session files", {
      files: files.length,
      indexAll,
      dirtyFiles: this.sessionsDirtyFiles.size,
      targetedFiles: targetArchiveFiles?.size ?? 0,
      batch: this.batch.enabled,
      concurrency: this.getIndexConcurrency(),
    });
    if (params.progress) {
      params.progress.total += files.length;
      params.progress.report({
        completed: params.progress.completed,
        total: params.progress.total,
        label: this.batch.enabled ? "Indexing session files (batch)..." : "Indexing session files…",
      });
    }

    const yieldAfterSessionFile = createSourceSyncYield(files.length);
    const deleteStaleRows = () =>
      this.deleteStaleSourceFiles("sessions", existingRows ?? [], activePaths);
    const deleteTargetArchiveStaleLiveRows = async () => {
      if (!targetArchiveFiles) {
        return;
      }
      const activeCorpusPaths = new Set(
        corpusEntries
          .filter((entry) => entry.transcriptSource === "sqlite")
          .map((entry) => this.sessionPathForCorpusEntry(entry)),
      );
      const staleLivePaths = Array.from(targetArchiveFiles)
        .flatMap((file) => {
          const { agentId, sessionId } = corpusEntryForPath(file);
          return [
            sessionPathForSessionIdentity(agentId, sessionId),
            this.legacyExtensionlessSessionPathForIdentity(agentId, sessionId),
          ];
        })
        .filter((pathname) => !activeCorpusPaths.has(pathname));
      const existingSessionHashes = new Map(
        (
          await this.database.readSourceState({
            source: "sessions",
            paths: staleLivePaths,
          })
        ).map((row) => [row.path, row.hash]),
      );
      for (const staleLivePath of staleLivePaths) {
        if (!existingSessionHashes.has(staleLivePath)) {
          continue;
        }
        await this.deleteIndexedFile(
          staleLivePath,
          "sessions",
          existingSessionHashes.get(staleLivePath),
        );
      }
    };
    const resolveSessionIndexEntry = async (
      absPath: string,
      entry: SessionEntrySummary | null,
    ): Promise<MemoryIndexEntry | null> => {
      if (!entry) {
        this.advanceSyncProgress(params.progress);
        return null;
      }
      if (!isMemorySessionIndexable(entry)) {
        if (!this.database.isShadow || sourceRows.has(entry.path)) {
          await this.deleteIndexedFile(
            entry.path,
            "sessions",
            sourceRows.get(entry.path)?.hash ?? null,
          );
        }
        this.advanceSyncProgress(params.progress);
        return null;
      }
      const database = this.database;
      const assertCurrent = () => {
        if (this.closed || !database.isOpen || this.database !== database) {
          throw new Error("Memory source owner changed during hash lookup");
        }
      };
      const existing = sourceRows.get(entry.path);
      const existingHash = existing?.hash;
      const hash =
        entry.revisionMs === undefined ? entry.hash : `sqlite:${entry.revisionMs}:${entry.hash}`;
      const existingContentHash = existingHash?.startsWith("sqlite:")
        ? existingHash.slice(existingHash.lastIndexOf(":") + 1)
        : existingHash;
      if (
        !params.needsFullReindex &&
        existing !== undefined &&
        existingContentHash === entry.hash
      ) {
        if (
          (existing.hash !== hash ||
            existing.mtime !== entry.mtimeMs ||
            existing.size !== entry.size) &&
          !(await database.refreshSourceState(
            {
              path: entry.path,
              hash,
              mtime: entry.mtimeMs,
              size: entry.size,
              expectedHash: existing.hash,
            },
            assertCurrent,
          ))
        ) {
          throw new MemoryIndexRevisionConflictError(
            `Memory session source ${entry.path} changed during metadata refresh; retry incremental sync.`,
          );
        }
        this.advanceSyncProgress(params.progress);
        return null;
      }
      const corpusEntry = corpusEntryForPath(absPath);
      const options = this.buildSessionEntryOptions(corpusEntry);
      return Object.assign(entry, {
        hash,
        sessionId: corpusEntry.sessionId,
        streamSessionExport: (stream: Parameters<typeof streamSessionEntry>[2]) =>
          streamSessionEntry(absPath, options, stream, this.cliSignal),
      });
    };
    const syncFiles = async (batch: string[]) => {
      const signal = this.cliSignal;
      signal?.throwIfAborted();
      const selected = batch.filter((file) => {
        if (indexAll || this.sessionsDirtyFiles.has(file)) {
          return true;
        }
        this.advanceSyncProgress(params.progress);
        return false;
      });
      const entries = await streamSessionEntries(
        selected.map((absPath) => ({
          absPath,
          options: this.buildSessionEntryOptions(corpusEntryForPath(absPath)),
        })),
        signal,
      );
      return await runWithConcurrency(
        selected.map((absPath, index) => async () => {
          try {
            this.cliSignal?.throwIfAborted();
            const entry = await resolveSessionIndexEntry(absPath, entries[index] ?? null);
            if (!entry) {
              rebuild?.completedSessionFiles.add(absPath);
            }
            return entry;
          } finally {
            await yieldAfterSessionFile();
          }
        }),
        this.getIndexConcurrency(),
      );
    };
    const deferItems = (items: MemoryIndexWorkItem[]) => {
      if (items.some((item) => item.source === "memory")) {
        this.dirty = true;
      }
      this.deferSessionIndexFiles(
        items.filter((item) => item.source === "sessions").map((item) => item.entry.absPath),
        corpusEntries,
      );
    };

    {
      const pendingIndexItems = [...(params.prefixIndexItems ?? [])];
      const flushPendingIndexItems = async () => {
        if (pendingIndexItems.length === 0) {
          return false;
        }
        const current = pendingIndexItems.splice(0);
        const sources = new Set(current.map((item) => item.source));
        const remaining = await this.indexQueuedFiles(
          current,
          params.progress,
          sources.size > 1 ? "Indexing memory sources (batch)..." : undefined,
        );
        if (remaining.length > 0) {
          deferItems(remaining);
          return true;
        }
        return false;
      };

      const groupSize = this.syncIsBackground ? 8 : SOURCE_WIDE_SESSION_INDEX_FLUSH_FILES;
      for (let start = 0; start < files.length; start += groupSize) {
        if (this.shouldYieldSessionIndexing()) {
          deferItems(pendingIndexItems);
          this.deferSessionIndexFiles(files.slice(start), corpusEntries);
          return;
        }
        const fileBatch = files.slice(start, start + groupSize);
        const dirtyEntries = (await syncFiles(fileBatch)).filter((entry) => entry !== null);
        pendingIndexItems.push(
          ...dirtyEntries.map((entry): MemoryIndexWorkItem => ({
            entry,
            source: "sessions",
          })),
        );
        if (pendingIndexItems.length >= groupSize) {
          if (await flushPendingIndexItems()) {
            this.deferSessionIndexFiles(files.slice(start + groupSize), corpusEntries);
            return;
          }
        }
      }

      if (await flushPendingIndexItems()) {
        return;
      }
    }

    await deleteTargetArchiveStaleLiveRows();
    await deleteStaleRows();
  }
}
