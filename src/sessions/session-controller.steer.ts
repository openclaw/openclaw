import type { ChatSteerResult } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { bindWorkerToolPreparation } from "../agents/harness/host-private-capabilities.js";
import {
  admitFollowupRunLifecycle,
  completeFollowupRunLifecycle,
} from "../auto-reply/reply/queue/lifecycle.js";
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
  notifySessionControllerInputSteering,
  retireSessionControllerInput,
  shouldQueueChatSend,
  updateSessionControllerSourcePolicy,
} from "./session-controller.mailbox-source.js";
import { reserveSessionControllerSource } from "./session-controller.mailbox.js";
import {
  beginReplyMessageInjectionTarget,
  captureReplyMessageInjectionTarget,
  finalizeReplyMessageInjectionAttempt,
} from "./session-controller.message-injection.js";
import {
  getAttachedBackend,
  getAttachedBackendAttachment,
  getSessionControllerEntryForOperation,
  isCurrentSessionControllerOperation,
} from "./session-controller.state.js";
import { captureSessionControllerStop, stopSession } from "./session-controller.stop.js";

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
        const withdrawn = outcome.status === "rejected" && input.injection?.accepted;
        await finish(outcome.status === "accepted" || outcome.status === "indeterminate");
        if (withdrawn && input.phase === "waiting" && input.custody.enqueued && !input.claim) {
          const active = input.mailbox.owner.active;
          if (
            active &&
            getAttachedBackendAttachment(active) ===
              params.target[replyMessageInjectionTargetOwner].admissionIdentity
          ) {
            promoteQueuedSteer(input, active, () =>
              input.sourceAdapter?.authority?.assertCurrent?.(),
            );
          }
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
  });
  if (!(await injection.admit())) {
    return undefined;
  }
  const queueIdentity = params.options.queueIdentity ?? params.input.instance.id;
  let attempt: ReplyMessageInjectionAttempt;
  try {
    const assertInputCurrent = () => {
      params.input.abortSignal.throwIfAborted();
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
      ...(!params.retryWithdrawnSteer && shouldQueueChatSend(params.input)
        ? { questionOnly: true }
        : {}),
      queueIdentity,
      get toolAuthorityOverlay() {
        return params.options.toolAuthorityOverlay;
      },
      get userTurnTranscriptRecorder() {
        return params.options.userTurnTranscriptRecorder;
      },
      abortSignal: params.options.abortSignal
        ? AbortSignal.any([params.input.abortSignal, params.options.abortSignal])
        : params.input.abortSignal,
      toolAuthorityPreparation: {
        ...prepared,
        authorityKind:
          preparation?.authorityKind ?? (params.options.assertCurrent ? "source-bound" : "run"),
        ...(preparation?.prepareMessage ? { prepareMessage: preparation.prepareMessage } : {}),
      },
    });
  } catch (error) {
    injection.finish(false);
    throw error;
  }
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

function promoteQueuedSteer(
  input: SessionControllerInput,
  active: ReplyOperation | undefined,
  assertCurrent: () => void,
): ChatSteerResult {
  if (
    input.abortSignal.aborted ||
    input.retirementRequested ||
    input.claim ||
    input.phase !== "waiting" ||
    input.mailbox.owner.active !== active
  ) {
    return { status: "settled" };
  }
  assertCurrent();
  if (input.source?.operatorAuthority?.participationCeiling !== undefined) {
    input.steerOutcome = { status: "queued", reason: "incompatible" };
    notifySessionControllerInputSteering(input);
    return input.steerOutcome;
  }
  updateSessionControllerSourcePolicy(input, { ...input.policy, mode: "interrupt" });
  input.steerOutcome = undefined;
  if (active) {
    interruptForSteer(input, active, assertCurrent);
  }
  input.mailbox.wake();
  return { status: "accepted" };
}

export function captureInterruptibleSteerTarget(input: SessionControllerInput) {
  const active = input.mailbox.owner.active;
  const injection = active && getAttachedBackend(active)?.messageInjectionV2;
  const inTurn = input.custody.enqueued && injection?.queuedSteer === "in-turn";
  const control = inTurn ? undefined : injection?.steerNow;
  if (!inTurn && control?.read(input.instance.id, true)?.status !== "available") {
    return undefined;
  }
  const target = captureReplyMessageInjectionTarget(active);
  return target ? { control, target } : undefined;
}

