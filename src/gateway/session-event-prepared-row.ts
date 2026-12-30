import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  CHAT_INPUT_ECHO_ID_PATTERN,
  CHAT_INPUT_ECHO_MAX_IDS as MAX_INPUT_IDS,
} from "../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import { getRuntimeConfig } from "../config/io.js";
import { parseSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { MAX_SESSION_ROW_FACTS_KEYS } from "../config/sessions/session-transcript-worker.types.js";
import { runWithMainThreadTask } from "../infra/main-thread-stall.js";
import type { SessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import type { InternalSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { createPendingPromiseTracker } from "../shared/pending-promises.js";
import { resolveSessionEventAgentScope } from "./session-request-agent.js";
import {
  type SessionRowPreparationOptions,
  type SessionRowReadView,
  withReadySessionRows,
} from "./session-row-prepared-read.js";
import {
  isCurrentGeneration,
  type Lookup,
  type MaterializedRow,
  type Row,
} from "./session-row-projection-record.js";
import type { SessionRowProjection } from "./session-row-projection.js";

const PUBLICATIONS_PER_TURN = 8;
const PUBLICATION_BUDGET_MS = 6;
const publicationOwners = new WeakMap<
  SessionRowProjection,
  ReturnType<typeof createPublicationOwner>
>();

type PublicationWaiter = {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

export type SessionEventInputs = Pick<SessionLifecycleEvent, "inputIds" | "inputIdsIncomplete">;

const INPUT_ID = new RegExp(CHAT_INPUT_ECHO_ID_PATTERN);

export function sessionEventInputs({
  reason,
  inputIds,
  inputIdsIncomplete,
}: SessionEventInputs & { reason: string }): SessionEventInputs | undefined {
  if (reason !== "send" && reason !== "agent.input.queued") {
    return undefined;
  }
  if (inputIdsIncomplete !== undefined || !Array.isArray(inputIds) || !inputIds.length) {
    return { inputIdsIncomplete: true };
  }
  const ids = new Set<string>();
  for (const id of inputIds) {
    if (typeof id !== "string" || !INPUT_ID.test(id) || ids.add(id).size > MAX_INPUT_IDS) {
      return { inputIdsIncomplete: true };
    }
  }
  return { inputIds: [...ids] };
}

export function mergeSessionEventInputs(
  previous: SessionEventInputs,
  next: SessionEventInputs,
): SessionEventInputs {
  if (!previous.inputIds || !next.inputIds) {
    return { inputIdsIncomplete: true };
  }
  const ids = new Set([...previous.inputIds, ...next.inputIds]);
  return ids.size > MAX_INPUT_IDS ? { inputIdsIncomplete: true } : { inputIds: [...ids] };
}

export function sameGeneration(previous?: Row, next?: Row) {
  return previous ? isCurrentGeneration(previous, next) : !next;
}

type LifecyclePublication = {
  captured?: Row;
  inputs?: SessionEventInputs;
};

type QueuedPublication = {
  queries: (config: SessionRowReadView["state"]["cfg"]) => readonly Lookup[];
  consume: (read: SessionRowReadView) => unknown;
  options: SessionRowPreparationOptions | undefined;
  coalesceKey?: string;
  onError?: (error: unknown) => void;
  lifecycleLimited?: LifecyclePublication;
  mainThreadTask?: string;
  tick: number;
  inContext: ReturnType<typeof AsyncLocalStorage.snapshot>;
  waiters: PublicationWaiter[];
};

type QueuedPublicationOptions = {
  coalesceKey?: string;
  sessionKey?: string;
  onError?: (error: unknown) => void;
  lifecycleLimited?: LifecyclePublication;
  mainThreadTask?: string;
};

function settleWaiters(
  waiters: readonly PublicationWaiter[],
  outcome: { ok: true; value: unknown } | { ok: false; error: unknown },
) {
  for (const waiter of waiters) {
    if (outcome.ok) {
      waiter.resolve(outcome.value);
    } else {
      waiter.reject(outcome.error);
    }
  }
}

type LaneKey = string | symbol;

type SessionLane = {
  entries: QueuedPublication[];
  head: number;
  inFlight: boolean;
};

function peekLane(lane: SessionLane): QueuedPublication | undefined {
  if (lane.head > 32 && lane.head * 2 >= lane.entries.length) {
    lane.entries = lane.entries.slice(lane.head);
    lane.head = 0;
  }
  return lane.head < lane.entries.length ? lane.entries[lane.head] : undefined;
}

function createPublicationOwner(projection: SessionRowProjection) {
  const pending = new Set<Promise<unknown>>();
  const deferred = Symbol("publication-deferred");
  const lanes = new Map<LaneKey, SessionLane>();
  const readyLanes = new Set<LaneKey>();
  const lifecycleBlockedLanes = new Set<LaneKey>();
  let activeLifecycleCount = 0;
  let enqueueTick = 0;
  let tickTimer: ReturnType<typeof setImmediate> | undefined;
  let turnConsumed = 0;
  let turnStartedAt = 0;
  let turnReset: ReturnType<typeof setImmediate> | undefined;
  let flushTimer: ReturnType<typeof setImmediate> | undefined;
  const track = createPendingPromiseTracker(pending);

  function ensureEnqueueTick(): number {
    if (!tickTimer) {
      tickTimer = setImmediate(() => {
        tickTimer = undefined;
        enqueueTick++;
      });
      tickTimer.unref?.();
    }
    return enqueueTick;
  }

  function ensureTurnWindow(): number {
    const now = performance.now();
    if (!turnReset) {
      turnConsumed = 0;
      turnStartedAt = now;
      turnReset = setImmediate(() => {
        turnReset = undefined;
      });
      turnReset.unref?.();
    }
    return now;
  }

  function isTurnBudgetSpent(now: number): boolean {
    return turnConsumed >= PUBLICATIONS_PER_TURN || now - turnStartedAt >= PUBLICATION_BUDGET_MS;
  }

  function scheduleFlush() {
    flushTimer ??= setImmediate(flush);
  }

  function classifyLane(laneKey: LaneKey, lane: SessionLane) {
    if (lane.inFlight) {
      readyLanes.delete(laneKey);
      lifecycleBlockedLanes.delete(laneKey);
      return;
    }
    const next = peekLane(lane);
    if (!next) {
      readyLanes.delete(laneKey);
      lifecycleBlockedLanes.delete(laneKey);
      lanes.delete(laneKey);
      return;
    }
    if (next.lifecycleLimited && activeLifecycleCount >= MAX_SESSION_ROW_FACTS_KEYS) {
      readyLanes.delete(laneKey);
      if (!lifecycleBlockedLanes.has(laneKey)) {
        lifecycleBlockedLanes.add(laneKey);
      }
      return;
    }
    lifecycleBlockedLanes.delete(laneKey);
    if (!readyLanes.has(laneKey)) {
      readyLanes.add(laneKey);
    }
  }

  function promoteLifecycleBlockedLanes() {
    let available = MAX_SESSION_ROW_FACTS_KEYS - activeLifecycleCount;
    while (available > 0 && lifecycleBlockedLanes.size > 0) {
      const laneKey = lifecycleBlockedLanes.values().next().value;
      if (laneKey === undefined) {
        break;
      }
      lifecycleBlockedLanes.delete(laneKey);
      const lane = lanes.get(laneKey);
      if (lane) {
        classifyLane(laneKey, lane);
      }
      available--;
    }
  }

  async function runEntry(
    laneKey: LaneKey,
    lane: SessionLane,
    entry: QueuedPublication,
  ): Promise<void> {
    let shouldRequeue = false;
    try {
      const value = await entry.inContext(() => {
        const prepare = () =>
          projection.withPreparedExactRows(
            entry.queries,
            (read) => {
              const now = ensureTurnWindow();
              if (turnConsumed > 0 && isTurnBudgetSpent(now)) {
                return deferred;
              }
              turnConsumed++;
              return entry.consume(read);
            },
            entry.options,
          );
        return entry.mainThreadTask
          ? runWithMainThreadTask(entry.mainThreadTask, prepare)
          : prepare();
      });
      if (value === deferred) {
        shouldRequeue = true;
      } else {
        settleWaiters(entry.waiters, { ok: true, value });
      }
    } catch (error) {
      try {
        entry.onError?.(error);
      } finally {
        settleWaiters(entry.waiters, { ok: false, error });
      }
    } finally {
      lane.inFlight = false;
      if (entry.lifecycleLimited) {
        activeLifecycleCount--;
      }
      if (shouldRequeue) {
        if (lane.head > 0) {
          lane.entries[--lane.head] = entry;
        } else {
          lane.entries.unshift(entry);
        }
      }
      classifyLane(laneKey, lane);
      if (entry.lifecycleLimited) {
        promoteLifecycleBlockedLanes();
      }
      if (readyLanes.size > 0) {
        scheduleFlush();
      }
    }
  }

  function flush() {
    flushTimer = undefined;
    clearImmediate(turnReset);
    turnReset = undefined;
    const now = ensureTurnWindow();
    let dispatched = 0;
    let scanned = 0;
    while (
      readyLanes.size > 0 &&
      dispatched < PUBLICATIONS_PER_TURN &&
      !isTurnBudgetSpent(scanned === 0 ? now : performance.now())
    ) {
      scanned++;
      const laneKey = readyLanes.values().next().value;
      if (laneKey === undefined) {
        break;
      }
      readyLanes.delete(laneKey);
      const lane = lanes.get(laneKey);
      if (!lane || lane.inFlight) {
        continue;
      }
      const entry = peekLane(lane);
      if (!entry) {
        lanes.delete(laneKey);
        continue;
      }
      if (entry.lifecycleLimited && activeLifecycleCount >= MAX_SESSION_ROW_FACTS_KEYS) {
        lifecycleBlockedLanes.add(laneKey);
        continue;
      }
      lane.head++;
      if (lane.head >= lane.entries.length) {
        lane.entries.length = 0;
        lane.head = 0;
      }
      lane.inFlight = true;
      if (entry.lifecycleLimited) {
        activeLifecycleCount++;
      }
      dispatched++;
      void track(runEntry(laneKey, lane, entry));
    }
    if (readyLanes.size === 0 && lifecycleBlockedLanes.size > 0) {
      promoteLifecycleBlockedLanes();
    }
    if (readyLanes.size > 0) {
      scheduleFlush();
    }
  }

  const rows = {
    withPreparedExactRows<T>(
      queries: (config: SessionRowReadView["state"]["cfg"]) => readonly Lookup[],
      consume: (read: SessionRowReadView) => T,
      options?: SessionRowPreparationOptions,
      publication?: QueuedPublicationOptions,
    ): Promise<T> {
      if (options?.selection) {
        return track(projection.withPreparedExactRows(queries, consume, options));
      }
      const { coalesceKey, sessionKey, onError, lifecycleLimited, mainThreadTask } =
        publication ?? {};
      const inContext = AsyncLocalStorage.snapshot();
      return track(
        new Promise<T>((resolve, reject) => {
          const waiter: PublicationWaiter = {
            // SAFETY: waiter resolves with the value produced by this entry's own consume callback.
            resolve: resolve as (value: unknown) => void,
            reject,
          };
          const fullCoalesceKey =
            coalesceKey !== undefined
              ? `${options?.includeAncestors ? 1 : 0}:${options?.metadataOnly ? 1 : 0}:${options?.committedAccess ? 1 : 0}\0${coalesceKey}`
              : undefined;
          const laneKey: LaneKey = sessionKey ?? Symbol("anon-publication");
          let lane = lanes.get(laneKey);
          if (!lane) {
            lane = { entries: [], head: 0, inFlight: false };
            lanes.set(laneKey, lane);
          }
          const tick = ensureEnqueueTick();
          const tail =
            lane.head < lane.entries.length ? lane.entries[lane.entries.length - 1] : undefined;
          if (
            fullCoalesceKey !== undefined &&
            sessionKey !== undefined &&
            tail !== undefined &&
            tail.coalesceKey === fullCoalesceKey &&
            sameGeneration(tail.lifecycleLimited?.captured, lifecycleLimited?.captured) &&
            tail.tick === tick
          ) {
            tail.queries = queries;
            tail.consume = consume;
            tail.options = options;
            tail.onError = onError;
            const previous = tail.lifecycleLimited?.inputs;
            if (lifecycleLimited?.inputs && previous) {
              lifecycleLimited.inputs = mergeSessionEventInputs(previous, lifecycleLimited.inputs);
            }
            tail.lifecycleLimited = lifecycleLimited;
            tail.mainThreadTask = mainThreadTask;
            tail.inContext = inContext;
            tail.waiters.push(waiter);
            classifyLane(laneKey, lane);
            if (readyLanes.size > 0) {
              scheduleFlush();
            }
            return;
          }
          const entry: QueuedPublication = {
            queries,
            consume,
            options,
            coalesceKey: fullCoalesceKey,
            onError,
            lifecycleLimited,
            mainThreadTask,
            tick,
            inContext,
            waiters: [waiter],
          };
          if (
            fullCoalesceKey === undefined &&
            !lane.inFlight &&
            lane.head >= lane.entries.length &&
            (!turnReset || !isTurnBudgetSpent(performance.now())) &&
            (!lifecycleLimited || activeLifecycleCount < MAX_SESSION_ROW_FACTS_KEYS)
          ) {
            lane.inFlight = true;
            if (lifecycleLimited) {
              activeLifecycleCount++;
            }
            void track(runEntry(laneKey, lane, entry));
            return;
          }
          lane.entries.push(entry);
          classifyLane(laneKey, lane);
          if (readyLanes.size > 0) {
            scheduleFlush();
          }
        }),
      );
    },
  };
  return {
    rows: {
      ...rows,
      track,
      withReadyRows<T>(
        queries: (config: SessionRowReadView["state"]["cfg"]) => readonly Lookup[],
        consume: (read: SessionRowReadView) => T,
        options?: SessionRowPreparationOptions,
        publication?: QueuedPublicationOptions,
      ) {
        return track(
          withReadySessionRows(
            {
              withPreparedExactRows: (q, c, o) => rows.withPreparedExactRows(q, c, o, publication),
            },
            queries,
            consume,
            options,
          ),
        );
      },
    },
    async drain() {
      while (pending.size > 0) {
        await Promise.allSettled(pending);
      }
      clearImmediate(flushTimer);
      flushTimer = undefined;
      clearImmediate(tickTimer);
      tickTimer = undefined;
      clearImmediate(turnReset);
      turnReset = undefined;
    },
  };
}

export function sessionEventPublicationRows(projection: SessionRowProjection) {
  let owner = publicationOwners.get(projection);
  if (!owner) {
    owner = createPublicationOwner(projection);
    publicationOwners.set(projection, owner);
  }
  return owner.rows;
}

export async function drainSessionEventPublications(projection: SessionRowProjection) {
  await publicationOwners.get(projection)?.drain();
}

export async function withPreparedEventRow(
  projection: SessionRowProjection | undefined,
  query: { key: string; agentId: string; storePath?: string } | undefined,
  publish: (
    read?: SessionRowReadView,
    ancestors?: ReturnType<SessionRowProjection["ancestorRows"]>,
    record?: MaterializedRow,
  ) => void,
  coalesceKey?: string,
  onError?: (error: unknown) => void,
  lifecycleLimited?: LifecyclePublication,
) {
  if (!projection || !query) {
    publish();
    return;
  }
  await sessionEventPublicationRows(projection).withReadyRows(
    () => [query],
    (read) => {
      const record = read.describe(query);
      const ancestors = record ? projection.ancestorRows(record, read) : undefined;
      if (record && projection.needsEntryPreparation()) {
        const children = new Set<string>();
        for (const row of [record, ...(ancestors ?? [])]) {
          for (const group of row.materialized.row.swarm?.groups ?? []) {
            for (const child of group.children ?? []) {
              children.add(child.sessionKey);
            }
          }
        }
        for (const key of children) {
          read.selectEntries({ key });
        }
      }
      publish(read, ancestors, record);
    },
    { includeAncestors: true },
    {
      coalesceKey,
      sessionKey: `${query.agentId}\0${query.key}`,
      onError,
      lifecycleLimited,
      mainThreadTask: "gateway:session-event",
    },
  );
}

export async function withPreparedSessionEventRow(
  projection: SessionRowProjection | undefined,
  sessionKey: string,
  eventAgentId: string | undefined,
  publish: Parameters<typeof withPreparedEventRow>[2],
  coalesceKey?: string,
) {
  if (!projection) {
    publish();
    return;
  }
  const routingAgentId = resolveSessionEventAgentScope(
    getRuntimeConfig(),
    sessionKey,
    eventAgentId,
  )?.[1];
  if (routingAgentId) {
    await withPreparedEventRow(
      projection,
      { key: sessionKey, agentId: routingAgentId },
      publish,
      coalesceKey,
    );
    return;
  }
  do {
    await projection.ensureMaterialized();
  } while (projection.needsMaterialization);
  publish();
}

export function readTranscriptUpdateLifecycleOwner(
  update: InternalSessionTranscriptUpdate,
  projection: SessionRowProjection | undefined,
): { sessionId: string; lifecycleRevision?: string } | undefined {
  const marker = parseSqliteSessionFileMarker(update.sessionFile);
  const sessionKey =
    normalizeOptionalString(update.target?.sessionKey) ??
    normalizeOptionalString(update.sessionKey) ??
    (marker ? projection?.findBySessionId(marker)[0]?.key : undefined);
  if (!sessionKey) {
    return undefined;
  }
  const agentId =
    normalizeOptionalString(update.target?.agentId) ??
    normalizeOptionalString(update.agentId) ??
    marker?.agentId;
  const sessionId =
    normalizeOptionalString(update.target?.sessionId) ??
    normalizeOptionalString(update.sessionId) ??
    marker?.sessionId;
  const storePath = normalizeOptionalString(update.target?.storePath) ?? marker?.storePath;
  const ownerAgentId =
    agentId ?? resolveSessionEventAgentScope(getRuntimeConfig(), sessionKey)?.[1];
  const entry = ownerAgentId
    ? projection?.capture({ agentId: ownerAgentId, key: sessionKey, storePath })?.entry
    : undefined;
  if (!entry || (sessionId && entry.sessionId !== sessionId)) {
    return undefined;
  }
  const lifecycleRevision = normalizeOptionalString(entry.lifecycleRevision);
  return { sessionId: entry.sessionId, ...(lifecycleRevision ? { lifecycleRevision } : {}) };
}
