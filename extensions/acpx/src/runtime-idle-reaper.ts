import type { AcpxRuntime as BaseAcpxRuntime } from "acpx/runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";

export const DEFAULT_ACPX_IDLE_REAPER_INTERVAL_MS = 60_000;

type AgentCapabilitiesLike = {
  loadSession?: unknown;
  sessionCapabilities?: { resume?: unknown };
};

type RetainedSessionOwnerLike = {
  activeTurn?: unknown;
  client?: {
    supportsLoadSession?: () => boolean;
    supportsResumeSession?: () => boolean;
  };
  projection?: {
    record?: {
      lastUsedAt?: string;
      agentCapabilities?: AgentCapabilitiesLike;
    };
  };
};

type RetainedWorkerManagerLike = {
  retainedSessionOwners: Map<string, RetainedSessionOwnerLike>;
  activeControllers?: ReadonlyMap<string, unknown>;
  ensureSessionLocks?: ReadonlyMap<string, unknown>;
  runtimeOperationLocks?: ReadonlyMap<string, unknown>;
  closeRetainedSessionOwner: (recordId: string) => Promise<void>;
};

export type AcpxIdleWorkerReaperLogger = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
};

export type AcpxIdleWorkerReaperOptions = {
  listDelegates: () => readonly BaseAcpxRuntime[];
  isStopping: () => boolean;
  idleTimeoutMs: number;
  maxRetainedWorkers: number;
  intervalMs?: number;
  now?: () => number;
  logger?: AcpxIdleWorkerReaperLogger;
};

export type AcpxIdleWorkerSweepResult = {
  evictedByTtl: string[];
  evictedByLru: string[];
};

function readRetainedWorkerManager(delegate: unknown): RetainedWorkerManagerLike | undefined {
  if (!delegate || typeof delegate !== "object" || !("manager" in delegate)) {
    return undefined;
  }
  const manager = (delegate as { manager?: unknown }).manager;
  if (!manager || typeof manager !== "object") {
    return undefined;
  }
  const candidate = manager as Partial<RetainedWorkerManagerLike>;
  if (
    !(candidate.retainedSessionOwners instanceof Map) ||
    typeof candidate.closeRetainedSessionOwner !== "function"
  ) {
    return undefined;
  }
  return candidate as RetainedWorkerManagerLike;
}

/**
 * Only agents that advertise `session/resume` or `session/load` can rebuild the
 * conversation after their worker process stops. Workers of agents that support
 * only `session/new` would lose their conversation, so they are never evicted.
 */
export function isResumableRetainedOwner(owner: RetainedSessionOwnerLike | undefined): boolean {
  const client = owner?.client;
  if (client?.supportsResumeSession?.() || client?.supportsLoadSession?.()) {
    return true;
  }
  const capabilities = owner?.projection?.record?.agentCapabilities;
  return Boolean(capabilities?.sessionCapabilities?.resume || capabilities?.loadSession);
}

/**
 * Periodically evicts idle retained persistent ACP worker processes by idle TTL
 * and LRU cap so long-running Gateways do not accumulate unbounded child processes.
 *
 * Uses `closeRetainedSessionOwner()`, which stops the live worker process while
 * leaving the persisted session record open (`closed: false`) so follow-up turns
 * resume transparently via ACP session load/resume. Workers whose agent cannot
 * resume or load a session are kept and do not count toward the LRU cap.
 */
export class AcpxIdleWorkerReaper {
  private readonly sessionLastActivityMs = new Map<string, number>();
  private readonly now: () => number;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private sweeping = false;

  constructor(private readonly options: AcpxIdleWorkerReaperOptions) {
    this.now = options.now ?? (() => Date.now());
    this.intervalMs = options.intervalMs ?? DEFAULT_ACPX_IDLE_REAPER_INTERVAL_MS;
  }

  get enabled(): boolean {
    return this.options.idleTimeoutMs > 0 || this.options.maxRetainedWorkers > 0;
  }

  touch(recordId: string | undefined): void {
    const normalized = recordId?.trim();
    if (normalized) {
      this.sessionLastActivityMs.set(normalized, this.now());
    }
  }

