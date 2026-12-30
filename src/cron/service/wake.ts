import { isDeepStrictEqual } from "node:util";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  isSubagentSessionKey,
  normalizeAgentId,
  normalizeOptionalAgentId,
} from "../../routing/session-key.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import {
  ACTIVE_WINDOW_LOOKAHEAD_MS,
  canCronScheduleReachActiveHours,
  firstActiveCronRunAtMs,
  firstActiveIntervalRunAtMs,
  firstCronActiveTimeInRange,
  isCronWithinActiveHours,
} from "../active-hours.js";
import { isCronJobActive } from "../active-jobs.js";
import { CronAgentSelectionRequiredError } from "../agent-id.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { cronSchedulingInputsEqual } from "../schedule-identity.js";
import type { CronServiceContract } from "../service-contract.js";
import { resolveCronSessionTargetSessionKey } from "../session-target.js";
import { resolveCronStaggerMs } from "../stagger.js";
import type { CronFailureNotificationDelivery, CronJob, CronStoredJob } from "../types.js";
import type { DeferredHookAction } from "../wake-contract.js";
import {
  computeJobNextRunAtMs,
  hasScheduledNextRunAtMs,
  isJobEnabled,
  isRecurringTimeSchedule,
  isTimeScheduledJob,
  resolveEveryAnchorMs,
  resolveStableCronOffsetMs,
  shouldPreserveEveryAnchor,
} from "./jobs-scheduling.js";
import {
  resolveCronNotificationQueueOwner,
  resolveCronFailureAlertSessionRoute,
  type CronNotificationIntent,
  type CronNotificationRouting,
} from "./notification-intents.js";
import { resolveForcePreservedOneShotAtMs } from "./one-shot-schedule.js";
import { isCronRunPreservingCadence } from "./run-queue-wake.js";
import type { CronServiceState } from "./state.js";
import { canReceiveDeferredSessionEvents } from "./timer-session-route.js";

function isRunningOnceReceiver(job: CronJob): boolean {
  return (
    job.trigger?.once === true &&
    (typeof job.state.runningAtMs === "number" || isCronJobActive(job.id))
  );
}

function resolveDeferredReceiver(
  state: CronServiceState,
  job: CronJob,
  nowMs: number,
  userTimezone?: string,
  hookAction?: DeferredHookAction,
): { runAtMs: number; notBeforeRunAtMs: number; awaitingNextCheck?: true } | undefined {
  const next = job.state.nextRunAtMs;
  if (
    !isJobEnabled(job) ||
    job.state.autoDisabled ||
    !canReceiveDeferredSessionEvents(job) ||
    !hasScheduledNextRunAtMs(next)
  ) {
    return undefined;
  }
  let runAt = next;
  const runningAtMs = job.state.runningAtMs;
  const preserveEveryAnchor = job.schedule.kind === "every" && shouldPreserveEveryAnchor(job);
  const preservesOccurrence =
    (job.state.runningScheduleChangeId !== undefined &&
      job.state.runningScheduleChangeId !== job.state.runningReceiptId) ||
    (job.schedule.kind === "at"
      ? resolveForcePreservedOneShotAtMs(job) !== undefined
      : isCronRunPreservingCadence(state, job.state.runningReceiptId));
  if (preservesOccurrence && runningAtMs !== undefined) {
    runAt = Math.max(next, runningAtMs + 1);
  } else if (next <= nowMs && (typeof runningAtMs === "number" || isCronJobActive(job.id))) {
    const future =
      job.schedule.kind === "at"
        ? resolveForcePreservedOneShotAtMs(job)
        : computeJobNextRunAtMs(job, nowMs, {
            preserveEveryAnchor,
            afterRunning: job.state.runningScheduleChangeId === undefined,
          });
    if (!hasScheduledNextRunAtMs(future) || future <= nowMs) {
      return undefined;
    }
    runAt = Math.max(next, future);
  }
  let notBeforeRunAtMs = runAt;
  if (runningAtMs !== undefined && next <= runningAtMs && !preservesOccurrence) {
    notBeforeRunAtMs = job.pacing
      ? runningAtMs + 1
      : (computeJobNextRunAtMs(job, runningAtMs, { preserveEveryAnchor: true }) ?? runAt);
  }
  const activeHours = job.activeHours;
  if (activeHours && hookAction === "wake" && preserveEveryAnchor) {
    const pending = Math.max(nowMs, runAt);
    if (!isCronWithinActiveHours(activeHours, pending, userTimezone)) {
      const resumed = computeJobNextRunAtMs(job, pending, { preserveEveryAnchor });
      if (resumed === undefined) {
        return undefined;
      }
      runAt = resumed;
      notBeforeRunAtMs = resumed;
    }
  }
  const occurrence = { runAtMs: runAt, notBeforeRunAtMs };
  if (!activeHours) {
    return occurrence;
  }
  const paced =
    job.pacing && !preservesOccurrence && job.state.runningScheduleChangeId === undefined;
  const useActualSlot =
    hookAction === "wake" &&
    (runningAtMs !== undefined || (job.state.lastRunAtMs !== undefined && !preserveEveryAnchor));
  const schedule =
    job.schedule.kind === "every"
      ? {
          ...job.schedule,
          anchorMs: useActualSlot
            ? runAt
            : resolveEveryAnchorMs({
                schedule: job.schedule,
                fallbackAnchorMs: job.createdAtMs,
              }),
        }
      : job.schedule;
  const pickup = resolveActivePickup(job, schedule, runAt, nowMs, userTimezone, hookAction);
  if (pickup !== undefined) {
    return pickup === runAt ? occurrence : { runAtMs: pickup, notBeforeRunAtMs: pickup };
  }
  if (
    hookAction === "wake" &&
    paced &&
    runningAtMs !== undefined &&
    isRecurringTimeSchedule(schedule) &&
    activeHours.start !== activeHours.end
  ) {
    return { ...occurrence, awaitingNextCheck: true };
  }
  return undefined;
}

