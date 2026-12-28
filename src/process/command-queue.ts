import { AsyncLocalStorage } from "node:async_hooks";
import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { isAgentHarnessPreflightError } from "../agents/harness/errors.js";
import {
  isAgentRunDirectAbortReason,
  resolveAgentRunErrorLifecycleFields,
} from "../agents/run-termination.js";
import { isSessionWorkStartInvalidatedError } from "../config/sessions/work-start-error.js";
import { formatErrorMessage, readErrorName, toErrorObject } from "../infra/errors.js";
import { readOperatorAuthorityFailure } from "../infra/operator-authority-error.js";
import {
  diagnosticLogger as diag,
  logLaneDequeue,
  logLaneEnqueue,
} from "../logging/diagnostic-runtime.js";
import { readSessionWatchdogFailure } from "../sessions/session-controller.watchdog-error.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import {
  applyCommandLaneCapacity,
  canAdmitInGroup,
  canDrainHeadInGroup,
  type CommandLaneGroupSpec,
  drainCommandLaneGroup,
  getLaneGroup,
  installCommandLaneGroup,
  validateCommandLaneGroupSpec,
} from "./command-queue.capacity-groups.js";
import {
  compareQueueEntries,
  dequeueLaneQueue,
  enqueueLaneQueue,
  getDefaultLaneConcurrency,
  getLaneState,
  getQueueState,
  type LaneState,
  normalizeLane,
  notifySubagentSlotObservers,
  peekLaneQueue,
  removeLaneQueueEntry,
  type QueueEntry,
  type QueuePriority,
} from "./command-queue.state.js";
import type { CommandLaneSnapshot, CommandQueueAdmissionOptions } from "./command-queue.types.js";
import { isExpectedRunCancellation } from "./expected-run-cancellation.js";
import {
  GatewayDrainingError,
  isGatewaySubordinateWorkAdmissionClosed,
  resetGatewayWorkAdmission,
  runWithGatewayRootWorkReadmission,
} from "./gateway-work-admission.js";
import { CommandLane, SUBAGENT_LANE_PREFIX, SWARM_LANE_PREFIX } from "./lanes.js";
export {
  GatewayDrainingError,
  isGatewayWorkAdmissionClosed as isGatewayDraining,
  markGatewayRestartDraining as markGatewayDraining,
} from "./gateway-work-admission.js";
export type { CommandLaneSnapshot } from "./command-queue.types.js";
export class CommandLaneTaskTimeoutError extends Error {
  constructor(
    lane: string,
    details:
      | { cause: "owner-deadline"; elapsedMs: number; taskBudgetMs: number }
      | { cause: "abort-grace"; elapsedMs: number; graceMs: number; taskBudgetMs: number }
      | { cause: "release-signal"; elapsedMs: number; taskBudgetMs: number },
  ) {
    const message = (() => {
      switch (details.cause) {
        case "owner-deadline":
          return `owner deadline reached after ${details.elapsedMs}ms`;
        case "abort-grace":
          return `abort grace ${details.graceMs}ms elapsed (task budget ${details.taskBudgetMs}ms, elapsed ${details.elapsedMs}ms)`;
        case "release-signal":
          return `lane release requested after ${details.elapsedMs}ms (task budget ${details.taskBudgetMs}ms)`;
        default:
          throw new TypeError("Unsupported command lane timeout cause");
      }
    })();
    super(`Command lane "${lane}" task timed out: ${message}`);
    this.name = "CommandLaneTaskTimeoutError";
  }
}

export function isCommandLaneTaskTimeoutError(err: unknown, lane?: string): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  if (!(err instanceof CommandLaneTaskTimeoutError || err.name === "CommandLaneTaskTimeoutError")) {
    return false;
  }
  return lane === undefined || err.message.includes(`Command lane "${lane}" task timed out`);
}

