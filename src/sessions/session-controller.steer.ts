import type { ChatSteerResult } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { bindWorkerToolPreparation } from "../agents/harness/host-private-capabilities.js";
import { MessageInjectionWithdrawnError } from "../auto-reply/reply/message-injection-authority.js";
import {
  admitFollowupRunLifecycle,
  completeFollowupRunLifecycle,
} from "../auto-reply/reply/queue/lifecycle.js";
import { readAutomationDisplayState } from "../infra/agent-run-registry.automation.js";
import { diagnosticLogger } from "../logging/diagnostic-runtime.js";
import type {
  ReplySteerNowResult,
  ReplySteerNowState,
} from "./session-controller.backend-contracts.js";
import { replyMessageInjectionTargetOwner } from "./session-controller.contracts.js";
import type {
  ReplyBackendQueueMessageResult,
  ReplyMessageInjectionAttempt,
  ReplyMessageInjectionOptions,
  ReplyMessageInjectionOutcome,
  ReplyMessageInjectionTarget,
  ReplyOperation,
  SessionControllerInput,
} from "./session-controller.contracts.js";
import {
  beginSessionControllerSourceInjection,
  resolveSessionControllerInjectionSignal,
  notifySessionControllerInputSteering,
  retireSessionControllerInput,
} from "./session-controller.mailbox-source.js";
import { reserveSessionControllerSource } from "./session-controller.mailbox.js";
import {
  beginReplyMessageInjectionTarget,
  captureReplyMessageInjectionTarget,
  finalizeReplyMessageInjectionAttempt,
} from "./session-controller.message-injection.js";
import {
  getOperationBackendRunIds,
  getSessionControllerEntryForOperation,
  isCurrentSessionControllerOperation,
} from "./session-controller.state.js";

type SessionControllerSteerParams = {
  input: SessionControllerInput;
  target: ReplyMessageInjectionTarget;
  text: string;
  options: ReplyMessageInjectionOptions;
  retry?: NonNullable<SessionControllerInput["steerNow"]>["retry"];
  retryWithdrawnSteer?: boolean;
};

export type SessionControllerSteerResult =
  | { status: "accepted"; targetRunId?: string; result?: ReplyBackendQueueMessageResult }
  | { status: "indeterminate"; targetRunId?: string; errorMessage: string }
  | {
      status: "rejected";
      reason:
        | Extract<ReplyMessageInjectionOutcome, { status: "rejected" }>["reason"]
        | "admission_declined";
      runtimeReason?: Extract<
        ReplyMessageInjectionOutcome,
        { status: "rejected" }
      >["runtimeReason"];
      errorMessage?: string;
    };

export function beginSessionControllerSteer(
  params: SessionControllerSteerParams,
): Promise<ReplyMessageInjectionAttempt | undefined> {
  return beginSessionControllerInputSteer(params, async (_attempt, outcome, finish) => {
    await finish(outcome.status === "accepted" || outcome.status === "indeterminate");
  });
}

export function beginSessionControllerQueuedSteer(
  params: Omit<SessionControllerSteerParams, "retry" | "retryWithdrawnSteer">,
): Promise<ReplyMessageInjectionAttempt | undefined> {
  return beginSessionControllerInputSteer(
    { ...params, retryWithdrawnSteer: true },
    async (attempt, outcome, finish) => {
      try {
        await finalizeReplyMessageInjectionAttempt({
          attempt,
          target: params.target,
          inboundAudio: params.options.inboundAudio,
        });
      } finally {
        const input = params.input;
        if (
          outcome.status === "rejected" &&
          !input.retirementRequested &&
          !input.abortSignal.aborted
        ) {
          input.steerOutcome = { status: "queued", reason: queuedSteerRejectionReason(outcome) };
        }
        await finish(outcome.status === "accepted" || outcome.status === "indeterminate");
        if (
          outcome.status === "rejected" &&
          input.phase === "waiting" &&
          input.custody.enqueued &&
          !input.injection &&
          !input.claim &&
          !input.retirementRequested &&
          !input.abortSignal.aborted
        ) {
          notifySessionControllerInputSteering(input);
        }
      }
    },
  );
}