function resolveActivePickup(
  job: CronJob,
  schedule: CronJob["schedule"],
  runAt: number,
  nowMs: number,
  userTimezone?: string,
  hookAction?: DeferredHookAction,
  exactPickup = false,
): number | undefined {
  const activeHours = job.activeHours;
  if (!activeHours) {
    return runAt;
  }
  const pending = Math.max(nowMs, runAt);
  const reachable = canCronScheduleReachActiveHours(
    schedule,
    activeHours,
    pending,
    schedule.kind === "cron"
      ? resolveStableCronOffsetMs(job.id, resolveCronStaggerMs(schedule))
      : 0,
    userTimezone,
    hookAction,
  );
  if (reachable === false) {
    return undefined;
  }
  if (
    reachable === true &&
    (!exactPickup || isCronWithinActiveHours(activeHours, runAt, userTimezone))
  ) {
    return runAt;
  }
  if (schedule.kind === "every") {
    const step = Math.floor(schedule.everyMs);
    const first = runAt + Math.ceil((pending - runAt) / step) * step;
    return firstActiveIntervalRunAtMs(activeHours, first, step, userTimezone);
  }
  const pickup = firstActiveCronRunAtMs(
    activeHours,
    pending,
    (afterMs) => computeJobNextRunAtMs(job, afterMs),
    userTimezone,
    hookAction,
  );
  return pickup === undefined || hookAction === "wake" ? pickup : runAt;
}

export function resolveDeferredNoticePickupForRun(
  state: CronServiceState,
  execution: CronStoredJob,
) {
  const job = state.store?.jobs.find((candidate) => candidate.id === execution.id);
  const runningAtMs = execution.state.runningAtMs;
  if (
    !job ||
    runningAtMs === undefined ||
    !isJobEnabled(job) ||
    job.state.autoDisabled ||
    !isRecurringTimeSchedule(job.schedule) ||
    !canReceiveDeferredSessionEvents(job) ||
    !job.activeHours ||
    (job.activeHours.timezone ?? "user") !== "user" ||
    !hasScheduledNextRunAtMs(job.state.nextRunAtMs) ||
    !cronSchedulingInputsEqual(job, execution) ||
    !isDeepStrictEqual(job.activeHours, execution.activeHours)
  ) {
    return undefined;
  }
  const next = job.state.nextRunAtMs;
  const zone = state.deps.resolveUserTimezone?.();
  const pickup = resolveActivePickup(job, job.schedule, next, next, zone, "wake", true);
  if (pickup === undefined) {
    return undefined;
  }
  return (notBeforeRunAtMs: number) => {
    if (notBeforeRunAtMs <= runningAtMs) {
      const first = resolveActivePickup(
        job,
        job.schedule,
        notBeforeRunAtMs,
        notBeforeRunAtMs,
        zone,
        "wake",
        true,
      );
      if (first === undefined || first <= runningAtMs) {
        return undefined;
      }
    }
    return pickup;
  };
}