function isExpectedNonErrorLaneFailure(err: unknown, signal?: AbortSignal): boolean {
  const reason = err instanceof Error && err.name === "AbortError" ? (err.cause ?? err) : err;
  return (
    (isAgentRunDirectAbortReason(reason) &&
      resolveAgentRunErrorLifecycleFields(reason, undefined).stopReason === "stop") ||
    (signal?.aborted === true &&
      reason === signal.reason &&
      reason instanceof DOMException &&
      reason.name === "AbortError") ||
    (err instanceof Error &&
      (err.name === "LiveSessionModelSwitchError" ||
        err.name === "MemoryFlushToolsUnavailableError")) ||
    isExpectedRunCancellation(err)
  );
}

const runningLaneTask = new AsyncLocalStorage<QueueEntry>();
const laneTaskParents = new WeakMap<QueueEntry, QueueEntry>();
const laneFailureReporters = new WeakMap<object, QueueEntry[]>();

function isNestedLaneTask(entry: QueueEntry, ancestor: QueueEntry): boolean {
  for (let parent = laneTaskParents.get(entry); parent; parent = laneTaskParents.get(parent)) {
    if (parent === ancestor) {
      return true;
    }
  }
  return false;
}

function claimLaneFailureReport(err: unknown, entry: QueueEntry): boolean {
  if (typeof err !== "object" || err === null) {
    return true;
  }
  const reporters = laneFailureReporters.get(err);
  if (reporters?.some((reporter) => isNestedLaneTask(reporter, entry))) {
    return false;
  }
  if (reporters) {
    reporters.push(entry);
  } else {
    laneFailureReporters.set(err, [entry]);
  }
  return true;
}

function isQuietProbeLane(lane: string): boolean {
  return (
    lane.startsWith("auth-probe:") ||
    lane.startsWith("session:probe-") ||
    lane.startsWith("session:temp:setup-inference:probe-setup-inference-")
  );
}

function getLaneDepth(state: LaneState): number {
  return state.queue.length + state.activeTasks.size;
}

function retireIdleScopedCommandLane(state: LaneState): void {
  if (
    state.draining ||
    state.activeTasks.size > 0 ||
    state.queue.length > 0 ||
    (!state.lane.startsWith(SUBAGENT_LANE_PREFIX) &&
      (state.maxConcurrent !== 1 ||
        (!state.lane.startsWith("session:probe-") &&
          !state.lane.startsWith("nested:") &&
          !state.lane.startsWith("cli:") &&
          !state.lane.startsWith("context-engine-turn-maintenance:"))))
  ) {
    return;
  }

  const lanes = getQueueState().lanes;
  if (lanes.get(state.lane) === state) {
    lanes.delete(state.lane);
  }
}

function resolveQueuePriority(priority: CommandQueueAdmissionOptions["priority"]): QueuePriority {
  switch (priority) {
    case "foreground":
      return 1;
    case "background":
      return -1;
    default:
      return 0;
  }
}

function drainSubagentTask(task: NonNullable<QueueEntry["subagentTask"]>): void {
  let next: QueueEntry | undefined;
  for (const lane of task.waiting.keys()) {
    const state = getQueueState().lanes.get(lane);
    if (
      !state ||
      state.draining ||
      state.activeTasks.size >= state.maxConcurrent ||
      !canDrainHeadInGroup(lane)
    ) {
      continue;
    }
    const head = peekLaneQueue(state.queue);
    if (head?.subagentTask === task && (!next || compareQueueEntries(head, next) < 0)) {
      next = head;
    }
  }
  if (next) {
    drainReadyCommandLane(next.lane);
  }
}

function notifyFullLane(state: LaneState) {
  if (state.queue.length && state.activeTasks.size >= state.maxConcurrent) {
    notifySubagentSlotObservers(state);
  }
}