  start(): void {
    if (!this.enabled || this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      void this.sweep();
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.sessionLastActivityMs.clear();
  }

  async sweep(): Promise<AcpxIdleWorkerSweepResult> {
    const evictedByTtl: string[] = [];
    const evictedByLru: string[] = [];
    if (!this.enabled || this.sweeping || this.options.isStopping()) {
      return { evictedByTtl, evictedByLru };
    }
    this.sweeping = true;
    try {
      const nowMs = this.now();
      const liveRecordIds = new Set<string>();
      const idleCandidates: Array<{
        manager: RetainedWorkerManagerLike;
        recordId: string;
        lastActivityMs: number;
      }> = [];

      for (const delegate of this.options.listDelegates()) {
        const manager = readRetainedWorkerManager(delegate);
        if (!manager) {
          continue;
        }
        for (const [recordId, owner] of manager.retainedSessionOwners.entries()) {
          liveRecordIds.add(recordId);
          const busy =
            Boolean(owner?.activeTurn) ||
            Boolean(manager.activeControllers?.has(recordId)) ||
            Boolean(manager.ensureSessionLocks?.has(recordId)) ||
            Boolean(manager.runtimeOperationLocks?.has(recordId));
          if (busy) {
            this.sessionLastActivityMs.set(recordId, nowMs);
            continue;
          }
          if (!isResumableRetainedOwner(owner)) {
            continue;
          }
          const persistedLastUsedMs = owner?.projection?.record?.lastUsedAt
            ? Date.parse(owner.projection.record.lastUsedAt)
            : Number.NaN;
          const trackedMs = this.sessionLastActivityMs.get(recordId);
          const lastActivityMs = Math.max(
            typeof trackedMs === "number" && Number.isFinite(trackedMs) ? trackedMs : 0,
            Number.isFinite(persistedLastUsedMs) ? persistedLastUsedMs : 0,
          );
          idleCandidates.push({ manager, recordId, lastActivityMs });
        }
      }

      for (const recordId of this.sessionLastActivityMs.keys()) {
        if (!liveRecordIds.has(recordId)) {
          this.sessionLastActivityMs.delete(recordId);
        }
      }

      const remaining: typeof idleCandidates = [];
      for (const candidate of idleCandidates) {
        if (
          this.options.idleTimeoutMs > 0 &&
          candidate.lastActivityMs > 0 &&
          nowMs - candidate.lastActivityMs >= this.options.idleTimeoutMs
        ) {
          if (this.options.isStopping()) {
            break;
          }
          try {
            await candidate.manager.closeRetainedSessionOwner(candidate.recordId);
            this.sessionLastActivityMs.delete(candidate.recordId);
            evictedByTtl.push(candidate.recordId);
            this.options.logger?.info?.(
              `acpx evicted idle worker ${candidate.recordId} (reason=ttl, idleMs=${nowMs - candidate.lastActivityMs})`,
            );
          } catch (error) {
            this.options.logger?.warn?.(
              `acpx idle worker eviction failed for ${candidate.recordId}: ${formatErrorMessage(error)}`,
            );
          }
        } else {
          remaining.push(candidate);
        }
      }

      if (
        this.options.maxRetainedWorkers > 0 &&
        remaining.length > this.options.maxRetainedWorkers
      ) {
        remaining.sort((left, right) => left.lastActivityMs - right.lastActivityMs);
        const excess = remaining.slice(0, remaining.length - this.options.maxRetainedWorkers);
        for (const candidate of excess) {
          if (this.options.isStopping()) {
            break;
          }
          try {
            await candidate.manager.closeRetainedSessionOwner(candidate.recordId);
            this.sessionLastActivityMs.delete(candidate.recordId);
            evictedByLru.push(candidate.recordId);
            this.options.logger?.info?.(
              `acpx evicted idle worker ${candidate.recordId} (reason=lru, cap=${this.options.maxRetainedWorkers})`,
            );
          } catch (error) {
            this.options.logger?.warn?.(
              `acpx LRU worker eviction failed for ${candidate.recordId}: ${formatErrorMessage(error)}`,
            );
          }
        }
      }
    } finally {
      this.sweeping = false;
    }
    return { evictedByTtl, evictedByLru };
  }
}