export async function rescheduleDeferredNotices(
  state: CronServiceState,
  job: CronJob,
  source: ReadonlySet<string> | CronStoredJob,
  nextOccurrenceAtMs?: number,
) {
  const toMs = nextOccurrenceAtMs ?? job.state.nextRunAtMs;
  if (
    toMs === undefined ||
    !isTimeScheduledJob(job) ||
    !state.deps.rescheduleDeferredSessionEvents
  ) {
    return;
  }
  const nowMs = state.deps.nowMs();
  const zone = state.deps.resolveUserTimezone?.();
  const hookTo =
    nextOccurrenceAtMs === undefined
      ? resolveDeferredReceiver(state, job, nowMs, zone, "wake")?.notBeforeRunAtMs
      : (resolveActivePickup(job, job.schedule, toMs, nowMs, zone, "wake") ?? toMs);
  if ("schedule" in source) {
    const directFrom =
      source.state.nextRunAtMs === toMs
        ? undefined
        : (resolveDeferredReceiver(state, source, nowMs, zone)?.notBeforeRunAtMs ??
          source.state.nextRunAtMs);
    return state.deps.rescheduleDeferredSessionEvents(
      job.id,
      directFrom === toMs ? undefined : directFrom,
      { toMs, edit: { previousJob: source, nowMs }, hookTo },
    );
  }
  return state.deps.rescheduleDeferredSessionEvents(
    job.id,
    source,
    hookTo === toMs ? toMs : { toMs, hookTo },
  );
}

function findDeferredReceiver(
  state: CronServiceState,
  target: { agentId?: string; sessionKey?: string } | undefined,
  nowMs: number,
  userTimezone: string | undefined,
  hookAction: DeferredHookAction | undefined,
) {
  type Receiver = { job: CronJob; runAtMs: number; notBeforeRunAtMs: number };
  const earlierThan = (a: Receiver, b: Receiver | undefined) =>
    !b || a.runAtMs < b.runAtMs || (a.runAtMs === b.runAtMs && a.job.id < b.job.id);
  let awaitingNextCheck = false;
  let receiver: Receiver | undefined;
  let inWindow: Receiver | undefined;
  const waiting = new Map<string, Receiver>();
  const closedRepeating: Receiver[] = [];
  for (const candidate of state.store?.jobs ?? []) {
    if ((hookAction === "wake" && candidate.trigger) || isRunningOnceReceiver(candidate)) {
      continue;
    }
    const occurrence = resolveDeferredReceiver(state, candidate, nowMs, userTimezone, hookAction);
    if (
      !target?.agentId ||
      !target.sessionKey ||
      !occurrence ||
      (candidate.agentId && normalizeAgentId(candidate.agentId) !== target.agentId)
    ) {
      continue;
    }
    const jobTarget = state.deps.resolveSessionEventTarget?.({
      agentId: candidate.agentId,
      sessionKey: candidate.sessionTarget.startsWith("session:")
        ? candidate.sessionTarget.slice(8)
        : undefined,
    });
    if (jobTarget?.agentId !== target.agentId || jobTarget.sessionKey !== target.sessionKey) {
      continue;
    }
    if (occurrence.awaitingNextCheck) {
      awaitingNextCheck = true;
      continue;
    }
    const { runAtMs } = occurrence;
    const slot = { job: candidate, ...occurrence };
    if (earlierThan(slot, receiver)) {
      receiver = slot;
    }
    const pendingMs = Math.max(nowMs, runAtMs);
    const active = candidate.activeHours;
    if (!active || isCronWithinActiveHours(active, pendingMs, userTimezone)) {
      if (earlierThan(slot, inWindow)) {
        inWindow = slot;
      }
    } else if (candidate.schedule.kind === "at") {
      const key = `${active.timezone ?? "user"}/${active.start}/${active.end}`;
      if (earlierThan(slot, waiting.get(key))) {
        waiting.set(key, slot);
      }
    } else {
      closedRepeating.push(slot);
    }
  }
  if (receiver && receiver !== inWindow && (inWindow || waiting.size > 1)) {
    let best = inWindow;
    let receiverMayRunAtMs = Infinity;
    let bestAtMs =
      inWindow?.runAtMs ?? Math.max(nowMs, receiver.runAtMs) + ACTIVE_WINDOW_LOOKAHEAD_MS;
    for (const slot of [...waiting.values(), ...closedRepeating]) {
      const { job, runAtMs } = slot;
      const pendingMs = Math.max(nowMs, runAtMs);
      const cron = job.schedule.kind === "cron";
      const next = cron ? computeJobNextRunAtMs(job, pendingMs) : pendingMs;
      if (next === undefined || next > bestAtMs) {
        continue;
      }
      const opening = firstCronActiveTimeInRange(job.activeHours, next, bestAtMs, userTimezone);
      if (opening === undefined) {
        continue;
      }
      const at = cron && opening !== next ? computeJobNextRunAtMs(job, opening - 1) : opening;
      if (at === undefined || at > bestAtMs) {
        continue;
      }
      if (
        job.schedule.kind === "every" ||
        (cron && at !== opening && !isCronWithinActiveHours(job.activeHours, at, userTimezone))
      ) {
        if (slot === receiver) {
          receiverMayRunAtMs = at;
        }
      } else if (at < bestAtMs || earlierThan(slot, best)) {
        best = slot;
        bestAtMs = at;
      }
    }
    if (best && bestAtMs < receiverMayRunAtMs) {
      receiver = best;
    }
  }
  return { receiver, awaitingNextCheck };
}

