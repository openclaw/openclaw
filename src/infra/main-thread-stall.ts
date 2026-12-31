import { AsyncLocalStorage } from "node:async_hooks";
import { tracingChannel } from "node:diagnostics_channel";
import { performance } from "node:perf_hooks";
import { versions } from "node:process";
import { promiseHooks } from "node:v8";
import { runWithAsyncStore } from "../shared/async-store.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  getOutboundHttpBodyMetrics,
  type OutboundHttpFamily,
} from "./net/outbound-http-body-metrics.js";
import { getReceivedWorkerMessageCount } from "./worker-message-metrics.js";

const STALL_MS = 250;
const UNATTRIBUTED_STALL_MS = 1_000;
const HEARTBEAT_MS = 20;
const MAX_PENDING_STALLS = 8;
const MAX_TRACKED_ORIGINS = 32;
const MAX_REPORTED_ORIGINS = 4;
const MAX_ORIGIN_LABEL_LENGTH = 64;

type OriginWork = { syncMs: number; calls: number; promiseContinuations: number };
type StallComposition = {
  workerMessages: number;
  taskCalls: number;
  scopedSyncMs: number;
  origins: (OriginWork & { task: string })[];
  originsCapped?: true;
};

type TaskObserver = {
  run<T>(name: string, run: () => T, phase?: string | null): T;
  currentName(): string | undefined;
  stop(): void;
};
type TaskStep = { name: string | undefined; outer: TaskScope | undefined };
type TaskScope = string | TaskStep;
type MainThreadTaskState = { observer?: TaskObserver; context: AsyncLocalStorage<TaskScope> };

const nativeSpawn = tracingChannel("child_process.spawn");

const taskState = resolveGlobalSingleton<MainThreadTaskState>(
  Symbol.for("openclaw.mainThreadTask"),
  () => ({ context: new AsyncLocalStorage<TaskScope>() }),
);

/** Skips ended steps, so work that outlives a step falls back to the scope still running around it. */
function currentTaskScope(): TaskScope | undefined {
  let scope = taskState.context.getStore();
  while (typeof scope === "object" && scope.name === undefined) {
    scope = scope.outer;
  }
  return scope;
}

function currentTaskScopeName(): string | undefined {
  const scope = currentTaskScope();
  return typeof scope === "object" ? scope.name : scope;
}

export function getMainThreadTaskName(): string | undefined {
  return taskState.observer?.currentName() ?? currentTaskScopeName();
}

export function runWithMainThreadTask<T>(name: string, run: () => T, phase?: string | null): T {
  const observer = taskState.observer;
  return observer ? observer.run(name, run, phase) : run();
}

/** Like runWithMainThreadTask, but the name ends with the step instead of following work it leaves running. */
export async function runWithMainThreadTaskStep<T>(
  name: string,
  run: () => Promise<T> | T,
): Promise<T> {
  const observer = taskState.observer;
  if (!observer) {
    return await run();
  }
  const step: TaskStep = { name, outer: currentTaskScope() };
  try {
    return await observer.run(name, () => runWithAsyncStore(taskState.context, step, run), null);
  } finally {
    step.name = undefined;
  }
}

