import { isAgentRunResetAbortReason } from "../../../agents/run-termination.js";
import { adoptBeforeDispatch } from "../../../channels/message/ingress-drain-lifecycle.js";
import { IngressDispatchStoppedError } from "../../../channels/message/ingress-drain-state.js";
import { noteActiveCronJobOperator } from "../../../cron/active-jobs.js";
import {
  assertProfileSignInRemains,
  type OperatorAdmissionContext,
} from "../../../gateway/operator-admission.js";
import { OperatorRefusalError } from "../../../gateway/operator-refusal.js";
import { captureQueuedOperatorRecoverySource } from "../../../gateway/operator-run-recovery-source.js";
import {
  restoreGatewayQueuedOperatorRecovery,
  restoreScheduledAutomationOperator,
  restoreTalkConsultOperator,
} from "../../../gateway/operator-run-recovery.js";
import {
  GatewayOperatorAccessUnavailableError,
  isOperatorAuthorityUnavailable,
  SessionAccessRefusedError,
} from "../../../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../../../infra/restart-recovery-errors.js";
import { defaultRuntime } from "../../../runtime.js";
import { isExecCompletionInputProvenance } from "../../../sessions/input-provenance.js";
import type { ReplyOperation } from "../../../sessions/session-controller.contracts.js";
import { completeSessionControllerSourceLifecycle } from "../../../sessions/session-controller.mailbox-source.js";
import {
  retireSessionControllerInput,
  submitSessionControllerInput,
} from "../../../sessions/session-controller.mailbox.js";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "../../../talk/agent-consult-tool.js";
import type { FollowupQueueDisposition } from "../../get-reply-options.types.js";
import { replyCallbackCustody } from "../reply-callback-custody.js";
import type { ReplyOperationRunState } from "../reply-operation-run-state.js";
import {
  startFollowupRunPreAdoptionHeartbeatWithCustody,
  updateFollowupRetryHeartbeatsWithCustody,
} from "./pre-adoption-heartbeat.js";
import type { FollowupRun } from "./types.js";

type FollowupLifecycleSource = Pick<
  FollowupRun,
  "operatorAuthority" | "turnAdoptionLifecycle" | "userTurnTranscriptRecorder" | "controllerClaim"
> & { controllerInput: NonNullable<FollowupRun["controllerInput"]> };

function custody(run: FollowupRun | FollowupLifecycleSource) {
  if (run.controllerClaim) {
    return run.controllerClaim.custody;
  }
  const input =
    "run" in run
      ? (run.controllerInput ??
        submitSessionControllerInput(run.run.sessionKey ?? run.run.sessionId, run, {
          mode: "followup",
        }))
      : run.controllerInput;
  return input.custody;
}

const abandonedDeliveryCorrelations = new WeakMap<ReturnType<typeof custody>, () => void>();

function retainQueuedDeliveryCorrelations(
  run: FollowupRun,
  state: ReturnType<typeof custody>,
): void {
  if (!run.deliveryCorrelations?.length) {
    return;
  }
  const abandon: Array<() => void> = [];
  run.deliveryCorrelations = run.deliveryCorrelations.map((correlation) => {
    let pending = true;
    abandon.push(() => {
      if (!pending) {
        return;
      }
      pending = false;
      try {
        const end = correlation.begin();
        if (typeof end === "function") {
          end({ visibleReplySent: false, failed: true });
        }
      } catch (error) {
        defaultRuntime.error?.(
          `followup queue: delivery correlation cleanup failed: ${String(error)}`,
        );
      }
    });
    return {
      ...correlation,
      begin: () => {
        pending = false;
        const end = correlation.begin();
        if (typeof end !== "function") {
          return end;
        }
        return (settlement: Parameters<typeof end>[0]) => {
          pending = settlement === undefined;
          end(settlement);
        };
      },
    };
  });
  abandonedDeliveryCorrelations.set(state, () => {
    for (const notify of abandon) {
      notify();
    }
  });
  const disposeSource = state.disposeSource;
  state.disposeSource = () => {
    const notify = abandonedDeliveryCorrelations.get(state);
    abandonedDeliveryCorrelations.delete(state);
    try {
      disposeSource?.();
    } finally {
      if (!state.adopted) {
        notify?.();
      }
    }
  };
}

export function updateFollowupRetryHeartbeats(
  error: unknown,
  sources: readonly FollowupRun[],
): void {
  updateFollowupRetryHeartbeatsWithCustody(error, sources, custody);
}