function requireCurrentReceiver(
  state: CronServiceState,
  jobId: string,
  revision: string,
  destination: { agentId?: string; sessionKey?: string },
  target: { agentId?: string; sessionKey?: string } | undefined,
  userTimezone: string | undefined,
  hookAction: DeferredHookAction | undefined,
) {
  const currentJob = state.store?.jobs.find((candidate) => candidate.id === jobId);
  const currentReceiver = currentJob
    ? resolveDeferredReceiver(state, currentJob, state.deps.nowMs(), userTimezone, hookAction)
    : undefined;
  if (
    !currentJob ||
    isRunningOnceReceiver(currentJob) ||
    currentReceiver === undefined ||
    currentReceiver.awaitingNextCheck ||
    resolveCronJobConfigRevision(currentJob) !== revision
  ) {
    throw new Error("Scheduled wake receiver changed during admission; retry the wake");
  }
  const currentTarget = state.deps.resolveSessionEventTarget?.(destination);
  const receiverTarget = state.deps.resolveSessionEventTarget?.({
    agentId: currentJob.agentId,
    sessionKey: currentJob.sessionTarget.startsWith("session:")
      ? currentJob.sessionTarget.slice(8)
      : undefined,
  });
  if (
    currentTarget?.agentId !== target?.agentId ||
    currentTarget?.sessionKey !== target?.sessionKey ||
    receiverTarget?.agentId !== target?.agentId ||
    receiverTarget?.sessionKey !== target?.sessionKey
  ) {
    throw new Error("Scheduled wake destination changed during admission; retry the wake");
  }
  return { job: currentJob, ...currentReceiver };
}

export async function moveDeferredNotices(state: CronServiceState, previousJob: CronStoredJob) {
  const destination = {
    agentId: previousJob.agentId,
    sessionKey: resolveCronSessionTargetSessionKey(previousJob.sessionTarget),
  };
  const target = state.deps.resolveSessionEventTarget?.(destination);
  const zone = state.deps.resolveUserTimezone?.();
  const { receiver } = findDeferredReceiver(state, target, state.deps.nowMs(), zone, "wake");
  if (!receiver) {
    return;
  }
  const { job, notBeforeRunAtMs } = receiver;
  const revision = resolveCronJobConfigRevision(job);
  await state.deps.moveDeferredSessionEvents?.(previousJob, job, notBeforeRunAtMs, {
    revision,
    hookAction: "wake",
    assertCurrent: () => {
      requireCurrentReceiver(state, job.id, revision, destination, target, zone, "wake");
    },
    onOutcome: () => {},
  });
}

