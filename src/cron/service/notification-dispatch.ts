import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { DEFAULT_AGENT_TIMEOUT_MS } from "../../agents/timeout.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { retryAsync } from "../../infra/retry.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { noteCronJobsStoreCommit } from "../store.js";
import { loadCronJobsStoreWithConfigJobsReadOnlyByKey } from "../store/read-only.js";
import type { CronRuntimeMutationInputs } from "../store/runtime-worker.types.js";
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
    const cycle = failureAlertCycle(state, notification.job);
    await enqueueCronNotification(state, notification, routing, {
      onDeliverySettled:
        notification.noticeMode === "owner-post"
          ? (outcome) => recordFailureAlertOutcome(state, cycle, outcome)
          : undefined,
    });
  } else {
    await transportFailureAlert(state, notification, routing);
  }
}

async function requestFailureRepair(
  state: CronServiceState,
  notification: Extract<CronNotificationIntent, { kind: "failure-repair" }>,
): Promise<void> {
  const jobId = notification.job.id;
  const owner = state.store?.jobs.find((candidate) => candidate.id === jobId)?.owner;
  const sessionKey = owner?.sessionKey?.trim();
  const cycle = failureAlertCycle(state, notification.job);
  let accepted = false;
  const failed = async (err: unknown) => {
    state.deps.log.warn({ jobId, err: String(err) }, "cron: failure repair request failed");
    if (!notification.fallback) {
      if (!accepted && notification.repairId) {
        await recordFailureAlertOutcome(state, cycle, { rejectedRepairId: notification.repairId });
      }
      return;
    }
    let jobs = state.store?.jobs;
    if (state.handedOver) {
      const { store } = await locked(state, () =>
        retryAsync(
          () => loadCronJobsStoreWithConfigJobsReadOnlyByKey(state.deps.storeKey, state.deps.env),
          { attempts: 2, minDelayMs: 0 },
        ),
      );
      jobs = store.jobs;
    }
    const current = jobs?.find((candidate) => candidate.id === jobId)?.state;
    if (
      !current ||
      current.lastFailureNotificationId !== cycle.notificationId ||
      current.lastFailureAlertAtMs !== cycle.alertAtMs
    ) {
      return;
    }
    await dispatchCronNotification(state, {
      ...notification.fallback,
      routing: notification.routing,
    });
  };
  const repairId = notification.repairId ?? cycle.notificationId;
  if (!sessionKey || !repairId || !state.deps.runCronFailureRepair) {
    await failed(new Error("Missing failure repair runner, owner session, or notice ID"));
    return;
  }
  void state.deps
    .runCronFailureRepair({
      jobId,
      repairId,
      onAccepted: () => {
        accepted = true;
      },
      timeoutMs: state.deps.failureRepairTimeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS,
      agentId: owner?.agentId,
      sessionKey,
      message: notification.text,
    })
    .then(async () => {
      if (notification.fallback) {
        await recordFailureAlertOutcome(state, cycle, { delivered: true, status: "delivered" });
      }
    })
    .catch(failed)
    .catch((err: unknown) =>
      state.deps.log.warn({ jobId, err: String(err) }, "cron: failure repair fallback failed"),
    );
}

function failureAlertCycle(state: CronServiceState, job: CronNotificationIntent["job"]) {
  return {
    jobId: job.id,
    alertAtMs: job.state.lastFailureAlertAtMs,
    runAtMs: job.state.lastRunAtMs,
    notificationId: job.state.lastFailureNotificationId,
    lifecycleGeneration: state.lifecycleGeneration,
  };
}

const FAILURE_ALERT_ERROR_MAX_LENGTH = 1_000;
type FailureAlertRecordResult = "recorded" | "stale" | "persistence-failed";

async function recordFailureAlertOutcome(
  state: CronServiceState,
  cycle: ReturnType<typeof failureAlertCycle>,
  outcome: CronRuntimeMutationInputs["cron.recordFailureAlertOutcome"]["outcome"],
): Promise<FailureAlertRecordResult> {
  const canSettle = () =>
    state.handedOver || (!state.stopped && state.lifecycleGeneration === cycle.lifecycleGeneration);
  let ownsCycle: boolean | undefined;
  try {
    return await locked(state, async () => {
      if (!canSettle()) {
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
          outcome:
            "error" in outcome && outcome.error
              ? {
                  ...outcome,
                  error: truncateUtf16Safe(
                    formatErrorMessage(outcome.error),
                    FAILURE_ALERT_ERROR_MAX_LENGTH,
                  ),
                }
              : outcome,
        },
        assertCurrent() {
          if (!canSettle()) {
            ownsCycle = false;
            throw new Error("Cron failure-alert owner retired");
          }
        },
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
  const cycle = failureAlertCycle(state, params.job);
  if (!state.deps.sendCronFailureAlert) {
    if (params.skipSessionFallback) {
      return;
    }
    await enqueueCronNotification(state, params, routing);
    return;
  }
  void state.deps
    .sendCronFailureAlert({
      job: params.job,
      routing,
      payload: params.payload,
      ...(params.noticeMode === "owner-post" ? { displayOnly: true as const } : {}),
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
        const recordResult = await recordFailureAlertOutcome(state, cycle, outcome);
        if (
          !params.skipSessionFallback &&
          recordResult !== "stale" &&
          outcome.status === "not-delivered"
        ) {
          await enqueueCronNotification(state, params, routing, { failedTransport: true });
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