function drainLane(
  lane: string,
  maxStarts = Number.POSITIVE_INFINITY,
  state = getLaneState(lane),
): number {
  if (state.draining) {
    if (state.activeTasks.size === 0 && state.queue.length > 0) {
      diag.warn(
        `drainLane blocked: lane=${lane} draining=true active=0 queue=${state.queue.length}`,
      );
    }
    return 0;
  }
  state.draining = true;
  let started = 0;
  try {
    while (
      started < maxStarts &&
      state.activeTasks.size < state.maxConcurrent &&
      state.queue.length > 0 &&
      canAdmitInGroup(lane)
    ) {
      const entry = dequeueLaneQueue(state.queue);
      if (!entry) {
        break;
      }
      if (entry.subagentTask) {
        entry.subagentTask.active += 1;
      }
      const waitedMs = Math.floor(performance.now()) - entry.enqueuedAt;
      const activeBeforeStart = state.activeTasks.size;
      const taskId = getQueueState().nextTaskId++;
      const taskGeneration = state.generation;
      const startTime = Date.now();
      entry.startedAt = startTime;
      state.activeTasks.set(taskId, entry);
      const owner = entry.subagentTaskOwner;
      if (owner) {
        getQueueState().subagentHolders.set(owner, { taskId, entry });
      }
      notifyFullLane(state);
      const capacity = entry.subagentTask;
      if (capacity && capacity.waiting.size && capacity.active === capacity.maxConcurrent) {
        notifySubagentSlotObservers(capacity);
      }
      started += 1;
      void (async () => {
        try {
          if (waitedMs >= entry.warnAfterMs) {
            try {
              entry.onWait?.(waitedMs, entry.queuedAheadAtEnqueue);
            } catch (err) {
              diag.error(`lane onWait callback failed: lane=${lane} error="${String(err)}"`);
            }
            diag.warn(
              `lane wait exceeded: lane=${lane} waitedMs=${waitedMs} queueAhead=${entry.queuedAheadAtEnqueue} ` +
                `activeAhead=${entry.activeAheadAtEnqueue} activeNow=${activeBeforeStart} queueBehind=${state.queue.length}`,
              entry.taskIdentity,
            );
          }
          logLaneDequeue(lane, waitedMs, state.queue.length);
          return await Promise.resolve().then(() => entry.task());
        } finally {
          const current = taskGeneration === state.generation;
          if (current) {
            state.activeTasks.delete(taskId);
          }
          if (owner && getQueueState().subagentHolders.get(owner)?.entry === entry) {
            getQueueState().subagentHolders.delete(owner);
          }
          if (entry.subagentTask) {
            entry.subagentTask.active -= 1;
            drainSubagentTask(entry.subagentTask);
          }
          if (current) {
            drainReadyCommandLane(lane, state);
          }
        }
      })()
        .then(
          (result) => {
            entry.resolve(result);
          },
          (err: unknown) => {
            entry.reject(err);
            const taskIdentity =
              entry.taskIdentity?.modelFallbackCandidate &&
              collectNestedErrorCandidates(err).some(isSessionWorkStartInvalidatedError)
                ? { ...entry.taskIdentity, modelFallbackCandidate: false }
                : entry.taskIdentity;
            const quietFailure =
              isQuietProbeLane(lane) ||
              (taskIdentity?.taskKind === "plugin-session-fork" &&
                isAgentHarnessPreflightError(err) &&
                err.code === "SIDE_QUESTION_UNAVAILABLE") ||
              (taskIdentity?.modelFallbackCandidate && readErrorName(err) === "FailoverError");
            if (quietFailure) {
              return;
            }
            if (isExpectedNonErrorLaneFailure(err, entry.abortSignal)) {
              diag.debug(
                `lane task interrupted: lane=${lane} durationMs=${Date.now() - startTime} reason="${String(err)}"`,
              );
            } else if (claimLaneFailureReport(err, entry)) {
              diag.error(
                `lane task error: lane=${lane} durationMs=${Date.now() - startTime} error=${JSON.stringify(formatErrorMessage(err))}`,
                {
                  errorName: readErrorName(err) || undefined,
                  ...taskIdentity,
                  ...readOperatorAuthorityFailure(err),
                  ...readSessionWatchdogFailure(err),
                },
              );
            }
          },
        )
        .catch(() => {
          try {
            diag.warn(
              `lane task diagnostics failed after settlement: lane=${lane} taskId=${taskId} generation=${taskGeneration}`,
              entry.taskIdentity,
            );
          } catch {}
        });
    }
  } finally {
    state.draining = false;
    retireIdleScopedCommandLane(state);
  }
  return started;
}

