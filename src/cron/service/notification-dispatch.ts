/** Sends committed cron notifications through the live host and records delivery. */
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { DEFAULT_AGENT_TIMEOUT_MS } from "../../agents/timeout.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { noteCronJobsStoreCommit } from "../store.js";
import type { CronFailureNotificationDelivery } from "../types.js";
import { formatCronFailureAlertDeliveryNote } from "./failure-repair-brief.js";
import { locked } from "./locked.js";
import {
  captureCronNotificationRouting,
  resolveCronNotificationQueueOwner,
  type CronNotificationIntent,
  type CronNotificationRouting,
} from "./notification-intents.js";
import { runCronRuntimeMutation } from "./runtime-mutation.js";
import { applyCronRuntimeRowsToState } from "./runtime-publication.js";
import type { CronServiceState } from "./state.js";
import { enqueueCronNotification } from "./wake.js";

export async function dispatchCronNotification(
  state: CronServiceState,
  notification: CronNotificationIntent,
): Promise<void> {
  if (notification.kind === "failure-repair") {
    await requestFailureRepair(state, notification);
    return;
  }
  let routing = notification.routing ? { ...notification.routing } : undefined;
  if (!routing) {
    const hasOwner =
      notification.kind === "failure-alert" && state.deps.sendCronFailureAlert
        ? Boolean(notification.job.agentId?.trim())
        : Boolean(resolveCronNotificationQueueOwner(notification.job, notification.kind).agentId);
    routing = hasOwner
      ? {}
      : captureCronNotificationRouting(
          state.deps.resolveDefaultAgentId?.(),
          state.deps.defaultAgentId,
        );
  }
  if (notification.kind === "auto-disabled") {
    await enqueueCronNotification(
      state,
      notification.job,
      notification.text,
      notification.kind,
      routing,
    );
  } else {
    await transportFailureAlert(state, notification, routing);
  }
}

/**
 * Sends the failure notice to the agent in the conversation that owns the job. If that turn
 * cannot start, the plain alert goes to the job's route instead.
 */
async function requestFailureRepair(
  state: CronServiceState,
  notification: Extract<CronNotificationIntent, { kind: "failure-repair" }>,
): Promise<void> {
  const jobId = notification.job.id;
  const owner = state.store?.jobs.find((candidate) => candidate.id === jobId)?.owner;
  const sessionKey = owner?.sessionKey?.trim();
  const cycle: FailureAlertCycle = {
    jobId,
    alertAtMs: notification.job.state.lastFailureAlertAtMs,
    runAtMs: notification.job.state.lastRunAtMs,
    notificationId: notification.job.state.lastFailureNotificationId,
    lifecycleGeneration: state.lifecycleGeneration,
  };
  const failed = async (err: unknown) => {
    state.deps.log.warn({ jobId, err: String(err) }, "cron: failure repair request failed");
    // A later failure of the job already alerted the user with a newer notice.
    const current = state.store?.jobs.find((candidate) => candidate.id === jobId)?.state;
    if (current && current.lastFailureNotificationId !== cycle.notificationId) {
      return;
    }
    await dispatchCronNotification(state, {
      ...notification.fallback,
      routing: notification.routing,
    });
  };
  if (!sessionKey || !cycle.notificationId || !state.deps.runCronFailureRepair) {
    await failed(new Error("Missing failure repair runner, owner session, or notice ID"));
    return;
  }
  void state.deps
    .runCronFailureRepair({
      jobId,
      repairId: cycle.notificationId,
      timeoutMs: state.deps.failureRepairTimeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS,
      agentId: owner?.agentId,
      sessionKey,
      message: notification.text,
    })
    .then(() => recordFailureAlertOutcome(state, cycle, { delivered: true, status: "delivered" }))
    .catch(failed)
    .catch((err: unknown) =>
      state.deps.log.warn({ jobId, err: String(err) }, "cron: failure repair fallback failed"),
    );
}

type FailureAlertCycle = {
  alertAtMs: number | undefined;
  jobId: string;
  lifecycleGeneration: number;
  notificationId: string | undefined;
  runAtMs: number | undefined;
};

const FAILURE_ALERT_ERROR_MAX_LENGTH = 1_000;
type FailureAlertRecordResult = "recorded" | "stale" | "persistence-failed";