export function startFollowupRunPreAdoptionHeartbeat(
  run: FollowupRun,
  abortSignal?: AbortSignal,
): (() => void) | undefined {
  return startFollowupRunPreAdoptionHeartbeatWithCustody(run, () => custody(run), abortSignal);
}

export function markFollowupRunEnqueued(run: FollowupRun): boolean {
  const state = custody(run);
  const authority = run.operatorAuthority;
  authority?.signal?.throwIfAborted();
  if (!state.enqueued) {
    state.enqueued = true;
    try {
      state.releaseCallbacks = run[replyCallbackCustody]?.retain();
      if (run.turnAdoptionLifecycle?.onDeferred?.() === false) {
        state.releaseCallbacks?.();
        state.releaseCallbacks = undefined;
        state.enqueued = false;
        return false;
      }
      state.releaseAuthority = authority?.retain?.();
    } catch (error) {
      state.enqueued = false;
      completeFollowupRunLifecycle(run);
      throw error;
    }
    const automation = run.run.scheduledAutomation;
    if (automation) {
      noteActiveCronJobOperator(automation.job.id, undefined);
    }
    retainQueuedDeliveryCorrelations(run, state);
    startFollowupRunPreAdoptionHeartbeat(run);
  }
  return true;
}
export function retireFollowupRunCancellation(run: FollowupRun): void {
  const state = custody(run);
  if (state.cancellationRetired) {
    return;
  }
  state.cancellationRetired = true;
  run.turnAdoptionLifecycle?.onCancellationRetired?.();
}
const MAX_ACCESS_CHECK_RETRIES = 10;

export async function prepareFollowupRunOperatorAuthority(
  run: FollowupRun,
  context: OperatorAdmissionContext,
): Promise<void> {
  const state = run.controllerClaim?.custody ?? run.controllerInput?.custody;
  const { inputProvenance } = run.run;
  const recoveredWrite =
    inputProvenance?.sourceTool === "restart" &&
    run.run.internalEventExecution?.requiredQueuedStartScope === "operator.write";
  if (!state || state.adopted || !run.operatorAuthority) {
    return;
  }
  const restoresSource =
    state.enqueued || run.controllerInput?.injectionWithdrawn || recoveredWrite;
  const { roleOnly, authPolicy } = run.operatorAuthority;
  const checksSignIn = roleOnly
    ? inputProvenance?.kind === "internal_system" &&
      inputProvenance.sourceTool !== "cron" &&
      inputProvenance.sourceTool !== "task"
    : !restoresSource &&
      isExecCompletionInputProvenance(inputProvenance) &&
      authPolicy?.verifiedIdentity &&
      !authPolicy.delegation;
  if (!restoresSource && !checksSignIn) {
    return;
  }
  if (state.completed) {
    throw new Error("Input completed before source adoption");
  }
  let undecided = false;
  try {
    if (checksSignIn) {
      await assertProfileSignInRemains(run.operatorAuthority.profileId, context);
    }
    if (!restoresSource) {
      return;
    }
    const automation = run.run.scheduledAutomation;
    const scheduled =
      automation ||
      (isExecCompletionInputProvenance(inputProvenance) &&
        run.operatorAuthority.originStartGrant === "operator.cron");
    const restore = scheduled
      ? restoreScheduledAutomationOperator
      : inputProvenance?.sourceTool === REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME
        ? restoreTalkConsultOperator
        : restoreGatewayQueuedOperatorRecovery;
    const { agentId, sessionKey } = run.run;
    const { channelOwner, channelRecoverySource } = run.operatorAuthority;
    const session =
      sessionKey &&
      restore === restoreGatewayQueuedOperatorRecovery &&
      ((inputProvenance?.kind ?? "external_user") === "external_user" ||
        isExecCompletionInputProvenance(inputProvenance)) &&
      !(channelOwner || channelRecoverySource)
        ? { agentId, sessionKey }
        : undefined;
    const restored = await restore({
      context,
      requiredQueuedStartScope: run.run.internalEventExecution?.requiredQueuedStartScope,
      agentId: run.run.agentId,
      session,
      source: captureQueuedOperatorRecoverySource(run.operatorAuthority) ?? { kind: "unavailable" },
      liveAuthority: run.operatorAuthority,
      assertCurrent: () => {
        if (context.resolveGatewayContext && !context.resolveGatewayContext()) {
          throw new GatewayOperatorAccessUnavailableError();
        }
        if (state.completed) {
          throw new Error("Input completed before source adoption");
        }
      },
    }).catch((error: unknown) => {
      if (
        !session ||
        state.completed ||
        error instanceof SessionAccessRefusedError ||
        error instanceof OperatorRefusalError
      ) {
        throw error;
      }
      const retries = state.accessCheckRetries ?? 0;
      undecided =
        !isExecCompletionInputProvenance(inputProvenance) && retries < MAX_ACCESS_CHECK_RETRIES;
      state.accessCheckRetries = undecided ? retries + 1 : 0;
      throw undecided ? error : new GatewayOperatorAccessUnavailableError();
    });
    const release = state.releaseAuthority;
    run.operatorAuthority = restored.authority;
    if (automation) {
      noteActiveCronJobOperator(automation.job.id, restored.authority.profileId);
    }
    state.releaseAuthority = restored.release;
    release?.();
    state.failure = undefined;
  } catch (error) {
    state.failure = error;
    run.run.internalEventExecution?.onFailed?.(error);
    const input = run.controllerInput;
    if (
      input &&
      !undecided &&
      !isOperatorAuthorityUnavailable(error) &&
      !(error instanceof GatewayDispatchUnavailableError && error.retryable)
    ) {
      const recorder = run.userTurnTranscriptRecorder;
      try {
        recorder?.markBlocked();
        recorder?.finishPendingInput?.("cancelled", "policy-refused");
        await recorder?.waitForPendingInputSettlement?.();
      } finally {
        retireSessionControllerInput(input);
      }
    }
    throw error;
  }
}

