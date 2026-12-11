/** Manual cron wake helper for queueing system events into sessions. */
import { formatErrorMessage } from "../../infra/errors.js";
import { isSubagentSessionKey, normalizeOptionalAgentId } from "../../routing/session-key.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import {
  canCronScheduleReachActiveHours,
  firstCronActiveTimeInRange,
  isCronWithinActiveHours,
} from "../active-hours.js";
import { isCronJobActive } from "../active-jobs.js";
import { CronAgentSelectionRequiredError } from "../agent-id.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import type { CronServiceContract } from "../service-contract.js";
import { resolveCronStaggerMs } from "../stagger.js";
import type { CronJob } from "../types.js";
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
  type CronFailureAlertRoute,
  type CronNotificationJob,
  type CronNotificationRouting,
} from "./notification-intents.js";
import { resolveForcePreservedOneShotAtMs } from "./one-shot-schedule.js";
import { isCronRunPreservingCadence } from "./run-queue-wake.js";
import type { CronServiceState } from "./state.js";
import { preparesCronSessionEvents } from "./timer-session-route.js";

export function resolveDeferredReceiver(
  state: CronServiceState,
  job: CronJob,
  nowMs: number,
  userTimezone?: string,
): { runAtMs: number; notBeforeRunAtMs: number } | undefined {
  const next = job.state.nextRunAtMs;
  if (
    !isJobEnabled(job) ||
    job.state.autoDisabled ||
    !isTimeScheduledJob(job) ||
    !hasScheduledNextRunAtMs(next)
  ) {
    return undefined;
  }
  let runAt = next;
  const runningAtMs = job.state.runningAtMs;
  const preservesOccurrence =
    (job.state.runningScheduleChangeId !== undefined &&
      job.state.runningScheduleChangeId !== job.state.runningReceiptId) ||
    (job.schedule.kind === "at"
      ? resolveForcePreservedOneShotAtMs(job) !== undefined
      : isCronRunPreservingCadence(state, job.state.runningReceiptId));
  const preserveEveryAnchor = shouldPreserveEveryAnchor(job);
  if (preservesOccurrence && runningAtMs !== undefined) {
    runAt = Math.max(next, runningAtMs + 1);
  } else if (next <= nowMs && (typeof runningAtMs === "number" || isCronJobActive(job.id))) {
    const future =
      job.schedule.kind === "at"
        ? resolveForcePreservedOneShotAtMs(job)
        : computeJobNextRunAtMs(job, nowMs, { preserveEveryAnchor });
    if (!hasScheduledNextRunAtMs(future) || future <= nowMs) {
      return undefined;
    }
    runAt = Math.max(next, future);
  }
  const occurrence = {
    runAtMs: runAt,
    notBeforeRunAtMs: runningAtMs === undefined ? runAt : Math.max(next, runningAtMs + 1),
  };
  const activeHours = job.activeHours;
  if (!activeHours) {
    return occurrence;
  }
  const schedule =
    job.schedule.kind === "every"
      ? {
          ...job.schedule,
          anchorMs: resolveEveryAnchorMs({
            schedule: job.schedule,
            fallbackAnchorMs: job.createdAtMs,
          }),
        }
      : job.schedule;
  const canReach = (atMs: number) =>
    canCronScheduleReachActiveHours(
      schedule,
      activeHours,
      atMs,
      schedule.kind === "cron"
        ? resolveStableCronOffsetMs(job.id, resolveCronStaggerMs(schedule))
        : 0,
      userTimezone,
    );
  return canReach(Math.max(nowMs, runAt)) ||
    (!preservesOccurrence &&
      job.state.runningScheduleChangeId === undefined &&
      runningAtMs !== undefined &&
      ((schedule.kind === "every" && !preserveEveryAnchor && canReach(runningAtMs)) ||
        (isRecurringTimeSchedule(schedule) &&
          job.pacing !== undefined &&
          activeHours.start !== activeHours.end)))
    ? occurrence
    : undefined;
}

/** Keeps safety notices with their creator and limits failure routes to explicit origins. */
export async function enqueueCronNotification(
  state: CronServiceState,
  job: CronNotificationJob,
  text: string,
  kind: "auto-disabled" | "failure-alert",
  routing: CronNotificationRouting,
  options?: { failedTransport?: true; failureAlertRoute: CronFailureAlertRoute },
): Promise<void> {
  const owner = resolveCronNotificationQueueOwner(job, kind);
  const agentId = owner.agentId ?? normalizeOptionalAgentId(routing.defaultAgentId);
  if (!agentId) {
    throw new CronAgentSelectionRequiredError();
  }
  const alertSession =
    options && resolveCronFailureAlertSessionRoute(job, agentId, options.failureAlertRoute);
  const sessionKey = alertSession ? alertSession.sessionKey : owner.sessionKey;
  const privateFallback =
    options?.failedTransport &&
    (Boolean(alertSession?.conversationKey) ||
      options.failureAlertRoute.target === "owner" ||
      options.failureAlertRoute.directPolicy === "block");
  const deliveryContext = privateFallback
    ? { channel: INTERNAL_MESSAGE_CHANNEL }
    : sessionKey || (kind === "auto-disabled" && agentId)
      ? await state.deps.resolveOriginDeliveryContext?.({ agentId, sessionKey })
      : undefined;
  if (!state.deps.enqueueSessionEvent) {
    throw new Error("Session event execution is unavailable; restart the Gateway and retry");
  }
  const pending = state.deps.enqueueSessionEvent(text, {
    agentId,
    sessionKey,
    contextKey: `cron:${job.id}:${kind}`,
    jobId: job.id,
    ...(alertSession?.conversationKey ? { requireExactSessionKey: true as const } : {}),
    ...(privateFallback ? { deliver: false as const } : {}),
    ...(sessionKey ? {} : { createIfMissing: true as const }),
    ...(deliveryContext ? { deliveryContext } : {}),
  });
  // Post-commit notices report failed acceptance without blocking sibling jobs.
  pending
    ?.then((result) => {
      if (!result.ok) {
        throw new Error(result.error);
      }
    })
    .catch((error: unknown) => {
      state.deps.log.warn(
        { jobId: job.id, kind, error: formatErrorMessage(error) },
        "cron: notification admission failed",
      );
    });
}