export function createMainThreadStallMonitor(now: () => number = () => performance.now()) {
  taskState.observer?.stop();
  const pending: {
    elapsedMs: number;
    task: string;
    taskMs: number;
    startedAt: number;
    endedAt: number;
    promiseContinuations?: number;
    composition?: StallComposition;
    outboundHttp?: Partial<Record<OutboundHttpFamily, { bytes: number; chunks: number }>>;
  }[] = [];
  let heartbeat: NodeJS.Timeout | undefined;
  const timing = new Float64Array(5);
  const heartbeatAt = 0,
    delayMaxMs = 1,
    startedAt = 2,
    segmentAt = 3,
    longestMs = 4;
  timing[heartbeatAt] = now();
  let dropped = 0;
  let unattributedDropped = 0;
  let active = false;
  let task = "unattributed";
  let phase: string | undefined;
  let longestTask = task;
  let longestPhase: string | undefined;
  let resumedPromise: Promise<unknown> | undefined;
  let stopContinuations: (() => void) | undefined;
  let promiseContinuations = 0;
  let previousWorkerMessages = 0;
  const origins = new Map<string, OriginWork>();
  const overflowOrigin: OriginWork = { syncMs: 0, calls: 0, promiseContinuations: 0 };
  const originWork = (name: string) => {
    let work = origins.get(name);
    if (work === undefined) {
      if (origins.size >= MAX_TRACKED_ORIGINS) {
        return overflowOrigin;
      }
      work = { syncMs: 0, calls: 0, promiseContinuations: 0 };
      origins.set(name, work);
    }
    return work;
  };
  const clearOrigins = () => {
    origins.clear();
    overflowOrigin.syncMs = 0;
    overflowOrigin.calls = 0;
    overflowOrigin.promiseContinuations = 0;
  };
  const readComposition = (workerMessages: number): StallComposition => {
    let taskCalls = overflowOrigin.calls;
    let scopedSyncMs = overflowOrigin.syncMs;
    for (const work of origins.values()) {
      taskCalls += work.calls;
      scopedSyncMs += work.syncMs;
    }
    return {
      workerMessages,
      taskCalls,
      scopedSyncMs: Math.round(scopedSyncMs),
      origins: [...origins]
        .filter(([name]) => name.length <= MAX_ORIGIN_LABEL_LENGTH && /^[\w.:-]+$/u.test(name))
        .toSorted((left, right) => right[1].syncMs - left[1].syncMs)
        .slice(0, MAX_REPORTED_ORIGINS)
        .map(([name, work]) => ({
          task: name,
          syncMs: Math.round(work.syncMs),
          calls: work.calls,
          promiseContinuations: work.promiseContinuations,
        })),
      ...(overflowOrigin.calls + overflowOrigin.promiseContinuations + overflowOrigin.syncMs >
        0 && {
        originsCapped: true,
      }),
    };
  };
  const httpTotals = getOutboundHttpBodyMetrics();
  const previousBodyCounts = httpTotals.map(({ bytes, chunks }) => ({ bytes, chunks }));
  const readOutboundHttp = (include: boolean) => {
    let delta: (typeof pending)[number]["outboundHttp"];
    for (let index = 0; index < httpTotals.length; index++) {
      const { family, bytes, chunks } = httpTotals[index]!;
      const previous = previousBodyCounts[index]!;
      if (include && chunks > previous.chunks) {
        (delta ??= {})[family] = {
          bytes: bytes - previous.bytes,
          chunks: chunks - previous.chunks,
        };
      }
      previous.bytes = bytes;
      previous.chunks = chunks;
    }
    return delta;
  };
  const observeLoop = () => {
    const at = now();
    const workerMessages = getReceivedWorkerMessageCount();
    const received = workerMessages - previousWorkerMessages;
    previousWorkerMessages = workerMessages;
    const from = timing[heartbeatAt]!;
    timing[heartbeatAt] = at;
    const elapsedMs = at - from;
    const delayed =
      elapsedMs > UNATTRIBUTED_STALL_MS &&
      !pending.some(
        (stall) => stall.startedAt <= from + HEARTBEAT_MS && stall.endedAt >= at - HEARTBEAT_MS,
      );
    const outboundHttp = readOutboundHttp(delayed && pending.length < MAX_PENDING_STALLS);
    const continuations = promiseContinuations;
    promiseContinuations = 0;
    if (!delayed) {
      clearOrigins();
      return;
    }
    if (pending.length < MAX_PENDING_STALLS) {
      if (active && task !== "unattributed") {
        originWork(task).syncMs += at - Math.max(from, timing[segmentAt]!);
      }
      pending.push({
        elapsedMs,
        task: "unattributed",
        taskMs: elapsedMs,
        startedAt: from,
        endedAt: at,
        ...(stopContinuations && { promiseContinuations: continuations }),
        composition: readComposition(received),
        ...(outboundHttp && { outboundHttp }),
      });
    } else {
      unattributedDropped++;
    }
    clearOrigins();
  };
  const segment = (at: number, completed?: "call" | "promise") => {
    const elapsed = at - timing[segmentAt]!;
    if (heartbeat && task !== "unattributed") {
      const work = originWork(task);
      work.syncMs += at - Math.max(timing[heartbeatAt]!, timing[segmentAt]!);
      if (completed === "call") {
        work.calls++;
      } else if (completed === "promise") {
        work.promiseContinuations++;
      }
    }
    if (elapsed > timing[longestMs]!) {
      longestTask = task;
      longestPhase = phase;
      timing[longestMs] = elapsed;
    }
    timing[segmentAt] = at;
  };
  const begin = (name: string, at: number) => {
    active = true;
    timing[startedAt] = timing[segmentAt] = at;
    task = longestTask = name;
    phase = longestPhase = undefined;
    timing[longestMs] = 0;
  };
  const finish = (at: number) => {
    active = false;
    const elapsedMs = at - timing[startedAt]!;
    timing[delayMaxMs] = Math.max(timing[delayMaxMs]!, elapsedMs);
    if (elapsedMs >= STALL_MS) {
      if (pending.length < MAX_PENDING_STALLS) {
        pending.push({
          elapsedMs,
          task: longestPhase ? `${longestTask}:${longestPhase}` : longestTask,
          taskMs: timing[longestMs]!,
          startedAt: timing[startedAt]!,
          endedAt: at,
        });
      } else {
        dropped++;
      }
    }
  };
  const continuations = {
    before(promise: Promise<unknown>) {
      promiseContinuations++;
      const name = currentTaskScopeName();
      if (!active && name !== undefined) {
        resumedPromise = promise;
        begin(name, now());
      } else if (name !== undefined) {
        originWork(name).promiseContinuations++;
      }
    },
    after(promise: Promise<unknown>) {
      if (resumedPromise === promise) {
        resumedPromise = undefined;
        const at = now();
        segment(at, "promise");
        finish(at);
      }
    },
  };
  let spawnScope: { ownsTurn: boolean; previousPhase: string | undefined } | undefined;
  const spawnEvents = {
    start() {
      const at = now();
      const ownsTurn = !active;
      if (ownsTurn) {
        begin(currentTaskScopeName() ?? "process:spawn", at);
      } else {
        segment(at);
      }
      spawnScope = { ownsTurn, previousPhase: phase };
      phase ??= "native-spawn";
    },
    end() {
      if (!spawnScope) {
        return;
      }
      const { ownsTurn, previousPhase } = spawnScope;
      spawnScope = undefined;
      const at = now();
      segment(at);
      phase = previousPhase;
      if (ownsTurn) {
        finish(at);
      }
    },
    error: () => spawnEvents.end(),
  };
  nativeSpawn.subscribe(spawnEvents);
  const observer: TaskObserver = {
    currentName: () => (active ? task : undefined),
    stop() {
      nativeSpawn.unsubscribe(spawnEvents);
      clearInterval(heartbeat);
      heartbeat = undefined;
      stopContinuations?.();
      stopContinuations = undefined;
      resumedPromise = undefined;
      clearOrigins();
      if (taskState.observer === observer) {
        delete taskState.observer;
        taskState.context.disable();
      }
      pending.length = 0;
      dropped = 0;
      unattributedDropped = 0;
      timing[delayMaxMs] = 0;
    },
    run(name, run, taskPhase) {
      const enteredAt = now();
      const ownsTurn = !active;
      if (ownsTurn) {
        begin("unattributed", enteredAt);
      } else {
        segment(enteredAt);
      }
      const previous = task;
      const previousPhase = phase;
      task = name;
      phase = taskPhase ?? undefined;
      try {
        return taskPhase === undefined ? runWithAsyncStore(taskState.context, name, run) : run();
      } finally {
        const at = now();
        segment(at, "call");
        task = previous;
        phase = previousPhase;
        if (ownsTurn) {
          finish(at);
        }
      }
    },
  };
  taskState.observer = observer;
  return {
    setEventLoopSampling(enabled: boolean) {
      if (enabled === Boolean(heartbeat)) {
        return;
      }
      clearInterval(heartbeat);
      timing[heartbeatAt] = now();
      promiseContinuations = 0;
      previousWorkerMessages = getReceivedWorkerMessageCount();
      clearOrigins();
      readOutboundHttp(false);
      heartbeat = enabled
        ? runInDetachedAsyncContext(() => setInterval(observeLoop, HEARTBEAT_MS).unref())
        : undefined;
      if (enabled && !versions.bun) {
        const stop = promiseHooks.createHook(continuations);
        stopContinuations = () => stop();
      } else {
        stopContinuations?.();
        stopContinuations = undefined;
        if (resumedPromise !== undefined) {
          resumedPromise = undefined;
          active = false;
        }
      }
    },
    drain() {
      if (heartbeat) {
        observeLoop();
      }
      const stalls = pending.splice(0);
      const omitted = dropped;
      const omittedUnattributed = unattributedDropped;
      dropped = 0;
      unattributedDropped = 0;
      const maximum = timing[delayMaxMs]!;
      timing[delayMaxMs] = 0;
      return {
        stalls,
        dropped: omitted,
        unattributedDropped: omittedUnattributed,
        delayMaxMs: maximum,
      };
    },
    reset() {
      timing[heartbeatAt] = now();
      promiseContinuations = 0;
      previousWorkerMessages = getReceivedWorkerMessageCount();
      clearOrigins();
      readOutboundHttp(false);
      pending.length = 0;
      dropped = 0;
      unattributedDropped = 0;
      timing[delayMaxMs] = 0;
      timing[startedAt] = timing[segmentAt] = now();
      timing[longestMs] = 0;
      longestTask = task;
      longestPhase = phase;
    },
    stop: () => observer.stop(),
  };
}