async function beginSessionControllerInputSteer(
  params: SessionControllerSteerParams,
  settle: (
    attempt: ReplyMessageInjectionAttempt,
    outcome: ReplyMessageInjectionOutcome,
    finish: (consumed: boolean) => Promise<void>,
  ) => Promise<void>,
): Promise<ReplyMessageInjectionAttempt | undefined> {
  const injection = beginSessionControllerSourceInjection(params.input, {
    retryWithdrawnSteer: params.retryWithdrawnSteer,
    target: params.target,
  });
  if (!(await injection.admit())) {
    return undefined;
  }
  // Withdrawal can win between admission and this continuation, before any dispatch.
  if (params.input.injection?.withdrawal.signal.aborted && !params.input.abortSignal.aborted) {
    injection.finish(false);
    return undefined;
  }
  const queueIdentity = params.options.queueIdentity ?? params.input.instance.id;
  let attempt: ReplyMessageInjectionAttempt;
  // Only our own withdrawal is a decline. Caller and source errors must still propagate.
  let withdrawal: MessageInjectionWithdrawnError | undefined;
  const isWithdrawn = (error: unknown) =>
    withdrawal !== undefined && error === withdrawal && !params.input.abortSignal.aborted;
  try {
    const assertInputCurrent = () => {
      params.input.abortSignal.throwIfAborted();
      if (params.input.injection?.withdrawal.signal.aborted) {
        withdrawal ??= new MessageInjectionWithdrawnError(
          "Steering was withdrawn",
          "source_cancelled",
        );
        throw withdrawal;
      }
      params.input.sourceAdapter?.authority?.assertCurrent?.();
      params.options.abortSignal?.throwIfAborted();
    };
    const preparation = params.options.toolAuthorityPreparation;
    const prepared = bindWorkerToolPreparation(
      {
        assertCurrent: () => {
          assertInputCurrent();
          preparation?.assertCurrent();
        },
        compatAssertCurrent: () => {
          assertInputCurrent();
          preparation?.compatAssertCurrent();
        },
        prepareCurrent: async () => {
          await preparation?.prepareCurrent();
          assertInputCurrent();
        },
      },
      preparation ? [preparation] : [],
    );
    assertInputCurrent();
    params.options.assertCurrent?.();
    attempt = await beginReplyMessageInjectionTarget(params.target, params.text, {
      ...params.options,
      onInputSubmitted: () => {
        injection.submitted();
        params.options.onInputSubmitted?.();
      },
      queueIdentity,
      get toolAuthorityOverlay() {
        return params.options.toolAuthorityOverlay;
      },
      get userTurnTranscriptRecorder() {
        return params.options.userTurnTranscriptRecorder;
      },
      abortSignal: resolveSessionControllerInjectionSignal(
        params.input,
        params.options.abortSignal,
      ),
      toolAuthorityPreparation: {
        ...prepared,
        authorityKind:
          preparation?.authorityKind ?? (params.options.assertCurrent ? "source-bound" : "run"),
        ...(preparation?.prepareMessage ? { prepareMessage: preparation.prepareMessage } : {}),
      },
    });
  } catch (error) {
    injection.finish(false);
    if (isWithdrawn(error)) {
      return undefined;
    }
    throw error;
  }
  // A preparation recheck can also report the withdrawal as a failed attempt.
  const original = attempt;
  attempt = {
    ...original,
    outcome: original.outcome.then(async (result) => {
      if (result.status === "failed" && isWithdrawn(result.error) && !(await original.acceptance)) {
        return { status: "rejected", reason: "injection_unavailable" } as const;
      }
      return result;
    }),
  };
  const acceptance = attempt.acceptance.then((accepted) => {
    injection.accepted(
      accepted,
      params.retryWithdrawnSteer
        ? undefined
        : { target: params.target, queueIdentity, retry: params.retry },
    );
    return accepted;
  });
  void acceptance.catch(() => {});
  const finish = async (consumed: boolean) => {
    try {
      if (consumed && params.retryWithdrawnSteer && params.input.source) {
        try {
          await admitFollowupRunLifecycle(params.input.source);
        } finally {
          completeFollowupRunLifecycle(params.input.source, "consumed");
        }
      }
    } finally {
      injection.finish(consumed);
    }
  };
  const outcome = attempt.outcome.then(
    async (nativeOutcome) => {
      try {
        await acceptance;
      } catch (error) {
        await finish(true);
        throw error;
      }
      await settle(attempt, nativeOutcome, finish);
      if (nativeOutcome.status === "rejected" && nativeOutcome.errorMessage) {
        diagnosticLogger.warn("steering runtime rejected input", {
          sessionKey: params.input.mailbox.key,
          activeRunId: attempt.targetRunId,
          reason: nativeOutcome.reason,
          ...(nativeOutcome.runtimeReason ? { runtimeReason: nativeOutcome.runtimeReason } : {}),
          error: nativeOutcome.errorMessage.slice(0, 512),
        });
      }
      return nativeOutcome;
    },
    async (error: unknown) => {
      await finish(true);
      throw error;
    },
  );
  void outcome.catch(() => {});
  return { ...attempt, acceptance, outcome };
}