export async function sendSessionControllerSteer(
  input: SessionControllerInput,
  assertCurrent: () => void,
): Promise<ChatSteerResult> {
  assertCurrent();
  if (input.abortSignal.aborted || input.retirementRequested || input.claim) {
    return { status: "settled" };
  }
  const steer = input.steer;
  if (steer?.result) {
    return steer.result;
  }
  if (input.injection) {
    if (input.injection.accepted) {
      await sendSessionControllerSteerNow(input, assertCurrent);
      return { status: "accepted" };
    }
    return { status: "queued", reason: "busy" };
  }
  if (input.phase !== "waiting" || !input.custody.enqueued || input.withdrawalHolds) {
    return { status: "queued", reason: "busy" };
  }
  const active = input.mailbox.owner.active;
  const promote = () => promoteQueuedSteer(input, active, assertCurrent);
  const selected = steer && captureInterruptibleSteerTarget(input);
  if (!steer || !selected) {
    return promote();
  }
  const { control, target } = selected;
  input.steerOutcome = undefined;
  let settlement: ReplyMessageInjectionAttempt["outcome"] | undefined;
  let admitted = false;
  steer.result = (async (): Promise<ChatSteerResult> => {
    const attempt = await steer.retry(target, () => {
      if (!admitted) {
        assertCurrent();
      }
    });
    if (!attempt || "status" in attempt) {
      return promote();
    }
    settlement = attempt.outcome;
    if (await attempt.acceptance) {
      admitted = true;
      if (
        control &&
        active &&
        input.mailbox.owner.active === active &&
        getAttachedBackend(active)?.messageInjectionV2?.steerNow === control
      ) {
        assertCurrent();
        const result = await control.send(input.instance.id);
        if (
          result.status !== "interrupted" &&
          result.status !== "settled" &&
          input.mailbox.owner.active === active &&
          getAttachedBackend(active)?.messageInjectionV2?.steerNow === control
        ) {
          interruptForSteer(input, active, assertCurrent);
        }
      }
      return { status: "accepted" };
    }
    const outcome = await settlement;
    if (outcome.status === "failed") {
      throw outcome.error;
    }
    return outcome.status === "rejected" ? promote() : { status: "accepted" };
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

function interruptForSteer(
  input: SessionControllerInput,
  operation: ReplyOperation,
  assertCurrent: () => void,
): boolean {
  const stopped = stopSession({
    source: "interrupt",
    capture: captureSessionControllerStop({ operations: [operation] }),
    assertCurrent,
  }).aborted;
  if (stopped && input.injection?.accepted) {
    input.mailbox.priority = input;
  }
  return stopped;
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
  const control = resolved.backend.messageInjectionV2?.steerNow;
  return control || queuedFollowup ? { pending, control, queuedFollowup } : undefined;
}

export function readSessionControllerSteerNow(
  input: SessionControllerInput,
): ReplySteerNowState | undefined {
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
  if (!selected) {
    return undefined;
  }
  const state = selected.control?.read(selected.pending.queueIdentity, selected.queuedFollowup);
  if (selected.control && !state) {
    return undefined;
  }
  return {
    status:
      selected.pending.retry || input.steer?.timing === "after-tool"
        ? "available"
        : (state?.status ?? "blocked"),
    tools: state?.tools ?? [],
  };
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
  const interrupt = (
    queuedTools?: string[],
  ): ReplySteerNowResult | Promise<ReplySteerNowResult> => {
    assertCurrent();
    input.sourceAdapter?.authority?.assertCurrent?.();
    const current = resolvePendingSteerControl(input);
    const active = input.mailbox.owner.active;
    if (!active || current?.pending !== pending) {
      return { status: "settled", tools: [] };
    }
    const result = queuedTools ? undefined : current.control?.send(pending.queueIdentity);
    if (result instanceof Promise) {
      pending.result = result.then((outcome) =>
        outcome.status === "blocked" ? interrupt(outcome.tools) : outcome,
      );
      return pending.result;
    }
    if (result?.status === "settled") {
      return result;
    }
    const tools = result?.tools ?? queuedTools ?? [];
    if (result?.status !== "interrupted") {
      const stopped =
        current.queuedFollowup && !input.injection
          ? promoteQueuedSteer(input, active, assertCurrent).status === "accepted"
          : interruptForSteer(input, active, assertCurrent);
      if (!stopped) {
        return { status: "settled", tools: [] };
      }
    }
    pending.result = { status: "interrupted", tools };
    return pending.result;
  };
  if (queuedFollowup) {
    const state = selected.control?.read(pending.queueIdentity, true);
    const retry = pending.retry;
    if (state?.status !== "available" || !retry) {
      return interrupt(state?.tools ?? []);
    }
    const sending = (async (): Promise<ReplySteerNowResult> => {
      const attempt = await retry(assertCurrent);
      return attempt && (await attempt.acceptance) ? interrupt() : interrupt([]);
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
