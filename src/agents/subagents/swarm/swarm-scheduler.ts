import { AsyncLocalStorage } from "node:async_hooks";
import { sanitizeForLog } from "../../../../packages/terminal-core/src/ansi.js";
import { notifyGatewayWorkMetricsChanged } from "../../../infra/gateway-work-metrics-events.js";
import { hasRetainedPluginRuntimeCloseError } from "../../../plugins/runtime-close-error.js";
import { SWARM_LANE_PREFIX, type CommandLaneConfiguration } from "../../../process/lanes.js";
import {
  AsyncWorkScope,
  getAsyncWorkSignal,
  trackAsyncWork,
} from "../../../shared/async-work-scope.js";
import { createDeferredCore } from "../../../shared/deferred.js";

type SwarmRemovalReason = "cancelled" | "shutdown";

type SwarmLaunch = {
  start: () => Promise<void>;
  onStartFailure: (error: unknown) => boolean | Promise<boolean>;
  onRemoved?: (reason: SwarmRemovalReason) => Promise<void>;
  lifecycleOwner?: object;
  signal?: AbortSignal;
};

type SwarmPreparation = {
  onRemoved: Promise<SwarmLaunch["onRemoved"]>;
  lifecycleOwner?: object;
};

type QueuedSwarmRun = {
  runId: string;
  owner?: object;
  onCapacityChange?: () => void;
  reportedCapacityWait?: boolean;
  launch?: SwarmLaunch;
  preparation?: SwarmPreparation;
  pendingLaunch?: Promise<void>;
  removal?: Promise<boolean>;
  removalReason?: SwarmRemovalReason;
  callbackWork?: AsyncWorkScope;
  removeAbortListener?: () => void;
  holds: number;
};

type SwarmGroupLane = {
  groupId: string;
  limit: number;
  active: Set<string>;
  queue: QueuedSwarmRun[];
  pumpScheduled: boolean;
};

function bindSwarmLaunchWork<Args extends unknown[], Result>(
  run: (...args: Args) => Result | Promise<Result>,
  owner?: QueuedSwarmRun,
): (...args: Args) => Promise<Result> {
  return AsyncLocalStorage.bind(async (...args: Args) => {
    const work = new AsyncWorkScope();
    if (owner) {
      owner.callbackWork = work;
      if (owner.removal) {
        work.beginClose();
      }
    }
    try {
      return await work.track(() => run(...args));
    } finally {
      try {
        await AsyncWorkScope.runWhenAllIdle(
          () => [work],
          () => work.run(() => work.drain()),
        );
      } finally {
        if (owner?.callbackWork === work) {
          owner.callbackWork = undefined;
        }
      }
    }
  });
}

const lanes = new Map<string, SwarmGroupLane>();
const pendingRemovals = new Set<QueuedSwarmRun>();
const pendingLaunches = new Set<QueuedSwarmRun>();
const runLocations = new Map<
  string,
  | { lane: SwarmGroupLane; state: "active"; item?: QueuedSwarmRun }
  | { lane: SwarmGroupLane; state: "queued"; item: QueuedSwarmRun }
>();
let reservationRevision = 0;

function publishCapacityChange(item: QueuedSwarmRun) {
  if (!item.owner) {
    return;
  }
  const waiting = isSwarmRunWaitingForCapacity(item.runId, item.owner);
  if (waiting !== (item.reportedCapacityWait === true)) {
    item.reportedCapacityWait = waiting;
    notifyGatewayWorkMetricsChanged({ runId: item.runId });
    item.onCapacityChange?.();
  }
}

function publishLaneCapacityChange(lane: SwarmGroupLane, previouslyFull: boolean) {
  if (previouslyFull !== lane.active.size >= lane.limit) {
    for (const item of lane.queue) {
      publishCapacityChange(item);
    }
  }
}

function finalizeRemovedRun(
  item: QueuedSwarmRun,
  reason: SwarmRemovalReason = "cancelled",
): Promise<boolean> {
  item.removeAbortListener?.();
  item.removeAbortListener = undefined;
  if (reason === "shutdown") {
    item.removalReason = reason;
  }
  if ((item.launch || item.preparation) && !item.removal) {
    item.removalReason = reason;
    pendingRemovals.add(item);
    const cleanup = async () => {
      const [preparation, launch] = await Promise.allSettled([
        item.preparation?.onRemoved,
        item.pendingLaunch,
      ]);
      const onRemoved =
        item.launch?.onRemoved ??
        (preparation.status === "fulfilled" ? preparation.value : undefined);
      await onRemoved?.(item.removalReason ?? reason);
      if (preparation.status === "rejected") {
        throw preparation.reason;
      }
      if (launch.status === "rejected") {
        throw launch.reason;
      }
      return onRemoved !== undefined;
    };
    item.removal = getAsyncWorkSignal()?.aborted ? cleanup() : trackAsyncWork(cleanup);
    item.callbackWork?.beginClose();
    void item.removal.then(
      () => pendingRemovals.delete(item),
      (error: unknown) => {
        console.warn(`[swarm] Failed queued launch cleanup: ${sanitizeForLog(String(error))}`);
      },
    );
  }
  return item.removal ?? Promise.resolve(false);
}