export async function admitFollowupRunLifecycle(
  run: FollowupRun | FollowupLifecycleSource,
  dispatchOperation?: Pick<ReplyOperation, "abort">,
): Promise<void> {
  const state = custody(run);
  if (state.adopted) {
    return;
  }
  if (!state.adopting && state.completed) {
    throw new Error("Input completed before source adoption");
  }
  const admission =
    state.adopting ??
    Promise.resolve().then(async () => {
      const source = run.turnAdoptionLifecycle;
      if (dispatchOperation) {
        await adoptBeforeDispatch(source);
      } else {
        await source?.onAdopted();
      }
      state.adopted = true;
      state.failure = undefined;
      state.stopHeartbeat?.();
    });
  state.adopting = admission;
  try {
    await admission;
  } catch (error) {
    const signal = run.controllerInput?.claim?.operation?.abortSignal;
    if (!signal?.aborted || error !== signal.reason || !isAgentRunResetAbortReason(error)) {
      state.failure = error;
    }
    // An interrupted first write returns the source to ingress for replay.
    // Cancel every waiting dispatch even when the batch signal is detached.
    if (error instanceof IngressDispatchStoppedError) {
      dispatchOperation?.abort(error);
    }
    throw error;
  } finally {
    if (state.adopting === admission) {
      state.adopting = undefined;
    }
  }
}

export function completeFollowupRunLifecycle(
  run: FollowupRun | FollowupLifecycleSource,
  disposition?: "consumed" | { kind: "dropped"; reason: FollowupQueueDisposition },
): void {
  const state = custody(run);
  if (!state.completed && disposition === "consumed") {
    abandonedDeliveryCorrelations.delete(state);
  }
  completeSessionControllerSourceLifecycle(run, state, disposition);
}

export async function refuseCollaborativeSteering(
  run: FollowupRun | FollowupLifecycleSource,
  state: ReplyOperationRunState | undefined,
  consumeParked?: () => void,
): Promise<void> {
  if (state) {
    state.admission = { status: "skipped", reason: "collaborative-steering-disabled" };
  }
  const recorder = run.userTurnTranscriptRecorder;
  recorder?.markBlocked();
  try {
    if (state?.settleCollaborativeSteeringRefusal) {
      state.collaborativeSteeringRefusalNotice ??= await state.settleCollaborativeSteeringRefusal();
    }
    recorder?.finishPendingInput?.("cancelled", "policy-refused");
    await recorder?.waitForPendingInputSettlement?.();
    await admitFollowupRunLifecycle(run);
  } finally {
    if (consumeParked) {
      consumeParked();
    } else {
      completeFollowupRunLifecycle(run, "consumed");
    }
  }
}