export async function enqueueCronNotification(
  state: CronServiceState,
  notification: Exclude<CronNotificationIntent, { kind: "failure-repair" }>,
  routing: CronNotificationRouting,
  options?: {
    failedTransport?: true;
    onDeliverySettled?: (outcome: CronFailureNotificationDelivery) => Promise<unknown>;
  },
): Promise<void> {
  const { job, kind } = notification;
  const message =
    kind === "failure-alert"
      ? (notification.ownerFallbackText ?? notification.payload.text ?? "")
      : notification.text;
  const text = options?.failedTransport
    ? [message, "The failure alert couldn't be sent."].filter(Boolean).join("\n")
    : message;
  const warn = (error: unknown) => {
    state.deps.log.warn(
      { jobId: job.id, kind, error: formatErrorMessage(error) },
      "cron: notification admission failed",
    );
  };
  let request;
  try {
    const failureRoute = kind === "failure-alert" ? notification.route : undefined;
    const owner = resolveCronNotificationQueueOwner(
      job,
      kind,
      notification.noticeMode === "owner-post",
    );
    const agentId = owner.agentId ?? normalizeOptionalAgentId(routing.defaultAgentId);
    if (!agentId) {
      throw new CronAgentSelectionRequiredError();
    }
    const session =
      failureRoute && !owner.conversationKey
        ? resolveCronFailureAlertSessionRoute(job, agentId, failureRoute)
        : owner;
    const { sessionKey } = session;
    const privateFallback =
      options?.failedTransport &&
      failureRoute &&
      (Boolean(session.conversationKey) ||
        failureRoute.target === "owner" ||
        failureRoute.directPolicy === "block");
    const deliveryContext = privateFallback
      ? { channel: INTERNAL_MESSAGE_CHANNEL }
      : sessionKey || (kind === "auto-disabled" && agentId)
        ? await state.deps.resolveOriginDeliveryContext?.({ agentId, sessionKey })
        : undefined;
    if (!state.deps.enqueueSessionEvent) {
      throw new Error("Session event execution is unavailable; restart the Gateway and retry");
    }
    request = {
      agentId,
      sessionKey,
      contextKey: `cron:${job.id}:${kind}`,
      jobId: job.id,
      ...(notification.noticeMode ? { noticeMode: notification.noticeMode } : {}),
      ...(notification.skipRepairAfterPost ? { skipRepairAfterPost: true as const } : {}),
      ...(session.conversationKey ? { requireExactSessionKey: true as const } : {}),
      ...(privateFallback ? { deliver: false as const } : {}),
      ...(sessionKey ? {} : { createIfMissing: true as const }),
      ...(deliveryContext ? { deliveryContext } : {}),
    };
  } catch (error) {
    void options
      ?.onDeliverySettled?.({
        delivered: false,
        status: "not-delivered",
        error: "OpenClaw could not prepare the original conversation for this notice.",
      })
      .catch(warn);
    throw error;
  }
  const pending = state.deps.enqueueSessionEvent(text, request);
  pending
    ?.then(async (result) => {
      if (result.ok) {
        return options?.onDeliverySettled?.({ delivered: true, status: "delivered" });
      }
      if (!result.deliveryUnknown) {
        await options?.onDeliverySettled?.({
          delivered: false,
          status: "not-delivered",
          error: result.error,
        });
      }
      throw new Error(result.error);
    })
    .catch(warn);
}

