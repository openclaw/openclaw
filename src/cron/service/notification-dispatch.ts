import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { DEFAULT_AGENT_TIMEOUT_MS } from "../../agents/timeout.js";
import { captureCronNoticeTrace } from "../../infra/diagnostic-trace-propagation.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { resolveTargetPrefixedChannel } from "../../infra/outbound/channel-target-prefix.js";
import { retryAsync } from "../../infra/retry.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { noteCronJobsStoreCommit } from "../store.js";
import { loadCronJobsStoreWithConfigJobsReadOnlyByKey } from "../store/read-only.js";
import type { CronRuntimeMutationInputs } from "../store/runtime-worker.types.js";
import type { CronFailureNotificationDelivery } from "../types.js";
import { locked } from "./locked.js";
import {
  captureCronNotificationRouting,
  resolveCronNotificationQueueOwner,
  type CronNotificationIntent,
} from "./notification-intents.js";
import { runCronRuntimeMutation } from "./runtime-mutation.js";
import { applyCronRuntimeRowsToState } from "./runtime-publication.js";
import type { CronServiceState } from "./state.js";
import { enqueueCronNotification } from "./wake.js";

export async function dispatchCronNotification(
  state: CronServiceState,
  notification: CronNotificationIntent,
): Promise<void> {
  const runNotice = captureCronNoticeTrace(notification.job.id, notification.job.failureOccurrence);
  if (notification.kind === "failure-repair") {
    await runNotice(() => requestFailureRepair(state, notification));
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
  const ownerPost = notification.noticeMode === "owner-post";
  const cycle = failureAlertCycle(state, notification.job);
  const beforeOwnerPost = async () =>
    notification.kind === "failure-alert" &&
    !notification.skipSessionFallback &&
    (await recordFailureAlertOutcome(state, cycle, { status: "not-requested" }, true)) ===
      "recorded";
  const post = (rejection?: CronFailureNotificationDelivery) => {
    const enqueue = () =>
      enqueueCronNotification(state, notification, routing, {
        ...(rejection ? { failedTransport: true } : {}),
        onDeliverySettled: ownerPost
          ? (result) =>
              recordFailureAlertOutcome(state, cycle, {
                ...result,
                error: [rejection?.error, result.error].filter(Boolean).join("\n") || undefined,
              })
          : undefined,
      });
    return notification.noticeMode ? enqueue() : runNotice(enqueue);
  };
  if (notification.kind === "auto-disabled" || !state.deps.sendCronFailureAlert) {
    if (
      notification.kind === "auto-disabled" ||
      (ownerPost ? await beforeOwnerPost() : !notification.skipSessionFallback)
    ) {
      await post();
    }
    return;
  }
  void state.deps
    .sendCronFailureAlert({
      failureAlert:
        cycle.notificationId && cycle.runAtMs !== undefined && cycle.alertAtMs !== undefined
          ? {
              storeKey: state.deps.storeKey,
              jobId: cycle.jobId,
              runAtMs: cycle.runAtMs,
              alertAtMs: cycle.alertAtMs,
              notificationId: cycle.notificationId,
            }
          : undefined,
      job: notification.job,
      routing,
      payload: notification.payload,
      ...(ownerPost ? { displayOnly: true as const, beforeOwnerPost } : {}),
      runAtMs: notification.runAtMs,
      channel:
        notification.route.mode !== "webhook" && notification.route.channel === "last"
          ? (resolveTargetPrefixedChannel(notification.route.to) ?? "last")
          : notification.route.channel,
      target: notification.route.target,
      listedOwnerOnly: notification.route.listedOwnerOnly,
      directPolicy: notification.route.directPolicy,
      to: notification.route.to,
      mode: notification.route.mode,
      accountId: notification.route.accountId,
      threadId: notification.route.threadId,
      ...(notification.route.alternateRoute ? { inheritSessionThread: false as const } : {}),
      onDeliverySettled: async (outcome) => {
        const fallback = !notification.skipSessionFallback && outcome.status === "not-delivered";
        const recordResult = await recordFailureAlertOutcome(
          state,
          cycle,
          outcome,
          ownerPost && fallback,
        );
        if (fallback && (ownerPost ? recordResult === "recorded" : recordResult !== "stale")) {
          await post(outcome);
        }
      },
    })
    .catch((err: unknown) => {
      state.deps.log.warn(
        { jobId: notification.job.id, err: String(err) },
        "cron: failure alert delivery failed",
      );
    });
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
  let ownerTold = false;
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
      onOwnerTold: () => {
        ownerTold = true;
      },
      timeoutMs: state.deps.failureRepairTimeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS,
      agentId: owner?.agentId,
      sessionKey,
      message: notification.text,
    })
    .then(async () => {
      if (notification.fallback) {
        await recordFailureAlertOutcome(state, cycle, {
          delivered: true,
          status: "delivered",
          ...(ownerTold ? { ownerTold } : {}),
        });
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

export function createRenewalNoticeMissHandler(
  state: CronServiceState,
  job: CronNotificationIntent["job"],
  missedRenewalId: string,
) {
  const cycle = failureAlertCycle(state, job);
  return async () => {
    await recordFailureAlertOutcome(state, cycle, { missedRenewalId });
  };
}

const FAILURE_ALERT_ERROR_MAX_LENGTH = 1_000;
type FailureAlertRecordResult = "recorded" | "stale" | "suppressed" | "persistence-failed";

async function recordFailureAlertOutcome(
  state: CronServiceState,
  cycle: ReturnType<typeof failureAlertCycle>,
  outcome: CronRuntimeMutationInputs["cron.recordFailureAlertOutcome"]["outcome"],
  reserveOwnerPost = false,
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
          reserveRenewalAtMs: reserveOwnerPost ? state.deps.nowMs() : undefined,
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
            result = committed.ownerPostSuppressed ? "suppressed" : "recorded";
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
