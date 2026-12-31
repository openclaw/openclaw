import { materializeErrorStack } from "openclaw/plugin-sdk/error-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import type { MemorySyncParams } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { raceWithTimeout, resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { LocalMemoryFileWatcher } from "./local-file-watcher.js";
import { MemoryManagerSyncBase } from "./manager-sync-base.js";

const log = createSubsystemLogger("memory");

export const MEMORY_WATCHER_NOT_READY_CODE = "MEMORY_WATCHER_NOT_READY";

export abstract class MemoryManagerWatchOps extends MemoryManagerSyncBase {
  private fileWatcher: LocalMemoryFileWatcher | undefined;
  protected memoryWatcherReady: Promise<void> = Promise.resolve();
  protected memoryWatcherStartupSettled: Promise<void> = Promise.resolve();
  private memoryWatcherPending = false;
  private deferredWatchSync = false;
  private memoryWatcherStartupSettledFlag = false;
  private remoteWatchRetirement: Promise<void> | undefined;
  private remoteWatchCloseFailure: { error: unknown } | undefined;
  protected get memoryWatcherHealth() {
    return this.fileWatcher?.health();
  }

  protected ensureWatcher() {
    if (!this.sources.has("memory") || this.closed) {
      return;
    }
    if (this.memoryFiles) {
      if (this.memoryWatchSubscription || this.memoryWatchUnavailable) {
        return;
      }
      const subscription = new AbortController();
      this.memoryWatchSubscription = subscription;
      const markDirty = (event: "change" | "unavailable") => {
        if (subscription.signal.aborted || this.closed) {
          return;
        }
        this.markMemoryWatchDirty();
        this.memoryWatchUnavailable ||= event === "unavailable";
        this.syncInBackground({ reason: "watch" });
      };
      this.remoteWatchRetirement = this.memoryFiles
        .watch(
          {
            agentId: this.agentId,
            settings: {
              extraPaths: this.settings.extraPaths,
              excludePaths: this.settings.excludePaths,
              multimodal: this.settings.multimodal,
              sync: { watchDebounceMs: this.settings.sync.watchDebounceMs },
            },
          },
          markDirty,
          subscription.signal,
        )
        .then(
          () => markDirty("unavailable"),
          (error: unknown) => {
            markDirty("unavailable");
            if (!subscription.signal.aborted) {
              log.warn(`memory workspace watcher unavailable: ${String(error)}`);
            } else if (error !== subscription.signal.reason) {
              materializeErrorStack(error);
              this.remoteWatchCloseFailure = { error };
            }
          },
        );
      return;
    }
    if (this.fileWatcher) {
      return;
    }
    this.fileWatcher = new LocalMemoryFileWatcher({
      runInBackgroundContext: this.runInBackgroundContext,
      workspaceDir: this.workspaceDir,
      agentId: this.agentId,
      settings: this.settings,
      onDirty: () => this.markMemoryWatchDirty(),
      onChange: () => {
        if (!this.dirty) {
          return undefined;
        }
        return this.syncBackground({ reason: "watch" });
      },
      onUnavailable: () => {
        this.dirty = true;
      },
    });
    this.memoryWatcherPending = true;
    this.memoryWatcherStartupSettled = this.fileWatcher.startupSettled ?? Promise.resolve();
    void this.memoryWatcherStartupSettled.then(() => {
      this.memoryWatcherStartupSettledFlag = true;
    });
    this.memoryWatcherReady = this.fileWatcher
      .start()
      .catch((error: unknown) => {
        if (!this.closed) {
          this.dirty = true;
          log.warn(`memory workspace watcher unavailable: ${String(error)}`);
        }
      })
      .finally(() => {
        this.memoryWatcherPending = false;
      });
  }

  protected async waitForMemoryWatcherReady(signal?: AbortSignal): Promise<void> {
    if (!this.memoryWatcherPending) {
      return;
    }
    const timeoutMs = resolveTimeoutMs("memory.watcher-ready", 5_000, this.cfg);
    const ready = await raceWithTimeout(
      this.memoryWatcherReady.then(() => true),
      timeoutMs,
      () => false,
      {
        ref: false,
        signal,
        onAbort: (abortSignal) => {
          throw abortSignal.reason instanceof Error
            ? abortSignal.reason
            : new Error("memory watcher readiness wait aborted");
        },
      },
    );
    if (!ready) {
      this.dirty = true;
      log.warn(
        `memory workspace watcher did not become ready within ${timeoutMs}ms; ` +
          "the first memory index build is deferred until watcher startup completes. " +
          "Check that the Gateway account can open the configured memory folders " +
          "(including memory.search.extraPaths), then retry memory search.",
      );
    }
  }

  protected get watcherStartupLifecyclePending(): boolean {
    return this.memoryWatcherPending && !this.memoryWatcherStartupSettledFlag;
  }

  protected get firstBuildWatcherPending(): boolean {
    return (
      this.watcherStartupLifecyclePending && !this.publishedDatabase.facts.hasIndexedChunks
    );
  }

  protected deferUntilMemoryWatcherReady(run: () => void): void {
    void this.memoryWatcherReady.then(() => {
      if (this.closed) {
        return;
      }
      try {
        run();
      } catch (error) {
        log.warn(`memory deferred watcher work failed: ${String(error)}`);
      }
    });
  }

  protected deferWatchSyncUntilReady(run: () => void): void {
    if (this.deferredWatchSync) {
      return;
    }
    this.deferredWatchSync = true;
    this.deferUntilMemoryWatcherReady(() => {
      this.deferredWatchSync = false;
      run();
    });
  }

  protected assertMemoryWatcherReadyForFirstBuild(): void {
    if (!this.memoryWatcherPending) {
      return;
    }
    this.throwMemoryWatcherNotReady();
  }

  private throwMemoryWatcherNotReady(): never {
    throw Object.assign(
      new Error(
        "memory search is not ready yet: the memory workspace watcher is still starting " +
          "and no index has been built. Check that the Gateway account can open the " +
          "configured memory folders (including memory.search.extraPaths), then retry " +
          "memory search.",
      ),
      { code: MEMORY_WATCHER_NOT_READY_CODE },
    );
  }

  protected async closeWatchResources(): Promise<void> {
    if (this.sessionWatchTimer) {
      clearTimeout(this.sessionWatchTimer);
      this.sessionWatchTimer = null;
    }
    this.memoryWatchSubscription?.abort();
    this.memoryWatchSubscription = undefined;
    const results = await Promise.allSettled([
      (async () => {
        await this.remoteWatchRetirement;
        if (this.remoteWatchCloseFailure) {
          throw this.remoteWatchCloseFailure.error;
        }
        this.remoteWatchRetirement = undefined;
      })(),
      (async () => {
        await this.fileWatcher?.close();
        this.fileWatcher = undefined;
      })(),
      (async () => {
        this.sessionUnsubscribe?.();
        this.sessionUnsubscribe = null;
      })(),
    ]);
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "Memory watch resources cleanup failed");
    }
  }

  protected syncInBackground(params: MemorySyncParams, failureReason = params.reason): void {
    const failed = (err: unknown) => {
      log.warn(`memory sync failed (${failureReason}): ${String(err)}`);
    };
    try {
      void this.runInBackgroundContext(() => this.syncBackground(params)).catch(failed);
    } catch (err) {
      failed(err);
    }
  }
}
