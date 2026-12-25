import { materializeErrorStack } from "openclaw/plugin-sdk/error-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import type { MemorySyncParams } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { LocalMemoryFileWatcher } from "./local-file-watcher.js";
import { MemoryManagerSyncBase } from "./manager-sync-base.js";

const log = createSubsystemLogger("memory");

export abstract class MemoryManagerWatchOps extends MemoryManagerSyncBase {
  private fileWatcher: LocalMemoryFileWatcher | undefined;
  protected memoryWatcherReady: Promise<void> = Promise.resolve();
  private remoteWatchRetirement: Promise<void> | undefined;
  private remoteWatchCloseFailure: { error: unknown } | undefined;
  private publishedDatabaseCloseUnsubscribe?: () => void;
  private closedDatabaseWatchesRetired = false;
  protected get memoryWatcherHealth() {
    return this.fileWatcher?.health();
  }

  protected observePublishedDatabaseClose(): void {
    if (this.publishedDatabaseCloseUnsubscribe || this.closing || this.closed) {
      return;
    }
    this.publishedDatabaseCloseUnsubscribe = this.publishedDatabase.onClose(() => {
      this.retireClosedDatabaseWatches();
    });
  }

  protected isBackgroundWorkRetired(): boolean {
    if (this.closing || this.closed) {
      return true;
    }
    if (!this.publishedDatabase.isOpen) {
      this.retireClosedDatabaseWatches();
      return true;
    }
    return false;
  }

  private retireClosedDatabaseWatches(): void {
    if (
      this.closedDatabaseWatchesRetired ||
      this.closing ||
      this.closed ||
      this.publishedDatabase.isOpen
    ) {
      return;
    }
    this.closedDatabaseWatchesRetired = true;
    queueMicrotask(() => {
      if (this.closed || this.closing) {
        return;
      }
      void this.closeWatchResources().catch((error: unknown) => {
        log.warn(`memory watch cleanup failed after database close: ${String(error)}`);
      });
    });
  }

  protected ensureWatcher() {
    if (!this.sources.has("memory") || this.isBackgroundWorkRetired()) {
      return;
    }
    this.observePublishedDatabaseClose();
    if (this.memoryFiles) {
      if (this.memoryWatchSubscription || this.memoryWatchUnavailable) {
        return;
      }
      const subscription = new AbortController();
      this.memoryWatchSubscription = subscription;
      const markDirty = (event: "change" | "unavailable") => {
        if (subscription.signal.aborted || this.isBackgroundWorkRetired()) {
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
              if (!this.isBackgroundWorkRetired()) {
                log.warn(`memory workspace watcher unavailable: ${String(error)}`);
              }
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
        if (!this.dirty || this.isBackgroundWorkRetired()) {
          return undefined;
        }
        return this.syncBackground({ reason: "watch" });
      },
      onUnavailable: () => {
        this.dirty = true;
      },
    });
    this.memoryWatcherReady = this.fileWatcher.start().catch((error: unknown) => {
      if (!this.isBackgroundWorkRetired()) {
        this.dirty = true;
        log.warn(`memory workspace watcher unavailable: ${String(error)}`);
      }
    });
  }

  protected async closeWatchResources(): Promise<void> {
    this.publishedDatabaseCloseUnsubscribe?.();
    this.publishedDatabaseCloseUnsubscribe = undefined;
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
        const unsubscribe = this.sessionUnsubscribe;
        this.sessionUnsubscribe = null;
        unsubscribe?.();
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
    if (this.isBackgroundWorkRetired()) {
      return;
    }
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
