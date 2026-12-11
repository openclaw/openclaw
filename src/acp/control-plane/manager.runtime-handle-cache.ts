import {
  resolveRuntimeHandleIdentifiersFromIdentity,
  resolveSessionIdentityFromMeta,
} from "@openclaw/acp-core/runtime/session-identity";
import type {
  AcpRuntime,
  AcpRuntimeHandle,
  AcpRuntimeSessionMode,
  AcpRuntimeStatus,
} from "@openclaw/acp-core/runtime/types";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { logVerbose } from "../../globals.js";
import { isAcpOwnerRepairRequired } from "./manager.runtime-owner.js";
import { isStaleRuntimeHandle } from "./manager.runtime-resume-state.js";
import type { AcpSessionTarget, SessionAcpMeta } from "./manager.types.js";
import { acpSessionActorKey } from "./manager.utils.js";
import { normalizeText } from "./runtime-options.js";
import type { SessionActorQueue } from "./session-actor-queue.js";

/** Cached runtime handle bound to the backend instance that admitted it. */
export type CachedRuntimeState = {
  runtime: AcpRuntime;
  handle: AcpRuntimeHandle;
  backend: string;
  agent: string;
  mode: AcpRuntimeSessionMode;
  cwd?: string;
  appliedControlSignature?: string;
  retired?: boolean;
  eviction?: Pick<AcpRuntimeHandle, "lastRequestId">;
};

/** Process-local cache of live ACP runtime handles keyed by canonical session actor. */
export class ManagerRuntimeHandleCache {
  private readonly runtimeCache = new Map<string, CachedRuntimeState>();

  get(target: AcpSessionTarget, includeRetired = false): CachedRuntimeState | null {
    const cached = this.runtimeCache.get(acpSessionActorKey(target));
    return cached?.retired && !includeRetired ? null : (cached ?? null);
  }

  set(target: AcpSessionTarget, state: CachedRuntimeState): void {
    this.runtimeCache.set(acpSessionActorKey(target), state);
  }

  clear(target: AcpSessionTarget, preserveCursor = false): void {
    const key = acpSessionActorKey(target),
      cached = this.runtimeCache.get(key);
    if (preserveCursor && cached) {
      if (cached.eviction?.lastRequestId === undefined) {
        cached.eviction = { lastRequestId: cached.handle.lastRequestId };
      }
      cached.retired = true;
    } else {
      this.runtimeCache.delete(key);
    }
  }

  getObservabilitySnapshot() {
    return {
      activeSessions: [...this.runtimeCache.values()].filter((state) => !state.retired).length,
      idleTtlMs: 0,
      evictedTotal: 0,
    };
  }

  async close(
    params: AcpSessionTarget & {
      assertActive?: () => void;
      reason: string;
      expectedHandle?: AcpRuntimeHandle;
    },
  ): Promise<void> {
    const key = acpSessionActorKey(params),
      cached = this.runtimeCache.get(key);
    if (!cached || (params.expectedHandle && cached.handle !== params.expectedHandle)) {
      return;
    }
    params.assertActive?.();
    await this.closeCached(key, cached, params.reason, Boolean(params.expectedHandle));
  }

  /** Drains every cached handle behind its session actor before process shutdown. */
  async closeAll(params: { actorQueue: SessionActorQueue; reason: string }): Promise<void> {
    await Promise.all(
      [...this.runtimeCache.keys()].map((actorKey) =>
        params.actorQueue.run(actorKey, async () => {
          const cached = this.runtimeCache.get(actorKey);
          if (cached) {
            await this.closeCached(actorKey, cached, params.reason);
          }
        }),
      ),
    );
  }

