import { AsyncLocalStorage } from "node:async_hooks";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { raceWithTimeout } from "@openclaw/retry";
import {
  getAgentRunContext,
  hasAgentRunContextExecutionOwner,
  listLiveAgentRunIds,
} from "../infra/agent-run-registry.js";
import type { GatewayScheduler, GatewayScheduledJob } from "../infra/gateway-scheduler.js";
import { logWarn } from "../logger.js";
import { enqueueKeyedTask } from "../plugin-sdk/keyed-async-queue.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import {
  createSessionMcpCatalogStore,
  type SessionMcpCatalogStore,
} from "./agent-bundle-mcp-manager-catalog.js";
import { sessionMcpRuntimeOwners } from "./agent-bundle-mcp-runtime-owner.js";
import {
  MCP_CLEANUP_UNCONFIRMED,
  SessionMcpRuntimeCapacityError,
  SESSION_MCP_MAX_LIVE_RUNTIMES,
  SESSION_MCP_RUNTIME_SWEEP_INTERVAL_MS,
  type CreateSessionMcpRuntime,
} from "./agent-bundle-mcp-runtime-shared.js";
import { createSessionMcpStoreClaims } from "./agent-bundle-mcp-store-owner.js";
import type { SessionMcpConfigReload, SessionMcpRuntime } from "./agent-bundle-mcp-types.js";
import { recordAgentCleanupFailure } from "./run-cleanup-timeout.js";

const runInMcpManagerContext = AsyncLocalStorage.snapshot();
const CAPACITY_CLEANUP_WAIT_MS = 5_000;

export type SessionMcpConfigPublication = SessionMcpConfigReload & { pluginGeneration: number };

type RuntimeDisposalReceipt = {
  sessionId: string;
  pending: Map<Promise<void>, SessionMcpRuntime | undefined>;
  failure?: PromiseRejectedResult;
  agentId?: string;
};

// Lease-preserving operations join actual cleanup, not a caller's still-open view.
export function pendingMcpCleanup(receipts: RuntimeDisposalReceipt[]) {
  const cleanup = new Set<Promise<void>>();
  for (const { pending } of receipts) {
    for (const [closing, detached] of pending) {
      if (!detached?.activeLeases) {
        cleanup.add(closing);
      }
    }
  }
  return cleanup;
}

type SessionMcpRuntimeManagerStore = SessionMcpCatalogStore & {
  storeClaims: ReturnType<typeof createSessionMcpStoreClaims>;
  configReload?: SessionMcpConfigPublication;
  runtimesBySessionId: Map<string, SessionMcpRuntime>;
  sessionIdBySessionKey: Map<string, string>;
  deferredRetirementSessionIds: Set<string>;
  requiredRetirementSessionIds: Set<string>;
  connectionMetaByRuntimeKey: Map<string, { connectionHash: string; resolvedAt: number }>;
  runtimeWorkChains: Map<string, Promise<unknown>>;
  disposalInFlight?: Promise<void>;
  pendingDisposals: Map<string, RuntimeDisposalReceipt>;
  createRuntime: CreateSessionMcpRuntime;
  runtimeSlots: WeakMap<SessionMcpRuntime, { idleTtlMs: number }>;
  liveRuntimeSlots: Set<{ idleTtlMs: number }>;
  scheduler: GatewayScheduler;
  idleSweepJob: GatewayScheduledJob | undefined;
};

export type SessionMcpRuntimeManagerOpts = {
  scheduler: GatewayScheduler;
};

function parseRuntimeCacheSessionId(runtimeKey: string): string {
  const sessionId = runtimeKey.startsWith("{")
    ? safeParseJsonRecord(runtimeKey)?.sessionId
    : undefined;
  return typeof sessionId === "string" ? sessionId : runtimeKey;
}

function runtimeAgentId(runtime: SessionMcpRuntime): string | undefined {
  return (
    sessionMcpRuntimeOwners.get(runtime)?.agentId ??
    parseAgentSessionKey(runtime.sessionKey ?? "")?.agentId
  );
}

export type SessionMcpRuntimeManagerLifecycle = ReturnType<
  typeof createSessionMcpRuntimeManagerLifecycle
>;