async function startQueuedRun(lane: SwarmGroupLane, item: QueuedSwarmRun, launch: SwarmLaunch) {
  item.removeAbortListener?.();
  item.removeAbortListener = undefined;
  lane.active.add(item.runId);
  runLocations.set(item.runId, { lane, state: "active", item });
  publishCapacityChange(item);
  publishLaneCapacityChange(lane, false);
  try {
    await launch.start();
  } catch (error) {
    let failurePersisted = false;
    try {
      failurePersisted = await launch.onStartFailure(error);
    } catch (cleanupError) {
      console.warn(`[swarm] Failed launch cleanup: ${sanitizeForLog(String(cleanupError))}`);
      if (hasRetainedPluginRuntimeCloseError(cleanupError)) {
        void finalizeRemovedRun(item);
      }
    }
    const location = runLocations.get(item.runId);
    if (location?.state !== "active" || location.lane !== lane || location.item !== item) {
      void finalizeRemovedRun(item);
      return;
    }
    if (failurePersisted) {
      releaseSwarmRun(item.runId);
    }
  }
}

function bindSwarmLaunchSignal(item: QueuedSwarmRun, signal?: AbortSignal): void {
  item.removeAbortListener?.();
  item.removeAbortListener = undefined;
  if (!signal) {
    return;
  }
  const abort = () => {
    const location = runLocations.get(item.runId);
    if (location?.state === "queued" && location.item === item) {
      removeQueuedSwarmRun(item.runId);
    }
  };
  item.removeAbortListener = () => signal.removeEventListener("abort", abort);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) {
    abort();
  }
}

function pumpLane(lane: SwarmGroupLane) {
  if (lane.pumpScheduled) {
    return;
  }
  lane.pumpScheduled = true;
  queueMicrotask(() => {
    lane.pumpScheduled = false;
    while (lanes.get(lane.groupId) === lane && lane.active.size < lane.limit) {
      const next = lane.queue[0];
      if (!next?.launch || next.holds > 0) {
        return;
      }
      lane.queue.shift();
      const completion = createDeferredCore();
      next.pendingLaunch = completion.promise;
      pendingLaunches.add(next);
      void startQueuedRun(lane, next, next.launch)
        .finally(() => pendingLaunches.delete(next))
        .then(completion.resolve, completion.reject);
    }
  });
}

function ensureLane(params: Parameters<typeof reserveSwarmRun>[0]): SwarmGroupLane {
  const lane = lanes.get(params.groupId) ?? {
    groupId: params.groupId,
    limit: params.maxConcurrent,
    active: new Set<string>(),
    queue: [],
    pumpScheduled: false,
  };
  const previouslyFull = lane.active.size >= lane.limit;
  lanes.set(params.groupId, lane);
  lane.limit = params.maxConcurrent;
  for (const runId of params.activeRunIds) {
    if (runLocations.has(runId)) {
      continue;
    }
    lane.active.add(runId);
    runLocations.set(runId, { lane, state: "active" });
  }
  publishLaneCapacityChange(lane, previouslyFull);
  return lane;
}

function deleteLaneIfIdle(lane: SwarmGroupLane): void {
  if (lanes.get(lane.groupId) === lane && lane.active.size === 0 && lane.queue.length === 0) {
    lanes.delete(lane.groupId);
  }
}

export function reserveSwarmRun(params: {
  groupId: string;
  runId: string;
  maxConcurrent: number;
  activeRunIds: readonly string[];
}): boolean {
  const lane = ensureLane(params);
  if (runLocations.has(params.runId)) {
    deleteLaneIfIdle(lane);
    return false;
  }
  const item: QueuedSwarmRun = { runId: params.runId, holds: 0 };
  lane.queue.push(item);
  runLocations.set(params.runId, { lane, state: "queued", item });
  return true;
}

export function bindSwarmRunReservation(
  runId: string,
  owner: object,
  onCapacityChange?: () => void,
): void {
  const item = runLocations.get(runId)?.item;
  if (item && item.owner === undefined) {
    item.owner = owner;
    reservationRevision++;
    item.onCapacityChange = onCapacityChange;
    notifyGatewayWorkMetricsChanged({ runId });
    publishCapacityChange(item);
  }
}

export function readSwarmReservationRevision(): number {
  return reservationRevision;
}

export function ownsSwarmRunReservation(runId: string, owner: object): boolean {
  return runLocations.get(runId)?.item?.owner === owner;
}

export function listSwarmRunReservationIds(): string[] {
  return [...runLocations.keys()];
}

export function isSwarmRunWaitingForCapacity(runId: string, owner: object): boolean {
  const location = runLocations.get(runId);
  return Boolean(
    location?.state === "queued" &&
    location.item.owner === owner &&
    location.item.launch &&
    location.item.holds === 0 &&
    location.lane.active.size >= location.lane.limit,
  );
}