function drainReadyCommandLane(lane: string, completedState?: LaneState): void {
  runInDetachedAsyncContext(() => {
    if (getLaneGroup(lane)) {
      drainCommandLaneGroup(lane, drainLane);
      return;
    }
    drainLane(lane, Number.POSITIVE_INFINITY, completedState);
  });
}

function updateLaneConcurrency(lane: string, maxConcurrent: number): LaneState[] {
  const state = getLaneState(lane);
  const minConcurrent = isQuietProbeLane(lane) ? 1 : 0;
  state.maxConcurrent = Math.max(minConcurrent, Math.floor(maxConcurrent));
  const updated = [state];
  if (lane === "subagent") {
    for (const scoped of getQueueState().lanes.values()) {
      if (
        scoped.lane.startsWith(SUBAGENT_LANE_PREFIX) &&
        !scoped.lane.startsWith(SWARM_LANE_PREFIX)
      ) {
        scoped.maxConcurrent = state.maxConcurrent;
        updated.push(scoped);
      }
    }
  }
  for (const laneState of updated) {
    notifyFullLane(laneState);
  }
  return updated;
}

export function publishLaneConfiguration(config: {
  lanes?: Readonly<Record<string, number>>;
  groups?: Readonly<Record<string, CommandLaneGroupSpec>>;
  clearGroups?: readonly string[];
}): void {
  const validated = Object.entries(config.groups ?? {}).map(([group, spec]) =>
    validateCommandLaneGroupSpec(group, spec),
  );

  const touched = new Set<string>();
  for (const [rawLane, maxConcurrent] of Object.entries(config.lanes ?? {})) {
    const lane = normalizeLane(rawLane);
    for (const state of updateLaneConcurrency(lane, maxConcurrent)) {
      touched.add(state.lane);
    }
  }
  for (const group of config.clearGroups ?? []) {
    const { laneGroups: groups, laneGroupByLane: groupByLane } = getQueueState();
    const existing = groups.get(group);
    if (existing) {
      for (const member of existing.members) {
        groupByLane.delete(member);
        touched.add(member);
      }
      groups.delete(group);
    }
  }
  for (const next of validated) {
    const { laneGroups: groups, laneGroupByLane: groupByLane } = getQueueState();
    const previous = groups.get(next.group);
    for (const member of previous?.members ?? []) {
      touched.add(member);
    }
    for (const member of next.members) {
      const previousOwner = groupByLane.get(member);
      for (const previousSibling of groups.get(previousOwner ?? "")?.members ?? []) {
        touched.add(previousSibling);
      }
    }
    installCommandLaneGroup(next);
    for (const member of next.members) {
      touched.add(member);
    }
  }
  for (const lane of touched) {
    const state = getQueueState().lanes.get(lane);
    if (state && state.maxConcurrent > 0 && state.queue.length > 0 && !state.draining) {
      drainReadyCommandLane(lane);
    }
  }
}

export function setCommandLaneConcurrency(lane: string, maxConcurrent: number) {
  const cleaned = normalizeLane(lane);
  for (const state of updateLaneConcurrency(cleaned, maxConcurrent)) {
    if (state.maxConcurrent > 0) {
      drainReadyCommandLane(state.lane);
    }
  }
}

