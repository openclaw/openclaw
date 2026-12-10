import {
  resolveRuntimeHandleIdentifiersFromIdentity,
  resolveSessionIdentityFromMeta,
} from "@openclaw/acp-core/runtime/session-identity";
import type {
  AcpRuntime,
  AcpRuntimeHandle,
  AcpRuntimeMcpServer,
  AcpRuntimeSessionMode,
  AcpRuntimeStatus,
} from "@openclaw/acp-core/runtime/types";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { logVerbose } from "../../globals.js";
import { isAcpOwnerRepairRequired } from "./manager.runtime-owner.js";
import type { AcpSessionTarget, SessionAcpMeta } from "./manager.types.js";
import { acpSessionActorKey } from "./manager.utils.js";
import { normalizeText } from "./runtime-options.js";
import type { SessionActorQueue } from "./session-actor-queue.js";

function canonicalizeMcpJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeMcpJson);
  }
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).toSorted()) {
      sorted[key] = canonicalizeMcpJson((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

export function computeMcpServersSignature(mcpServers?: readonly AcpRuntimeMcpServer[]): string {
  if (!mcpServers || mcpServers.length === 0) {
    return "";
  }
  return JSON.stringify(canonicalizeMcpJson(mcpServers));
}

/** Cached runtime handle bound to the backend instance that admitted it. */
export type CachedRuntimeState = {
  runtime: AcpRuntime;
  handle: AcpRuntimeHandle;
  backend: string;
  agent: string;
  mode: AcpRuntimeSessionMode;
  cwd?: string;
  appliedControlSignature?: string;
  mcpSignature?: string;
};

/** Process-local cache of live ACP runtime handles keyed by canonical session actor. */
export class ManagerRuntimeHandleCache {
  private readonly runtimeCache = new Map<string, CachedRuntimeState>();

  get(target: AcpSessionTarget): CachedRuntimeState | null {
    return this.runtimeCache.get(acpSessionActorKey(target)) ?? null;
  }

  set(target: AcpSessionTarget, state: CachedRuntimeState): void {
    this.runtimeCache.set(acpSessionActorKey(target), state);
  }

  clear(target: AcpSessionTarget): void {
    this.runtimeCache.delete(acpSessionActorKey(target));
  }

  getObservabilitySnapshot() {
    return {
      activeSessions: this.runtimeCache.size,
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
    const cached = this.get(params);
    if (!cached || (params.expectedHandle && cached.handle !== params.expectedHandle)) {
      return;
    }
    params.assertActive?.();
    await this.closeCached(
      acpSessionActorKey(params),
      cached,
      params.reason,
      params.sessionKey,
      Boolean(params.expectedHandle),
    );
  }

  /** Drains every cached handle behind its session actor before process shutdown. */
  async closeAll(params: { actorQueue: SessionActorQueue; reason: string }): Promise<void> {
    await Promise.all(
      [...this.runtimeCache.keys()].map((actorKey) =>
        params.actorQueue.run(actorKey, async () => {
          const cached = this.runtimeCache.get(actorKey);
          if (cached) {
            await this.closeCached(actorKey, cached, params.reason, cached.handle.sessionKey);
          }
        }),
      ),
    );
  }

  private async closeCached(
    actorKey: string,
    cached: CachedRuntimeState,
    reason: string,
    sessionKey: string,
    propagateOwnerRepair = false,
  ): Promise<void> {
    try {
      await cached.runtime.close({ handle: cached.handle, reason });
    } catch (error) {
      if (propagateOwnerRepair && isAcpOwnerRepairRequired(error)) {
        throw error;
      }
      logVerbose(`acp-manager: cached runtime close failed for ${sessionKey}: ${String(error)}`);
    } finally {
      if (this.runtimeCache.get(actorKey) === cached) {
        this.runtimeCache.delete(actorKey);
      }
    }
  }

  /** Clears a cached handle only when the caller still owns the same runtime identifiers. */
  clearIfHandleMatches(params: AcpSessionTarget & { handle: AcpRuntimeHandle }): void {
    const cached = this.get(params);
    if (!cached || !this.handlesMatch(cached.handle, params.handle)) {
      return;
    }
    this.clear(params);
  }

  /** Removes the captured cache entry synchronously before backend cleanup. */
  take(target: AcpSessionTarget): CachedRuntimeState | null {
    const cached = this.get(target);
    if (cached) {
      this.clear(target);
    }
    return cached;
  }

  async isReusable(params: {
    sessionKey: string;
    runtime: AcpRuntime;
    handle: AcpRuntimeHandle;
  }): Promise<boolean> {
    if (!params.runtime.getStatus) {
      return true;
    }
    try {
      const status = await params.runtime.getStatus({
        handle: params.handle,
      });
      if (isRuntimeStatusUnavailable(status)) {
        logVerbose(
          `acp-manager: evicting cached runtime handle for ${params.sessionKey} after unhealthy status check: ${status.summary ?? "status unavailable"}`,
        );
        return false;
      }
      return true;
    } catch (error) {
      if (isAcpOwnerRepairRequired(error)) {
        throw error;
      }
      logVerbose(
        `acp-manager: evicting cached runtime handle for ${params.sessionKey} after status check failed: ${String(error)}`,
      );
      return false;
    }
  }

  handleMatchesMeta(params: { handle: AcpRuntimeHandle; meta: SessionAcpMeta }): boolean {
    const identity = resolveSessionIdentityFromMeta(params.meta);
    const expectedHandleIds = resolveRuntimeHandleIdentifiersFromIdentity(identity);
    if ((params.handle.backendSessionId ?? "") !== (expectedHandleIds.backendSessionId ?? "")) {
      return false;
    }
    if ((params.handle.agentSessionId ?? "") !== (expectedHandleIds.agentSessionId ?? "")) {
      return false;
    }

    const expectedAcpxRecordId = identity?.acpxRecordId ?? "";
    const actualAcpxRecordId = normalizeText(params.handle.acpxRecordId) ?? "";
    return actualAcpxRecordId === expectedAcpxRecordId;
  }

  handlesMatch(a: AcpRuntimeHandle, b: AcpRuntimeHandle): boolean {
    return (
      a.sessionKey === b.sessionKey &&
      a.agentId === b.agentId &&
      a.backend === b.backend &&
      a.runtimeSessionName === b.runtimeSessionName &&
      (a.cwd ?? "") === (b.cwd ?? "") &&
      (a.acpxRecordId ?? "") === (b.acpxRecordId ?? "") &&
      (a.backendSessionId ?? "") === (b.backendSessionId ?? "") &&
      (a.agentSessionId ?? "") === (b.agentSessionId ?? "")
    );
  }
}

function isRuntimeStatusUnavailable(status: AcpRuntimeStatus | undefined): boolean {
  if (!status) {
    return false;
  }
  const detailsStatus = normalizeLowercaseStringOrEmpty(status.details?.status);
  if (detailsStatus === "dead" || detailsStatus === "no-session") {
    return true;
  }
  const summaryMatch = status.summary?.match(/\bstatus=([^\s]+)/i);
  const summaryStatus = normalizeLowercaseStringOrEmpty(summaryMatch?.[1]);
  return summaryStatus === "dead" || summaryStatus === "no-session";
}
