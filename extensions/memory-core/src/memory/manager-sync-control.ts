import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type {
  MemorySessionSyncTarget,
  MemorySyncParams,
  MemorySyncProgressUpdate,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";

export class MemoryBackgroundRebuildInterruptedError extends Error {
  constructor() {
    super("Memory background rebuild interrupted by foreground activity");
    this.name = "MemoryBackgroundRebuildInterruptedError";
  }
}

export function hasTargetedSessionSyncParams(params: MemorySyncParams | undefined): boolean {
  return Boolean(
    params?.sessions?.some((session) => session.sessionId.trim().length > 0) ||
    params?.archiveFiles?.some((sessionFile) => sessionFile.trim().length > 0),
  );
}

type QueuedSessionSyncTargets = {
  archiveFiles: Set<string>;
  sessions: Map<string, MemorySessionSyncTarget>;
  progressCallbacks: Set<NonNullable<MemorySyncParams["progress"]>>;
  force: boolean;
  completion: ReturnType<typeof createDeferred<void>>;
  failed: boolean;
};

export class MemoryTargetedSessionSyncQueue {
  pending: Promise<void> | null = null;
  private readonly queuedTargets = new Map<AbortSignal | undefined, QueuedSessionSyncTargets>();

  constructor(
    private readonly owner: {
      isClosed: () => boolean;
      getSyncing: () => Promise<void> | null;
      sync: (params?: MemorySyncParams) => Promise<void>;
    },
  ) {}

  get hasPending(): boolean {
    return this.pending !== null || this.queuedTargets.size > 0;
  }

  clear(): void {
    for (const queued of this.queuedTargets.values()) {
      queued.completion.resolve();
    }
    this.queuedTargets.clear();
  }

  private addTargets(targets?: MemorySyncParams): QueuedSessionSyncTargets | undefined {
    const signal = targets?.signal;
    const queued = this.queuedTargets.get(signal) ?? {
      archiveFiles: new Set<string>(),
      sessions: new Map<string, MemorySessionSyncTarget>(),
      progressCallbacks: new Set<NonNullable<MemorySyncParams["progress"]>>(),
      force: false,
      completion: createDeferred<void>(),
      failed: false,
    };
    for (const sessionFile of targets?.archiveFiles ?? []) {
      const trimmed = sessionFile.trim();
      if (trimmed) {
        queued.archiveFiles.add(trimmed);
      }
    }
    for (const session of targets?.sessions ?? []) {
      const normalized = normalizeQueuedMemorySessionSyncTarget(session);
      if (normalized) {
        queued.sessions.set(memorySessionSyncTargetKey(normalized), normalized);
      }
    }
    if (queued.archiveFiles.size === 0 && queued.sessions.size === 0) {
      return;
    }
    if (targets?.force) {
      queued.force = true;
    }
    if (targets?.progress && (!queued.failed || !this.pending)) {
      queued.progressCallbacks.add(targets.progress);
    }
    this.queuedTargets.set(signal, queued);
    void queued.completion.promise.catch(() => undefined);
    return queued;
  }

  enqueue(
    targets?: Pick<MemorySyncParams, "sessions" | "archiveFiles" | "force" | "progress" | "signal">,
  ): Promise<void> {
    targets?.signal?.throwIfAborted();
    const queued = this.addTargets(targets);
    if (this.queuedTargets.size === 0) {
      return this.waitForCaller(this.owner.getSyncing() ?? Promise.resolve(), targets?.signal);
    }
    if (!this.pending) {
      for (const retained of this.queuedTargets.values()) {
        if (retained.failed) {
          retained.completion = createDeferred<void>();
          void retained.completion.promise.catch(() => undefined);
          retained.failed = false;
        }
      }
      this.pending = (async () => {
        let failure: { error: unknown } | undefined;
        try {
          await this.owner.getSyncing()?.catch(() => undefined);
          while (!this.owner.isClosed()) {
            const pendingTargets = Array.from(this.queuedTargets).filter(
              ([, batch]) => !batch.failed,
            );
            if (pendingTargets.length === 0) {
              break;
            }
            for (const [signal] of pendingTargets) {
              this.queuedTargets.delete(signal);
            }
            for (const [signal, batch] of pendingTargets) {
              if (this.owner.isClosed() || signal?.aborted) {
                batch.completion.resolve();
                continue;
              }
              const callbacks = Array.from(batch.progressCallbacks);
              const params: MemorySyncParams = {
                reason: "queued-sessions",
                ...(batch.force ? { force: true } : {}),
                sessions: Array.from(batch.sessions.values()),
                archiveFiles: Array.from(batch.archiveFiles),
                ...(signal ? { signal } : {}),
                ...(callbacks.length > 0
                  ? {
                      progress: (update: MemorySyncProgressUpdate) => {
                        for (const callback of callbacks) {
                          if (!signal?.aborted) {
                            callback(update);
                          }
                        }
                      },
                    }
                  : {}),
              };
              try {
                await this.owner.sync(params);
                batch.completion.resolve();
              } catch (err) {
                batch.completion.reject(err);
                if (signal?.aborted) {
                  continue;
                }
                failure ??= { error: err };
                const retained = this.addTargets({ ...params, progress: undefined });
                if (retained) {
                  retained.failed = true;
                  retained.progressCallbacks.clear();
                  retained.completion.reject(err);
                }
              }
            }
          }
          if (failure) {
            throw failure.error;
          }
        } finally {
          if (this.owner.isClosed()) {
            this.clear();
          }
          this.pending = null;
        }
      })();
      void this.pending.catch(() => undefined);
    }
    return this.waitForCaller(
      hasTargetedSessionSyncParams(targets) && queued ? queued.completion.promise : this.pending,
      targets?.signal,
    );
  }

  private waitForCaller(pending: Promise<void>, signal?: AbortSignal): Promise<void> {
    return signal ? pending.finally(() => signal.throwIfAborted()) : pending;
  }
}

function normalizeQueuedMemorySessionSyncTarget(
  target: MemorySessionSyncTarget,
): MemorySessionSyncTarget | null {
  const sessionId = target.sessionId.trim();
  if (!sessionId) {
    return null;
  }
  const agentId = target.agentId?.trim();
  const sessionKey = target.sessionKey?.trim();
  return {
    ...(agentId ? { agentId } : {}),
    sessionId,
    ...(sessionKey ? { sessionKey } : {}),
  };
}

export function memorySessionSyncTargetKey(target: MemorySessionSyncTarget): string {
  return [target.agentId ?? "", target.sessionId, target.sessionKey ?? ""].join("\0");
}