export function enqueueCommandInLane<T>(
  lane: string,
  task: () => Promise<T>,
  opts?: CommandQueueAdmissionOptions,
): Promise<T> {
  if (opts?.abortSignal?.aborted) {
    return Promise.reject(toErrorObject(opts.abortSignal.reason, "Queued command aborted"));
  }
  const queueState = getQueueState();
  if (isGatewaySubordinateWorkAdmissionClosed()) {
    return Promise.reject(new GatewayDrainingError());
  }
  const runInAsyncContext = AsyncLocalStorage.snapshot();
  const { onWait } = opts ?? {};
  const cleaned = normalizeLane(lane);
  const warnAfterMs = opts?.warnAfterMs ?? 2_000;
  const state = getLaneState(cleaned);
  if (opts?.maxConcurrent !== undefined) {
    state.maxConcurrent = Math.max(0, Math.floor(opts.maxConcurrent));
    notifyFullLane(state);
  }
  return new Promise<T>((resolve, reject) => {
    const subagentTask = cleaned.startsWith(SWARM_LANE_PREFIX) ? undefined : opts?.subagentTask;
    const entry: QueueEntry = {
      lane: cleaned,
      subagentTask,
      subagentTaskOwner: subagentTask ? opts?.subagentTaskOwner : undefined,
      task: () =>
        runInAsyncContext(() =>
          runningLaneTask.run(entry, runWithGatewayRootWorkReadmission, task),
        ),
      resolve: (value) => resolve(value as T),
      reject,
      enqueuedAt: Math.floor(performance.now()),
      sequence: queueState.nextQueueSequence++,
      priority: resolveQueuePriority(opts?.priority),
      warnAfterMs,
      queuedAheadAtEnqueue: 0,
      activeAheadAtEnqueue: 0,
      taskIdentity: opts?.taskIdentity ? { ...opts.taskIdentity } : undefined,
      abortSignal: opts?.abortSignal,
      sessionTarget: opts?.sessionTarget ? { ...opts.sessionTarget } : undefined,
      onWait: onWait ? (...args) => runInAsyncContext(onWait, ...args) : undefined,
    };
    const parentTask = runningLaneTask.getStore();
    if (parentTask) {
      laneTaskParents.set(entry, parentTask);
    }
    entry.queuedAheadAtEnqueue = enqueueLaneQueue(state.queue, entry);
    entry.activeAheadAtEnqueue = state.activeTasks.size;
    const signal = opts?.abortSignal;
    if (signal) {
      const onAbort = () => {
        entry.releaseQueuedAbort = undefined;
        if (removeLaneQueueEntry(state.queue, entry)) {
          entry.reject(toErrorObject(signal.reason, "Queued command aborted"));
          retireIdleScopedCommandLane(state);
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      entry.releaseQueuedAbort = () => signal.removeEventListener("abort", onAbort);
    }
    logLaneEnqueue(cleaned, getLaneDepth(state));
    drainReadyCommandLane(cleaned);
    if (entry.queued) {
      try {
        opts?.onQueued?.(entry);
      } catch (err) {
        diag.error(`lane onQueued callback failed: lane=${cleaned} error="${String(err)}"`);
      }
    }
  });
}

export function getQueueSize(lane: string = CommandLane.Main) {
  const state = getQueueState().lanes.get(normalizeLane(lane));
  if (!state) {
    return 0;
  }
  return getLaneDepth(state);
}

export function getCommandLaneSnapshot(lane: string = CommandLane.Main): CommandLaneSnapshot {
  const resolved = normalizeLane(lane);
  const state = getQueueState().lanes.get(resolved);
  const snapshot: CommandLaneSnapshot = {
    lane: state?.lane ?? resolved,
    queuedCount: state?.queue.length ?? 0,
    activeCount: state?.activeTasks.size ?? 0,
    maxConcurrent: state?.maxConcurrent ?? getDefaultLaneConcurrency(resolved),
    draining: state?.draining ?? false,
    generation: state?.generation ?? 0,
    blockedBy: null,
    ...(resolved.startsWith(SWARM_LANE_PREFIX)
      ? {
          concurrencyScope: "swarm" as const,
          swarmGroupKey: resolved.slice(SWARM_LANE_PREFIX.length),
        }
      : {}),
  };
  applyCommandLaneCapacity(snapshot);
  return snapshot;
}

export function listCommandLaneTotals() {
  return [...getQueueState().lanes.values()].map((state) => ({
    lane: state.lane,
    activeCount: state.activeTasks.size,
    queuedCount: state.queue.length,
  }));
}

export function getTotalQueueSize() {
  let total = 0;
  for (const s of getQueueState().lanes.values()) {
    total += getLaneDepth(s);
  }
  return total;
}

export function resetAllLanes(): void {
  const queueState = getQueueState();
  resetGatewayWorkAdmission();
  const lanesToDrain: string[] = [];
  for (const state of queueState.lanes.values()) {
    state.generation += 1;
    state.activeTasks.clear();
    state.draining = false;
    if (state.queue.length > 0) {
      lanesToDrain.push(state.lane);
    }
  }
  for (const lane of lanesToDrain) {
    drainReadyCommandLane(lane);
  }
}