export function createSessionMcpRuntimeManagerLifecycle(
  options: SessionMcpRuntimeManagerOpts,
  createSessionMcpRuntime: CreateSessionMcpRuntime,
) {
  const runtimesBySessionId = new Map<string, SessionMcpRuntime>();
  const catalogs = createSessionMcpCatalogStore(runtimesBySessionId, () => store.scheduler.now());
  const store: SessionMcpRuntimeManagerStore = {
    ...catalogs.store,
    storeClaims: createSessionMcpStoreClaims(SESSION_MCP_MAX_LIVE_RUNTIMES),
    runtimesBySessionId,
    sessionIdBySessionKey: new Map<string, string>(),
    deferredRetirementSessionIds: new Set<string>(),
    requiredRetirementSessionIds: new Set<string>(),
    connectionMetaByRuntimeKey: new Map(),
    runtimeWorkChains: new Map(),
    pendingDisposals: new Map(),
    createRuntime: createSessionMcpRuntime,
    runtimeSlots: new WeakMap(),
    liveRuntimeSlots: new Set(),
    scheduler: options.scheduler,
    idleSweepJob: undefined,
  };
  let schedulerScope = store.scheduler.scope();
  let capacityNoticeActive = false;
  const capacityRefusal = (message?: string) => {
    const refusal = new SessionMcpRuntimeCapacityError(!capacityNoticeActive, message);
    if (refusal.notify) {
      logWarn(`bundle-mcp: ${refusal.message}`);
    }
    capacityNoticeActive = true;
    return refusal;
  };
  const reserveRuntimeSlot = async (
    runtimeKey: string,
    existing: SessionMcpRuntime | undefined,
    hasServers: boolean,
  ): Promise<{ idleTtlMs: number }> => {
    if (hasServers && store.pendingDisposals.get(runtimeKey)?.failure) {
      throw capacityRefusal(
        "MCP tools are temporarily unavailable: the previous runtime has not confirmed shutdown. This turn will continue without MCP tools; restart the Gateway before retrying.",
      );
    }
    const slot = (existing && store.runtimeSlots.get(existing)) ?? { idleTtlMs: 0 };
    if (!hasServers || store.liveRuntimeSlots.has(slot)) {
      return slot;
    }
    const cleanupDeadline = performance.now() + CAPACITY_CLEANUP_WAIT_MS;
    while (store.liveRuntimeSlots.size >= SESSION_MCP_MAX_LIVE_RUNTIMES) {
      const idle = [...store.runtimesBySessionId]
        .filter(([key, runtime]) => {
          const currentSlot = store.runtimeSlots.get(runtime);
          return (
            currentSlot !== undefined &&
            store.liveRuntimeSlots.has(currentSlot) &&
            isRuntimeIdle(key, runtime)
          );
        })
        .toSorted(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt)[0];
      const remainingMs = Math.ceil(cleanupDeadline - performance.now());
      if (!idle || remainingMs <= 0) {
        throw capacityRefusal();
      }
      const settled = await raceWithTimeout(
        retireIdleRuntimes([{ runtimeKey: idle[0], runtime: idle[1] }]).then(() => true),
        remainingMs,
        () => false,
        { ref: false },
      );
      if (!settled) {
        throw capacityRefusal();
      }
    }
    capacityNoticeActive = false;
    store.liveRuntimeSlots.add(slot);
    return slot;
  };
  const releaseEmptyRuntimeSlot = async (runtimeKey: string, runtime: SessionMcpRuntime) => {
    const slot = store.runtimeSlots.get(runtime);
    if (!slot) {
      return;
    }
    if (!runtime.joinCleanup) {
      throw new Error("MCP runtime does not expose cleanup ownership");
    }
    await runtime.joinCleanup();
    const owner = sessionMcpRuntimeOwners.get(runtime);
    if (store.runtimesBySessionId.get(runtimeKey) === runtime && owner?.hasServers() !== true) {
      store.liveRuntimeSlots.delete(slot);
      if (
        owner?.hasServers() === false &&
        (runtime.activeLeases ?? 0) === 0 &&
        Object.keys(runtime.requesterConnect?.catalog.servers ?? {}).length === 0
      ) {
        store.runtimesBySessionId.delete(runtimeKey);
        store.connectionMetaByRuntimeKey.delete(runtimeKey);
        store.runtimeSlots.delete(runtime);
        pruneSessionBookkeeping();
      }
    }
  };
  const disposeRuntime = async (
    runtimeKey: string,
    runtime: SessionMcpRuntime,
    mode: "close" | "replace" | "refresh" = "close",
  ) => {
    const receipt: RuntimeDisposalReceipt = store.pendingDisposals.get(runtimeKey) ?? {
      sessionId: runtime.sessionId,
      pending: new Map(),
    };
    receipt.agentId ??= runtimeAgentId(runtime);
    store.pendingDisposals.set(runtimeKey, receipt);
    const closing = Promise.resolve().then(async () => {
      if (mode === "refresh") {
        while (runtime.activeLeases) {
          if (!runtime.waitForLeases) {
            throw new Error("MCP runtime does not expose lease settlement");
          }
          await runtime.waitForLeases();
        }
      }
      await runtime.dispose();
      if (!runtime.joinCleanup) {
        throw new Error("MCP runtime does not expose cleanup ownership");
      }
      await runtime.joinCleanup();
    });
    receipt.pending.set(closing, mode === "refresh" ? runtime : undefined);
    try {
      await closing;
      const slot = store.runtimeSlots.get(runtime);
      if (mode !== "replace" && slot) {
        store.liveRuntimeSlots.delete(slot);
        store.runtimeSlots.delete(runtime);
      }
    } catch (error) {
      receipt.failure ??= { status: "rejected", reason: error };
      recordAgentCleanupFailure();
      throw error;
    } finally {
      receipt.pending.delete(closing);
      if (receipt.pending.size === 0 && !receipt.failure) {
        store.pendingDisposals.delete(runtimeKey);
      }
    }
  };
  const trackDisposal = (runtimeKeys: string[], close: () => Promise<void>): Promise<void> => {
    const disposal = Promise.resolve()
      .then(close)
      .catch((error: unknown) => {
        recordAgentCleanupFailure();
        throw error;
      })
      .finally(() => {
        for (const runtimeKey of runtimeKeys) {
          const pending = store.pendingDisposals.get(runtimeKey);
          pending?.pending.delete(disposal);
          if (pending?.pending.size === 0 && !pending.failure) {
            store.pendingDisposals.delete(runtimeKey);
          }
        }
        pruneSessionBookkeeping();
      });
    for (const runtimeKey of runtimeKeys) {
      const pending = store.pendingDisposals.get(runtimeKey) ?? {
        sessionId: parseRuntimeCacheSessionId(runtimeKey),
        pending: new Map(),
      };
      store.pendingDisposals.set(runtimeKey, pending);
      pending.pending.set(disposal, undefined);
    }
    return disposal;
  };
  const pruneSessionBookkeeping = () => {
    const ownedSessionIds = new Set([
      ...[...store.runtimesBySessionId.values()].map((runtime) => runtime.sessionId),
      ...[...store.runtimeWorkChains.keys(), ...store.pendingDisposals.keys()].map(
        parseRuntimeCacheSessionId,
      ),
    ]);
    const activeSessionIds = new Set<string>();
    for (const runId of listLiveAgentRunIds()) {
      if (hasAgentRunContextExecutionOwner(runId)) {
        const run = getAgentRunContext(runId);
        const sessionId = run?.sessionId ?? store.sessionIdBySessionKey.get(run?.sessionKey ?? "");
        if (sessionId) {
          ownedSessionIds.add(sessionId);
          activeSessionIds.add(sessionId);
        }
      }
    }
    catalogs.prune(
      ownedSessionIds,
      new Set([
        ...store.runtimesBySessionId.keys(),
        ...store.runtimeWorkChains.keys(),
        ...store.pendingDisposals.keys(),
      ]),
      activeSessionIds,
    );
    const retainedSessionIds = new Set([
      ...[...store.catalogByRuntimeKey.values()].map((entry) => entry.sessionId),
      ...store.advertisedScopedCatalogBySessionId.keys(),
    ]);
    store.storeClaims.prune(ownedSessionIds, retainedSessionIds);
    for (const [sessionKey, sessionId] of store.sessionIdBySessionKey) {
      if (!ownedSessionIds.has(sessionId) && !retainedSessionIds.has(sessionId)) {
        store.sessionIdBySessionKey.delete(sessionKey);
      }
    }
  };

  const runtimeKeysForSessionId = (sessionId: string): string[] => {
    const keys = new Set<string>();
    for (const [runtimeKey, runtime] of store.runtimesBySessionId.entries()) {
      if (runtime.sessionId === sessionId) {
        keys.add(runtimeKey);
      }
    }
    for (const runtimeKey of [
      ...store.runtimeWorkChains.keys(),
      ...store.pendingDisposals.keys(),
    ]) {
      if (parseRuntimeCacheSessionId(runtimeKey) === sessionId) {
        keys.add(runtimeKey);
      }
    }
    return [...keys];
  };

  const totalActiveLeasesForSessionId = (sessionId: string): number => {
    let total = 0;
    for (const runtimeKey of runtimeKeysForSessionId(sessionId)) {
      total += store.runtimesBySessionId.get(runtimeKey)?.activeLeases ?? 0;
      for (const detached of store.pendingDisposals.get(runtimeKey)?.pending.values() ?? []) {
        total += detached?.activeLeases ?? 0;
      }
    }
    return total;
  };

  const runExclusiveOnRuntimeKeys = <T>(
    runtimeKeys: string[],
    work: () => Promise<T>,
  ): Promise<T> => {
    const run = enqueueKeyedTask({
      tails: store.runtimeWorkChains,
      keys: runtimeKeys,
      task: work,
    });
    const settled: Promise<unknown> = run.then(
      () => undefined,
      () => undefined,
    );
    void settled.finally(() => {
      pruneSessionBookkeeping();
    });
    return run;
  };

  const isRuntimeIdle = (runtimeKey: string, runtime: SessionMcpRuntime): boolean =>
    (runtime.activeLeases ?? 0) === 0 &&
    !store.runtimeWorkChains.has(runtimeKey) &&
    (runtimeKey !== runtime.sessionId ||
      !listLiveAgentRunIds().some((runId) => {
        const run = getAgentRunContext(runId);
        return (
          hasAgentRunContextExecutionOwner(runId) &&
          (run?.sessionId === runtime.sessionId ||
            (!run?.sessionId &&
              runtime.sessionKey !== undefined &&
              run?.sessionKey === runtime.sessionKey))
        );
      }));

  const retireIdleRuntimes = async (
    expired: Array<{ runtimeKey: string; runtime: SessionMcpRuntime }>,
  ): Promise<void> => {
    for (const { runtimeKey } of expired) {
      store.runtimesBySessionId.delete(runtimeKey);
      store.connectionMetaByRuntimeKey.delete(runtimeKey);
    }
    const touchedSessionIds = new Set(expired.map(({ runtime }) => runtime.sessionId));
    for (const sessionId of touchedSessionIds) {
      if (runtimeKeysForSessionId(sessionId).length === 0) {
        store.deferredRetirementSessionIds.delete(sessionId);
      }
    }
    await Promise.allSettled(
      expired.map(({ runtimeKey, runtime }) => {
        const closing = runExclusiveOnRuntimeKeys([runtimeKey], () =>
          disposeRuntime(runtimeKey, runtime),
        );
        return trackDisposal([runtimeKey], () => closing);
      }),
    );
    ensureIdleSweepTimer();
  };

  const sweepIdleRuntimes = async (): Promise<void> => {
    const nowMs = store.scheduler.now();
    const expired = [...store.runtimesBySessionId].flatMap(([runtimeKey, runtime]) => {
      const idleTtlMs = store.runtimeSlots.get(runtime)?.idleTtlMs ?? 0;
      return idleTtlMs > 0 &&
        nowMs - runtime.lastUsedAt >= idleTtlMs &&
        isRuntimeIdle(runtimeKey, runtime)
        ? [{ runtimeKey, runtime }]
        : [];
    });
    await retireIdleRuntimes(expired);
  };

  const ensureIdleSweepTimer = () => {
    const enabled = [...store.runtimesBySessionId.values()].some(
      (runtime) => (store.runtimeSlots.get(runtime)?.idleTtlMs ?? 0) > 0,
    );
    if (!enabled) {
      clearIdleSweepTimer();
      return;
    }
    if (store.idleSweepJob || schedulerScope.signal.aborted) {
      return;
    }
    store.idleSweepJob = runInMcpManagerContext(() =>
      schedulerScope.schedule({
        id: "mcp:idle-runtimes",
        atMs: store.scheduler.now() + SESSION_MCP_RUNTIME_SWEEP_INTERVAL_MS,
        everyMs: SESSION_MCP_RUNTIME_SWEEP_INTERVAL_MS,
        run: () =>
          sweepIdleRuntimes().catch((error: unknown) => {
            logWarn(`bundle-mcp: idle runtime sweep failed: ${String(error)}`);
          }),
      }),
    );
  };

  const clearIdleSweepTimer = () => {
    store.idleSweepJob?.cancel();
    store.idleSweepJob = undefined;
  };

  const setScheduler = async (scheduler: GatewayScheduler): Promise<void> => {
    scheduler.signal.throwIfAborted();
    if (scheduler === store.scheduler) {
      return;
    }
    const previous = schedulerScope;
    previous.beginClose();
    store.scheduler = scheduler;
    await previous.stop();
    store.idleSweepJob = undefined;
    schedulerScope = scheduler.scope();
    ensureIdleSweepTimer();
  };

  const detachRuntime = (runtimeKey: string) => {
    const runtime = store.runtimesBySessionId.get(runtimeKey);
    store.runtimesBySessionId.delete(runtimeKey);
    store.connectionMetaByRuntimeKey.delete(runtimeKey);
    return runtime;
  };

  const disposeRuntimeKeyNow = async (runtimeKey: string): Promise<void> => {
    const runtime = detachRuntime(runtimeKey);
    if (runtime) {
      await disposeRuntime(runtimeKey, runtime);
    }
  };

  const refreshConnections = async () => {
    catalogs.clear();
    const keys = new Set([...store.runtimesBySessionId.keys(), ...store.runtimeWorkChains.keys()]);
    const receipts = [...store.pendingDisposals.values()];
    const retire = (key: string) => {
      const runtime = detachRuntime(key);
      if (!runtime) {
        return;
      }
      const closing = disposeRuntime(key, runtime, "refresh");
      if (runtime.activeLeases) {
        void closing.then(pruneSessionBookkeeping, pruneSessionBookkeeping);
        return;
      }
      return closing;
    };
    const cleanup = Promise.all([
      ...pendingMcpCleanup(receipts),
      ...Array.from(keys, (key) =>
        store.runtimeWorkChains.has(key)
          ? runExclusiveOnRuntimeKeys([key], async () => ({ closing: retire(key) })).then(
              ({ closing }) => closing,
            )
          : retire(key),
      ),
    ]);
    const confirmed = await raceWithTimeout(
      cleanup.then(
        () => true,
        () => false,
      ),
      CAPACITY_CLEANUP_WAIT_MS,
      () => false,
      { ref: false },
    );
    ensureIdleSweepTimer();
    pruneSessionBookkeeping();
    if (!confirmed || receipts.some((receipt) => receipt.failure)) {
      throw new Error(MCP_CLEANUP_UNCONFIRMED);
    }
  };

  const disposeManagedRuntimes = (
    sessionId?: string,
    opts?: {
      preserveRequiredRetirement?: boolean;
      requireStoppedScheduler?: boolean;
      expectedRuntimes?: ReadonlyMap<string, SessionMcpRuntime>;
      captureIsCurrent?: () => boolean;
      preserveActiveLeases?: boolean;
      assertCurrent?: () => void;
      agentDeletion?: {
        agentId: string;
        assertCurrent: () => void;
        deferRetirement: () => void;
      };
    },
  ): Promise<void> => {
    const runtimeKeys = [
      ...new Set(
        sessionId === undefined
          ? [
              ...store.runtimesBySessionId.keys(),
              ...store.runtimeWorkChains.keys(),
              ...store.pendingDisposals.keys(),
            ]
          : [sessionId, ...runtimeKeysForSessionId(sessionId)],
      ),
    ];
    const previousDisposals = new Set(
      runtimeKeys.flatMap((key) => [...(store.pendingDisposals.get(key)?.pending.keys() ?? [])]),
    );
    const priorDisposal = store.disposalInFlight;
    const queued = runExclusiveOnRuntimeKeys(runtimeKeys, async () => {
      await priorDisposal;
      opts?.assertCurrent?.();
      const expectedRuntimes = opts?.expectedRuntimes;
      if (opts?.captureIsCurrent && !opts.captureIsCurrent()) {
        return;
      }
      if (
        expectedRuntimes &&
        ([...expectedRuntimes].some(
          ([key, runtime]) => store.runtimesBySessionId.get(key) !== runtime,
        ) ||
          (sessionId !== undefined &&
            runtimeKeysForSessionId(sessionId).some((key) => {
              const current = store.runtimesBySessionId.get(key);
              return current && expectedRuntimes.get(key) !== current;
            })))
      ) {
        return;
      }
      if (
        opts?.preserveActiveLeases &&
        sessionId !== undefined &&
        totalActiveLeasesForSessionId(sessionId) > 0
      ) {
        store.deferredRetirementSessionIds.add(sessionId);
        return;
      }
      const deletion = opts?.agentDeletion;
      if (deletion) {
        deletion.assertCurrent();
        if (
          catalogs
            .sessionEntries(sessionId ?? "")
            .some((entry) => entry.agentId !== deletion.agentId)
        ) {
          return;
        }
        const failed = runtimeKeys
          .map((key) => store.pendingDisposals.get(key))
          .find((receipt) => receipt?.failure && receipt.agentId === deletion.agentId);
        if (failed?.failure) {
          throw failed.failure.reason;
        }
        if (
          runtimeKeys.some((key) => {
            const runtime = store.runtimesBySessionId.get(key);
            return runtime && runtimeAgentId(runtime) !== deletion.agentId;
          })
        ) {
          return;
        }
        if (sessionId !== undefined && totalActiveLeasesForSessionId(sessionId) > 0) {
          deletion.deferRetirement();
          throw new Error(
            `Session ${sessionId} still has active MCP leases; close its views and retry deletion`,
          );
        }
      }
      if (
        opts?.requireStoppedScheduler &&
        (!store.scheduler.signal.aborted ||
          (sessionId !== undefined && totalActiveLeasesForSessionId(sessionId) > 0))
      ) {
        return;
      }
      store.storeClaims.forget(sessionId);
      if (sessionId === undefined) {
        clearIdleSweepTimer();
        store.configReload = undefined;
        store.sessionIdBySessionKey.clear();
        store.deferredRetirementSessionIds.clear();
        store.requiredRetirementSessionIds.clear();
        catalogs.clear();
      } else {
        store.deferredRetirementSessionIds.delete(sessionId);
        if (opts?.preserveRequiredRetirement !== true) {
          store.requiredRetirementSessionIds.delete(sessionId);
        }
        catalogs.deleteSession(sessionId);
      }
      for (const key of runtimeKeys) {
        for (const [closing, detached] of store.pendingDisposals.get(key)?.pending ?? []) {
          if (detached) {
            previousDisposals.add(closing);
          }
        }
      }
      const outcomes = await Promise.allSettled([
        ...previousDisposals,
        ...runtimeKeys.map(async (runtimeKey) => {
          deletion?.assertCurrent();
          opts?.assertCurrent?.();
          const runtime = store.runtimesBySessionId.get(runtimeKey);
          if (deletion && runtime && runtimeAgentId(runtime) !== deletion.agentId) {
            return;
          }
          await disposeRuntimeKeyNow(runtimeKey);
        }),
      ]);
      const failed =
        outcomes.find((outcome) => outcome.status === "rejected") ??
        runtimeKeys
          .map((key) => store.pendingDisposals.get(key))
          .find(
            (receipt) =>
              receipt?.failure &&
              (!deletion || !receipt.agentId || receipt.agentId === deletion.agentId),
          )?.failure;
      ensureIdleSweepTimer();
      if (failed) {
        throw failed.reason;
      }
    });
    const disposal = trackDisposal(runtimeKeys, () => queued).catch((error: unknown) => {
      if (opts?.agentDeletion || opts?.assertCurrent || opts?.captureIsCurrent) {
        throw error;
      }
    });
    if (sessionId === undefined) {
      store.disposalInFlight = disposal;
    }
    return disposal.finally(() => {
      if (store.disposalInFlight === disposal) {
        store.disposalInFlight = undefined;
      }
    });
  };

  return {
    store,
    runtimeKeysForSessionId,
    pruneSessionBookkeeping,
    totalActiveLeasesForSessionId,
    runExclusiveOnRuntimeKeys,
    sweepIdleRuntimes,
    setScheduler,
    reserveRuntimeSlot,
    releaseEmptyRuntimeSlot,
    disposeRuntime,
    ensureIdleSweepTimer,
    disposeRuntimeKeyNow,
    refreshConnections,
    disposeManagedRuntimes,
    catalogs,
  };
}
