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
};

export class MemoryTargetedSessionSyncQueue {
  readonly archiveFiles = new Set<string>();
  readonly sessions = new Map<string, MemorySessionSyncTarget>();
  readonly progressCallbacks = new Set<NonNullable<MemorySyncParams["progress"]>>();
  force = false;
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
    return (
      this.pending !== null ||
      this.queuedTargets.size > 0 ||
      this.archiveFiles.size > 0 ||
      this.sessions.size > 0
    );
  }

  clear(): void {
    this.archiveFiles.clear();
    this.sessions.clear();
    this.force = false;
    this.progressCallbacks.clear();
    this.queuedTargets.clear();
  }

  private addTargets(targets?: MemorySyncParams): void {
    const signal = targets?.signal;
    const queued = signal
      ? (this.queuedTargets.get(signal) ?? {
          archiveFiles: new Set<string>(),
          sessions: new Map<string, MemorySessionSyncTarget>(),
          progressCallbacks: new Set<NonNullable<MemorySyncParams["progress"]>>(),
          force: false,
        })
      : this;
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
    if (targets?.progress) {
      queued.progressCallbacks.add(targets.progress);
    }
    this.queuedTargets.set(signal, queued);
  }

  enqueue(
    targets?: Pick<MemorySyncParams, "sessions" | "archiveFiles" | "force" | "progress" | "signal">,
  ): Promise<void> {
    targets?.signal?.throwIfAborted();
    this.addTargets(targets);
    if (this.queuedTargets.size === 0) {
      return this.waitForCaller(this.owner.getSyncing() ?? Promise.resolve(), targets?.signal);
    }
    if (!this.pending) {
      this.pending = (async () => {
        try {
          await this.owner.getSyncing()?.catch(() => undefined);
          while (!this.owner.isClosed() && this.queuedTargets.size > 0) {
            const pendingTargets = Array.from(this.queuedTargets, ([signal, queued]) => {
              const callbacks = Array.from(queued.progressCallbacks);
              return {
                reason: "queued-sessions",
                ...(queued.force ? { force: true } : {}),
                sessions: Array.from(queued.sessions.values()),
                archiveFiles: Array.from(queued.archiveFiles),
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
            });
            this.clear();
            for (const [index, params] of pendingTargets.entries()) {
              if (this.owner.isClosed()) {
                break;
              }
              if (params.signal?.aborted) {
                continue;
              }
              try {
                await this.owner.sync(params);
              } catch (err) {
                if (params.signal?.aborted) {
                  continue;
                }
                for (const retained of pendingTargets.slice(index)) {
                  if (!retained.signal?.aborted) {
                    this.addTargets({ ...retained, progress: undefined });
                  }
                }
                for (const queued of this.queuedTargets.values()) {
                  queued.progressCallbacks.clear();
                }
                throw err;
              }
            }
          }
        } finally {
          if (this.owner.isClosed()) {
            this.clear();
          }
          this.pending = null;
        }
      })();
    }
    return this.waitForCaller(this.pending, targets?.signal);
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