/** The v4 wake adapter targets ordinary immediate or explicitly scheduled session work. */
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
  // Carry the originating session's channel-correct delivery context (e.g. the
  // bound Telegram topic/thread) so a wake routes back into that thread instead
  // of the chat root. Only attempt this when an origin session is targeted; a
  // No-origin wakes keeps the empty option shape so the Gateway adapter can
  // resolve the current system-agent owner and session atomically.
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
  const nowMs = state.deps.nowMs();
  const userTimezone = state.deps.resolveUserTimezone?.();
  type Receiver = { job: CronJob; runAtMs: number; notBeforeRunAtMs: number };
  const earlierThan = (a: Receiver, b: Receiver | undefined) =>
    !b || a.runAtMs < b.runAtMs || (a.runAtMs === b.runAtMs && a.job.id < b.job.id);
  let receiver: Receiver | undefined;
  let inWindow: Receiver | undefined;
  const waiting = new Map<string, Receiver>();
  const closedRepeating: Receiver[] = [];
  let uncertainAtMs = Infinity;
  for (const candidate of state.store?.jobs ?? []) {
    if (opts.hookAction === "wake" && candidate.trigger) {
      continue;
    }
    const occurrence = resolveDeferredReceiver(state, candidate, nowMs, userTimezone);
    if (
      !target?.agentId ||
      !target.sessionKey ||
      !preparesCronSessionEvents(candidate) ||
      (candidate.payload.kind === "systemEvent" && candidate.sessionTarget !== "main") ||
      occurrence === undefined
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
    // Without an in-window slot, allow the next daily opening to cross a skipped DST hour.
    let bestAtMs = inWindow?.runAtMs ?? Math.max(nowMs, receiver.runAtMs) + 48 * 3_600_000;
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
      if (job.schedule.kind === "every") {
        uncertainAtMs = Math.min(uncertainAtMs, opening);
        continue;
      }
      // Repeating jobs skip quiet slots; only a one-shot can run just because its window opened.
      const at = cron && opening !== next ? computeJobNextRunAtMs(job, opening - 1) : opening;
      if (at === undefined || at > bestAtMs) {
        continue;
      }
      if (cron && at !== opening && !isCronWithinActiveHours(job.activeHours, at, userTimezone)) {
        // Don't project through more windows when the schedule and active hours still miss.
        uncertainAtMs = Math.min(uncertainAtMs, at);
      } else if (at < bestAtMs || earlierThan(slot, best)) {
        best = slot;
        bestAtMs = at;
      }
    }
    if (best && (bestAtMs < uncertainAtMs || receiver.job.schedule.kind === "at")) {
      receiver = best;
    }
  }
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
        "No enabled ordinary scheduled session job can receive this wake. Choose mode now or create an automation with a scheduled session turn.",
    } as const;
  }
  const { job, notBeforeRunAtMs } = receiver;
  const generation = state.lifecycleGeneration;
  const revision = resolveCronJobConfigRevision(job);
  const assertReceiverCurrent = () => {
    const currentJob = state.store?.jobs.find((candidate) => candidate.id === job.id);
    const currentReceiver = currentJob
      ? resolveDeferredReceiver(state, currentJob, state.deps.nowMs(), userTimezone)
      : undefined;
    if (
      state.lifecycleGeneration !== generation ||
      !state.deps.cronEnabled ||
      state.stopped ||
      !currentJob ||
      currentReceiver === undefined ||
      resolveCronJobConfigRevision(currentJob) !== revision
    ) {
      throw new Error("Scheduled wake receiver changed during admission; retry the wake");
    }
    const currentTarget = state.deps.resolveSessionEventTarget?.(requestedTarget);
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
    return currentReceiver;
  };
  const assertCurrent = () => {
    opts.commitGuard?.();
    if (assertReceiverCurrent().notBeforeRunAtMs !== notBeforeRunAtMs) {
      throw new Error("Scheduled wake receiver changed during admission; retry the wake");
    }
  };
  assertCurrent();
  const pending = state.deps.deferSessionEvent(
    text,
    job,
    opts.captureWakeTarget
      ? await opts.captureWakeTarget(target.agentId, target.sessionKey)
      : opts.expectedTarget,
    assertCurrent,
    notBeforeRunAtMs,
    opts.coalescing
      ? { ...opts.coalescing, revision, assertCurrent: assertReceiverCurrent }
      : undefined,
    createIfMissing,
  );
  return pending ? pending.then(() => ({ ok: true }) as const) : ({ ok: true } as const);
}