  private async closeCached(
    actorKey: string,
    cached: CachedRuntimeState,
    reason: string,
    propagateOwnerRepair = false,
  ): Promise<void> {
    try {
      if (!cached.retired) {
        await cached.runtime.close({ handle: cached.handle, reason });
      }
    } catch (error) {
      if (propagateOwnerRepair && isAcpOwnerRepairRequired(error)) {
        throw error;
      }
      logVerbose(
        `acp-manager: cached runtime close failed for ${cached.handle.sessionKey}: ${String(error)}`,
      );
    } finally {
      if (this.runtimeCache.get(actorKey) === cached) {
        this.runtimeCache.delete(actorKey);
      }
    }
  }

  /** Clears a cached handle only when the caller still owns the same runtime identifiers. */
  clearIfHandleMatches(params: AcpSessionTarget & { handle: AcpRuntimeHandle }): void {
    const cached = this.get(params);
    if (cached && this.handlesMatch(cached.handle, params.handle)) {
      this.clear(params);
    }
  }

  /** Removes the captured cache entry synchronously before backend cleanup. */
  take(target: AcpSessionTarget): CachedRuntimeState | null {
    const cached = this.get(target);
    this.clear(target);
    return cached;
  }

  async isReusable(cached: CachedRuntimeState): Promise<boolean | "stale"> {
    const { runtime, handle } = cached;
    if (!runtime.getStatus) {
      return true;
    }
    try {
      const status = await runtime.getStatus({ handle });
      if (
        status?.backendSessionId &&
        handle.backendSessionId &&
        !sameBackendSession(handle, status)
      ) {
        return "stale";
      }
      if (isRuntimeStatusUnavailable(status)) {
        logVerbose(
          `acp-manager: evicting unhealthy handle for ${handle.sessionKey}: ${status?.summary}`,
        );
        return false;
      }
      if (status?.lastRequestId !== undefined) {
        handle.lastRequestId = status.lastRequestId.trim() || null;
      }
      return true;
    } catch (error) {
      if (isAcpOwnerRepairRequired(error)) {
        throw error;
      }
      logVerbose(
        `acp-manager: evicting cached handle for ${handle.sessionKey} after status check failed: ${String(error)}`,
      );
      return isStaleRuntimeHandle(error) ? "stale" : false;
    }
  }

  handleMatchesMeta(params: { handle: AcpRuntimeHandle; meta: SessionAcpMeta }): boolean {
    const identity = resolveSessionIdentityFromMeta(params.meta);
    const expectedHandleIds = resolveRuntimeHandleIdentifiersFromIdentity(identity);
    return (
      sameBackendSession(params.handle, expectedHandleIds) &&
      (params.handle.agentSessionId ?? "") === (expectedHandleIds.agentSessionId ?? "") &&
      (normalizeText(params.handle.acpxRecordId) ?? "") === (identity?.acpxRecordId ?? "")
    );
  }

  handlesMatch(a: AcpRuntimeHandle, b: AcpRuntimeHandle): boolean {
    return (
      a.sessionKey === b.sessionKey &&
      a.agentId === b.agentId &&
      a.backend === b.backend &&
      a.runtimeSessionName === b.runtimeSessionName &&
      (a.cwd ?? "") === (b.cwd ?? "") &&
      (a.acpxRecordId ?? "") === (b.acpxRecordId ?? "") &&
      sameBackendSession(a, b) &&
      (a.agentSessionId ?? "") === (b.agentSessionId ?? "")
    );
  }
}

function sameBackendSession(
  a: AcpRuntimeHandle,
  b: Pick<AcpRuntimeHandle, "backendSessionId">,
): boolean {
  return (a.backendSessionId ?? "") === (b.backendSessionId ?? "");
}

function isRuntimeStatusUnavailable(status: AcpRuntimeStatus | undefined): boolean {
  const unavailable = (value: unknown) =>
    ["dead", "no-session"].includes(normalizeLowercaseStringOrEmpty(value));
  return (
    unavailable(status?.details?.status) ||
    unavailable(status?.summary?.match(/\bstatus=([^\s]+)/i)?.[1])
  );
}
