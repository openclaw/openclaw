import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import {
  isCronActiveJobMarkerCurrent,
  isCronSelfRemovalCurrent,
  type CronActiveJobMarker,
} from "../active-jobs.js";
import { describeUnavailableCronAgent } from "../agent-availability.js";
import {
  CronDeliveryAuthorityError,
  type CronCompletionDeliveryFence,
} from "../delivery-attempt-fence.js";
import {
  CronRunReceiptRevisionError,
  type CronRunReceiptHandle,
} from "../store/run-receipt.types.js";
import type { CronJob } from "../types.js";
import { finishCronRun } from "./run-history.js";
import { runCronRuntimeMutation } from "./runtime-mutation.js";
import type { CronServiceState } from "./state.js";

export function createCronCompletionDeliveryFence(params: {
  state: CronServiceState;
  job: CronJob;
  handle: CronRunReceiptHandle;
  activeJobMarker?: CronActiveJobMarker;
  signal: AbortSignal;
  settlingRestart?: true;
  onAttempt?: () => void;
}): CronCompletionDeliveryFence {
  const { state, handle, activeJobMarker, signal } = params;
  const context = captureOpenClawStateWorkerContext();
  const generation = state.lifecycleGeneration;
  const defaultAgentId = () => state.deps.resolveDefaultAgentId?.() ?? state.deps.defaultAgentId;
  const admittedDefaultAgentId = defaultAgentId();
  const allowMissingJob = () =>
    activeJobMarker?.jobId === handle.jobId && isCronSelfRemovalCurrent(activeJobMarker);
  const assertCurrent = () => {
    context.admission.assertCurrent();
    signal.throwIfAborted();
    if (state.deps.isAgentAvailable?.(handle.agentId, { deletionBlocked: false }) === false) {
      throw new CronDeliveryAuthorityError(
        handle.receiptId,
        describeUnavailableCronAgent(handle.agentId),
        handle.jobId,
        fence,
        "owner-unavailable",
      );
    }
    if (
      (state.lifecycleGeneration !== generation &&
        !state.handedOver &&
        !(params.settlingRestart && state.stopped)) ||
      !isCronActiveJobMarkerCurrent(activeJobMarker) ||
      activeJobMarker?.cancellation?.kind === "requested" ||
      (activeJobMarker?.jobRemoved && !allowMissingJob()) ||
      (!params.job.agentId?.trim() && defaultAgentId() !== admittedDefaultAgentId)
    ) {
      throw new CronDeliveryAuthorityError(
        handle.receiptId,
        "cron delivery owner retired",
        handle.jobId,
        fence,
      );
    }
  };
  const fence: CronCompletionDeliveryFence = {
    standingGrantAuthority: {
      context,
      handle,
      assertCurrent: () => {
        assertCurrent();
        if (activeJobMarker?.jobRemoved) {
          throw new CronRunReceiptRevisionError(handle.receiptId, "cron execution source removed");
        }
        if (activeJobMarker?.messageSourceAuthorityRevoked) {
          throw new CronRunReceiptRevisionError(
            handle.receiptId,
            "cron message source authority revoked",
          );
        }
      },
    },
    assertCurrent,
    async recordWithheld({ runId, sessionKey, error }) {
      await finishCronRun(state, {
        taskRunId: `${handle.receiptId}:followup:${runId}`,
        historySource: { context, storeKey: handle.storeKey, defaultAgentId: handle.agentId },
        job: params.job,
        event: {
          action: "finished",
          jobId: handle.jobId,
          runId,
          runAtMs: handle.startedAtMs,
          status: "error",
          completionStatus: "failed",
          error,
          delivered: false,
          deliveryStatus: "not-delivered",
          deliveryError: error,
          sessionKey,
        },
      });
    },
    async beforeAttempt() {
      assertCurrent();
      params.onAttempt?.();
      let committed = false;
      try {
        await runCronRuntimeMutation({
          context,
          type: "cron.markDeliveryStarted",
          input: { storeKey: handle.storeKey, handle: { ...handle } },
          assertCurrent,
          snapshot: {},
          publish() {
            committed = true;
          },
        });
      } catch (error) {
        if (!committed) {
          throw error;
        }
      }
      assertCurrent();
    },
  };
  return fence;
}