export async function wake(
  state: CronServiceState,
  opts: Parameters<CronServiceContract["wake"]>[0] & {
    hookAction?: DeferredHookAction;
    coalescing?: { onOutcome: (outcome: "queued" | "coalesced") => void };
  },
): ReturnType<CronServiceContract["wake"]> {
  opts.commitGuard?.();
  const text = opts.text.trim();
  if (!text) {
    return { ok: false } as const;
  }
  const sessionKey = opts.sessionKey?.trim() || undefined;
  const agentId = opts.agentId?.trim() || undefined;
  if (sessionKey && isSubagentSessionKey(sessionKey)) {
    return { ok: false, reason: "unwakeable-session-key" } as const;
  }
  const originDeliveryContext =
    opts.expectedTarget?.deliveryContext ??
    (sessionKey || agentId
      ? await state.deps.resolveOriginDeliveryContext?.({ sessionKey, agentId })
      : undefined);
  const createIfMissing = opts.createIfMissing;
  const enqueueOpts = {
    ...(opts.expectedTarget ? { expectedTarget: opts.expectedTarget } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    ...(agentId ? { agentId } : {}),
    ...(originDeliveryContext ? { deliveryContext: originDeliveryContext } : {}),
    createIfMissing,
    assertAcceptanceCurrent: opts.commitGuard,
  };
  if (opts.mode === "now" || sessionKey) {
    if (!state.deps.enqueueSessionEvent) {
      return {
        ok: false,
        reason: "Session event execution is unavailable; restart the Gateway",
      } as const;
    }
    opts.commitGuard?.();
    if (opts.captureWakeTarget) {
      const target = state.deps.resolveSessionEventTarget?.({ sessionKey, agentId });
      if (!target?.agentId || !target.sessionKey) {
        throw new Error("Session event has no configured destination");
      }
      enqueueOpts.expectedTarget = await opts.captureWakeTarget(target.agentId, target.sessionKey);
    }
    const pending = state.deps.enqueueSessionEvent(text, enqueueOpts);
    return pending
      ? pending.then((result) =>
          result.ok ? ({ ok: true } as const) : ({ ok: false, reason: result.error } as const),
        )
      : ({ ok: true } as const);
  }
  const capturedAgentId = normalizeOptionalAgentId(opts.expectedTarget?.agentId);
  const capturedSessionKey = opts.expectedTarget?.sessionKey?.trim() || undefined;
  const requestedTarget = { agentId, sessionKey: capturedSessionKey };
  if (capturedAgentId && agentId && normalizeOptionalAgentId(agentId) !== capturedAgentId) {
    return {
      ok: false,
      reason: "Captured wake target does not match the requested agent",
    } as const;
  }
  const target = state.deps.resolveSessionEventTarget?.(requestedTarget);
  if (
    (capturedAgentId && target?.agentId !== capturedAgentId) ||
    (capturedSessionKey && target?.sessionKey !== capturedSessionKey)
  ) {
    return {
      ok: false,
      reason: "Captured wake target no longer resolves to its destination",
    } as const;
  }
  const { hookAction } = opts;
  const nowMs = state.deps.nowMs();
  const userTimezone = state.deps.resolveUserTimezone?.();
  const { receiver, awaitingNextCheck } = findDeferredReceiver(
    state,
    target,
    nowMs,
    userTimezone,
    hookAction,
  );
  if (
    !state.deps.cronEnabled ||
    state.stopped ||
    !receiver ||
    !state.deps.deferSessionEvent ||
    !target?.agentId ||
    !target.sessionKey
  ) {
    return {
      ok: false,
      reason:
        awaitingNextCheck && !receiver
          ? "The reminder hasn't scheduled its next check yet. Try again when it finishes."
          : "No enabled ordinary scheduled session job can receive this wake. Choose mode now or create an automation with a scheduled session turn.",
    } as const;
  }
  const { job } = receiver;
  const generation = state.lifecycleGeneration;
  const revision = resolveCronJobConfigRevision(job);
  const assertReceiverCurrent = () => {
    if (state.lifecycleGeneration !== generation || !state.deps.cronEnabled || state.stopped) {
      throw new Error("Scheduled wake receiver changed during admission; retry the wake");
    }
    return requireCurrentReceiver(
      state,
      job.id,
      revision,
      requestedTarget,
      target,
      userTimezone,
      hookAction,
    );
  };
  opts.commitGuard?.();
  const expectedTarget = opts.captureWakeTarget
    ? await opts.captureWakeTarget(target.agentId, target.sessionKey)
    : opts.expectedTarget;
  const assertCurrent = (cutoff?: number) => {
    opts.commitGuard?.();
    const current = assertReceiverCurrent();
    if (cutoff !== undefined && current.notBeforeRunAtMs !== cutoff) {
      throw new Error("Scheduled wake receiver changed during admission; retry the wake");
    }
    return current;
  };
  const current = assertCurrent(
    job.pacing && opts.captureWakeTarget ? undefined : receiver.notBeforeRunAtMs,
  );
  const pending = state.deps.deferSessionEvent(
    text,
    current.job,
    expectedTarget,
    () => assertCurrent(current.notBeforeRunAtMs),
    current.notBeforeRunAtMs,
    opts.coalescing
      ? { ...opts.coalescing, revision, hookAction, assertCurrent: assertReceiverCurrent }
      : undefined,
    createIfMissing,
  );
  return pending ? pending.then(() => ({ ok: true }) as const) : ({ ok: true } as const);
}