function queuedSteerRejectionReason(
  outcome: Extract<ReplyMessageInjectionOutcome, { status: "rejected" }>,
): NonNullable<SessionControllerInput["steerOutcome"]>["reason"] {
  if (
    outcome.reason === "no_active_run" ||
    outcome.reason === "not_running" ||
    outcome.reason === "stale_run" ||
    outcome.runtimeReason === "session_ended" ||
    outcome.runtimeReason === "session_handoff" ||
    outcome.runtimeReason === "steering_closed"
  ) {
    return "target_ended";
  }
  switch (outcome.reason) {
    case "tool_authority_mismatch":
    case "requester_origin_mismatch":
    case "collaborative_steering_disabled":
    case "input_visibility_mismatch":
    case "source_reply_delivery_mode_mismatch":
    case "reply_expectation_mismatch":
    case "task_suggestion_delivery_mode_mismatch":
    case "typed_input_mismatch":
      return "incompatible";
    default:
      return "unavailable";
  }
}

export function readScheduledReplyAutomation(operation: ReplyOperation | undefined) {
  const claim =
    operation && !operation.result
      ? getSessionControllerEntryForOperation(operation).mailbox?.claim
      : undefined;
  return claim?.operation === operation
    ? claim?.sources.find((source) => source.run.scheduledAutomation)?.run.scheduledAutomation
    : undefined;
}

export function hasScheduledReplyOwner(operation: ReplyOperation | undefined): boolean {
  if (readScheduledReplyAutomation(operation)) {
    return true;
  }
  if (operation && !operation.result) {
    for (const id of getOperationBackendRunIds(operation) ?? []) {
      if (readAutomationDisplayState(id) !== "ordinary") {
        return true;
      }
    }
  }
  return false;
}