export function activateSwarmRun(
  params: SwarmLaunch & {
    groupId: string;
    runId: string;
  },
): void {
  const location = runLocations.get(params.runId);
  if (!location || location.state !== "queued" || location.lane.groupId !== params.groupId) {
    throw new Error(`swarm scheduler reservation missing for run ${params.runId}`);
  }
  const { lane, item } = location;
  const onRemoved = params.onRemoved;
  item.launch = {
    start: bindSwarmLaunchWork(params.start, item),
    onStartFailure: bindSwarmLaunchWork(params.onStartFailure, item),
    onRemoved: onRemoved && bindSwarmLaunchWork(onRemoved),
    lifecycleOwner: params.lifecycleOwner,
    signal: params.signal,
  };
  bindSwarmLaunchSignal(item, params.signal);
  publishCapacityChange(item);
  pumpLane(lane);
}

export function releaseSwarmRun(runId: string): boolean {
  const location = runLocations.get(runId);
  if (!location || location.state !== "active") {
    return false;
  }
  const previouslyFull = location.lane.active.size >= location.lane.limit;
  location.lane.active.delete(runId);
  runLocations.delete(runId);
  if (location.item?.owner !== undefined) {
    reservationRevision++;
  }
  notifyGatewayWorkMetricsChanged({ runId });
  publishLaneCapacityChange(location.lane, previouslyFull);
  pumpLane(location.lane);
  deleteLaneIfIdle(location.lane);
  return true;
}

function removeQueuedSwarmRun(runId: string): boolean {
  const location = runLocations.get(runId);
  if (!location || location.state !== "queued") {
    return false;
  }
  const index = location.lane.queue.indexOf(location.item);
  location.lane.queue.splice(index, 1);
  runLocations.delete(runId);
  if (location.item.owner !== undefined) {
    reservationRevision++;
  }
  notifyGatewayWorkMetricsChanged({ runId });
  void finalizeRemovedRun(location.item);
  publishCapacityChange(location.item);
  pumpLane(location.lane);
  deleteLaneIfIdle(location.lane);
  return true;
}

export async function closeSwarmScheduler(lifecycleOwner?: object): Promise<void> {
  const items = new Set([...pendingRemovals, ...pendingLaunches]);
  for (const location of runLocations.values()) {
    if (location.item?.launch || location.item?.preparation) {
      items.add(location.item);
    }
  }
  const owned = [...items].filter(
    (item) => (item.launch ?? item.preparation)?.lifecycleOwner === lifecycleOwner,
  );
  const removal = owned.map((item) => finalizeRemovedRun(item, "shutdown"));
  for (const item of owned) {
    if (runLocations.get(item.runId)?.item === item && !removeQueuedSwarmRun(item.runId)) {
      releaseSwarmRun(item.runId);
    }
  }
  const settled = await Promise.allSettled(removal);
  for (const [index, item] of owned.entries()) {
    const result = settled[index]!;
    if (result.status !== "rejected" || !hasRetainedPluginRuntimeCloseError(result.reason)) {
      pendingRemovals.delete(item);
    }
  }
  const errors = settled.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (errors.length > 0) {
    throw new AggregateError(errors, "Swarm launch cleanup failed");
  }
}

export function isSwarmRunActive(runId: string): boolean {
  return runLocations.get(runId)?.state === "active";
}

export function getSwarmRunExecutionLane(runId: string): CommandLaneConfiguration | undefined {
  const location = runLocations.get(runId);
  if (!location || location.state !== "active") {
    return undefined;
  }
  const { lane } = location;
  return {
    lane: `${SWARM_LANE_PREFIX}${lane.groupId}`,
    maxConcurrent: lane.limit,
  };
}

export function holdQueuedSwarmRun(runId: string) {
  const location = runLocations.get(runId);
  if (location?.state !== "queued") {
    return undefined;
  }
  const { lane, item } = location;
  item.holds += 1;
  publishCapacityChange(item);
  let released = false;
  const isCurrent = () => !released && runLocations.get(runId) === location;
  return {
    isCurrent,
    bindPreparation(preparation: SwarmPreparation): boolean {
      if (!isCurrent()) {
        return false;
      }
      item.preparation = {
        ...preparation,
        onRemoved: preparation.onRemoved.then((onRemoved) =>
          onRemoved ? bindSwarmLaunchWork(onRemoved) : undefined,
        ),
      };
      void item.preparation.onRemoved.catch(() => {});
      return true;
    },
    async release() {
      if (!released) {
        released = true;
        item.holds -= 1;
        if (runLocations.get(runId) === location) {
          publishCapacityChange(item);
        }
        pumpLane(lane);
      }
      await item.removal?.catch(() => {});
    },
    withdraw() {
      return isCurrent() && removeQueuedSwarmRun(runId);
    },
    async settleCancellation() {
      return Boolean(
        (await item.removal) && !item.pendingLaunch && item.removalReason === "cancelled",
      );
    },
  };
}