/** Writes one settled transport fact while the exact alert cycle still owns the row. */
async function recordFailureAlertOutcome(
  state: CronServiceState,
  cycle: FailureAlertCycle,
  outcome: CronFailureNotificationDelivery,
): Promise<FailureAlertRecordResult> {
  let ownsCycle: boolean | undefined;
  try {
    return await locked(state, async () => {
      if (state.stopped || state.lifecycleGeneration !== cycle.lifecycleGeneration) {
        return "stale";
      }
      const context = captureOpenClawStateWorkerContext();
      const storeKey = state.deps.storeKey;
      let result: FailureAlertRecordResult = "stale";
      await runCronRuntimeMutation({
        context,
        type: "cron.recordFailureAlertOutcome",
        input: {
          storeKey,
          jobId: cycle.jobId,
          runAtMs: cycle.runAtMs,
          alertAtMs: cycle.alertAtMs,
          notificationId: cycle.notificationId,
          outcome: {
            ...outcome,
            error: outcome.error
              ? truncateUtf16Safe(formatErrorMessage(outcome.error), FAILURE_ALERT_ERROR_MAX_LENGTH)
              : undefined,
          },
        },
        assertCurrent() {
          if (state.stopped || state.lifecycleGeneration !== cycle.lifecycleGeneration) {
            ownsCycle = false;
            throw new Error("Cron failure-alert owner retired");
          }
        },
        // A replacement alert may race dispatch; the worker checks its persisted cycle.
        snapshot: {},
        publish(committed) {
          ownsCycle = committed.job !== undefined;
          if (committed.job) {
            noteCronJobsStoreCommit(storeKey);
            applyCronRuntimeRowsToState(state, [committed.job], [], { publish: false });
            result = "recorded";
          }
        },
      });
      return result;
    });
  } catch (err) {
    state.deps.log.warn(
      { jobId: cycle.jobId, err: formatErrorMessage(err) },
      "cron: failed to record failure-alert outcome",
    );
    return ownsCycle === false ? "stale" : "persistence-failed";
  }
}

async function transportFailureAlert(
  state: CronServiceState,
  params: Extract<CronNotificationIntent, { kind: "failure-alert" }>,
  routing: CronNotificationRouting,
): Promise<void> {
  const jobId = params.job.id;
  const alertAtMs = params.job.state.lastFailureAlertAtMs;
  const lifecycleGeneration = state.lifecycleGeneration;
  const notificationId = params.job.state.lastFailureNotificationId;
  const runAtMs = params.job.state.lastRunAtMs;
  if (!state.deps.sendCronFailureAlert) {
    if (params.plainOnly) {
      return;
    }
    // No transport means no send whose outcome could be recorded: the alert
    // goes straight to the in-app fallback queue and the intent stays
    // "unknown", matching the pre-existing contract for transport-less setups.
    await enqueueCronNotification(
      state,
      params.job,
      params.payload.text ?? "",
      "failure-alert",
      routing,
      { failureAlertRoute: params.route },
    );
    return;
  }
  void state.deps
    .sendCronFailureAlert({
      job: params.job,
      routing,
      payload: params.payload,
      runAtMs: params.runAtMs,
      channel: params.route.channel,
      target: params.route.target,
      directPolicy: params.route.directPolicy,
      to: params.route.to,
      mode: params.route.mode,
      accountId: params.route.accountId,
      threadId: params.route.threadId,
      ...(params.route.alternateRoute ? { inheritSessionThread: false as const } : {}),
      onDeliverySettled: async (outcome) => {
        const recordResult = await recordFailureAlertOutcome(
          state,
          { jobId, alertAtMs, runAtMs, lifecycleGeneration, notificationId },
          outcome,
        );
        if (!params.plainOnly && recordResult !== "stale" && outcome.status === "not-delivered") {
          // Only explicitly private routes can carry the detailed transport error.
          const note = formatCronFailureAlertDeliveryNote(
            "Failure alert delivery",
            params.route.target === "owner" || params.route.directPolicy === "block"
              ? outcome
              : { status: outcome.status },
          );
          await enqueueCronNotification(
            state,
            params.job,
            [params.payload.text, note].filter(Boolean).join("\n"),
            "failure-alert",
            routing,
            {
              failureAlertRoute: params.route,
              failedTransport: true,
            },
          );
        }
      },
    })
    .catch((err: unknown) => {
      state.deps.log.warn(
        { jobId: params.job.id, err: String(err) },
        "cron: failure alert delivery failed",
      );
    });
}