export async function sendSessionControllerSteer(
  input: SessionControllerInput,
  assertCurrent: () => void,
): Promise<ChatSteerResult> {
  assertCurrent();
  if (input.abortSignal.aborted || input.retirementRequested || input.claim) {
    return { status: "settled" };
  }
  const queued = (
    reason: NonNullable<SessionControllerInput["steerOutcome"]>["reason"],
  ): ChatSteerResult => {
    if (input.abortSignal.aborted || input.retirementRequested || input.claim) {
      return { status: "settled" };
    }
    const result = { status: "queued" as const, reason };
    if (
      input.phase === "waiting" &&
      input.custody.enqueued &&
      !input.injection &&
      input.steerOutcome?.reason !== reason
    ) {
      input.steerOutcome = result;
      notifySessionControllerInputSteering(input);
    }
    return result;
  };
  const steer = input.steer;
  if (steer?.result) {
    return steer.result;
  }
  if (input.injection) {
    return input.injection.accepted ? { status: "accepted" } : queued("busy");
  }
  if (input.phase !== "waiting" || !input.custody.enqueued || input.withdrawalHolds) {
    return queued("busy");
  }
  if (!steer) {
    return queued("unavailable");
  }
  const resumed = input.paused === true && !input.mailbox.owner.active;
  if (resumed) {
    input.paused = undefined;
  }
  if (
    steer.timing === "after-tool" &&
    steer.requestedAtSequence === undefined &&
    !input.paused &&
    !steer.waitsForAutomation?.()
  ) {
    steer.requestedAtSequence = ++input.mailbox.nextSequence;
    if (!input.mailbox.owner.active) {
      input.mailbox.wake();
    }
    input.steerOutcome = undefined;
    notifySessionControllerInputSteering(input);
  }
  if (resumed) {
    input.mailbox.wake();
  }
  const active = input.mailbox.owner.active;
  const target = captureReplyMessageInjectionTarget(active);
  if (!target) {
    return queued(active ? "unavailable" : "no_active_run");
  }
  input.steerOutcome = undefined;
  let settlement: ReplyMessageInjectionAttempt["outcome"] | undefined;
  let admitted = false;
  steer.result = (async (): Promise<ChatSteerResult> => {
    const attempt = await steer.retry(target, () => {
      if (!admitted) {
        assertCurrent();
      }
    });
    if (!attempt) {
      return queued("unavailable");
    }
    if ("status" in attempt) {
      return queued(attempt.reason);
    }
    settlement = attempt.outcome;
    if (await attempt.acceptance) {
      admitted = true;
      return { status: "accepted" };
    }
    const outcome = await settlement;
    if (outcome.status === "failed") {
      throw outcome.error;
    }
    return outcome.status === "rejected"
      ? queued(queuedSteerRejectionReason(outcome))
      : { status: "accepted" };
  })().finally(() => {
    const clearResult = () => {
      steer.result = undefined;
    };
    if (settlement) {
      void settlement.then(clearResult, clearResult);
    } else {
      clearResult();
    }
  });
  return steer.result;
}

function resolvePendingSteerControl(input: SessionControllerInput) {
  const pending = input.steerNow;
  const queuedFollowup = input.phase === "waiting" && input.custody.enqueued === true;
  if (
    !pending ||
    input.abortSignal.aborted ||
    input.retirementRequested ||
    (!input.injection && !queuedFollowup)
  ) {
    return undefined;
  }
  const resolved = pending.target[replyMessageInjectionTargetOwner].resolve({});
  if (!("injection" in resolved)) {
    return undefined;
  }
  const control =
    input.steer?.timing === "after-tool"
      ? undefined
      : resolved.backend.messageInjectionV2?.steerNow;
  return { pending, control, queuedFollowup };
}

export function readSessionControllerSteerNow(
  input: SessionControllerInput,
): ReplySteerNowState | undefined {
  if (
    input.steer?.requestedAtSequence !== undefined &&
    (input.phase === "waiting" || input.phase === "injecting") &&
    !input.claim
  ) {
    return { status: "blocked", tools: [] };
  }
  const selected = resolvePendingSteerControl(input);
  if (
    (selected?.queuedFollowup && !selected.pending.retry) ||
    (!input.steerNow &&
      input.steer?.result &&
      input.injection?.accepted &&
      !input.retirementRequested &&
      !input.abortSignal.aborted)
  ) {
    return { status: "blocked", tools: [] };
  }
  return selected
    ? (selected.control?.read(selected.pending.queueIdentity, selected.queuedFollowup) ??
        (selected.control ? undefined : { status: "blocked", tools: [] }))
    : undefined;
}

export async function sendSessionControllerSteerNow(
  input: SessionControllerInput,
  assertCurrent: () => void = () => {},
): Promise<ReplySteerNowResult> {
  assertCurrent();
  const selected = resolvePendingSteerControl(input);
  if (!selected) {
    return { status: "settled", tools: [] };
  }
  input.sourceAdapter?.authority?.assertCurrent?.();
  const { pending, queuedFollowup } = selected;
  if (pending.result) {
    return pending.result;
  }
  const interrupt = (): ReplySteerNowResult => {
    assertCurrent();
    input.sourceAdapter?.authority?.assertCurrent?.();
    const current = resolvePendingSteerControl(input);
    if (!current) {
      return { status: "settled", tools: [] };
    }
    const result = current.control?.send(pending.queueIdentity) ?? {
      status: "unavailable" as const,
      tools: [],
    };
    if (result.status === "interrupted" || result.status === "idle") {
      pending.result = result;
    }
    return result;
  };
  if (queuedFollowup) {
    const state = selected.control?.read(pending.queueIdentity, true);
    if (state?.status === "blocked") {
      return { status: "blocked", tools: state.tools };
    }
    const retry = pending.retry;
    if (!state || !retry) {
      return { status: "unavailable", tools: [] };
    }
    const sending = (async (): Promise<ReplySteerNowResult> => {
      const attempt = await retry(assertCurrent);
      return attempt && (await attempt.acceptance)
        ? interrupt()
        : { status: "unavailable", tools: [] };
    })().finally(() => {
      if (pending.result === sending) {
        pending.result = undefined;
      }
    });
    pending.result = sending;
    return sending;
  }
  return interrupt();
}

export async function submitSessionControllerSteer(
  params: Omit<SessionControllerSteerParams, "target"> & {
    target?: ReplyMessageInjectionTarget;
    abortOnUnconfirmedTranscript?: false;
  },
): Promise<SessionControllerSteerResult> {
  const active = params.input.mailbox.owner.active;
  const target =
    params.target ?? captureReplyMessageInjectionTarget(active, params.options.childReport);
  if (!target) {
    return { status: "rejected", reason: active ? "injection_unavailable" : "no_active_run" };
  }
  const attempt = await beginSessionControllerSteer({ ...params, target });
  if (!attempt) {
    return { status: "rejected", reason: "admission_declined" };
  }
  const finalization = await finalizeReplyMessageInjectionAttempt({
    attempt,
    target,
    inboundAudio: params.options.inboundAudio,
  });
  const { targetRunId } = finalization;
  if (finalization.status === "rejected") {
    return finalization.outcome;
  }
  if (finalization.status === "indeterminate") {
    return {
      status: "indeterminate",
      targetRunId,
      errorMessage: finalization.outcome.errorMessage,
    };
  }
  return { status: "accepted", targetRunId, result: undefined };
}

export async function steerSessionControllerOperation(params: {
  operation: ReplyOperation | undefined;
  text: string;
  options: ReplyMessageInjectionOptions;
  abortOnUnconfirmedTranscript?: false;
}): Promise<SessionControllerSteerResult> {
  const { operation, ...steer } = params;
  const target = captureReplyMessageInjectionTarget(operation, steer.options.childReport);
  if (!operation || !target) {
    const live = operation && isCurrentSessionControllerOperation(operation) && !operation.result;
    return { status: "rejected", reason: live ? "injection_unavailable" : "no_active_run" };
  }
  const owner = getSessionControllerEntryForOperation(operation);
  const input = reserveSessionControllerSource(owner.id, {
    policy: { mode: "steer" },
    target: owner.target,
  });
  try {
    return await submitSessionControllerSteer({ ...steer, input, target });
  } finally {
    retireSessionControllerInput(input);
  }
}
