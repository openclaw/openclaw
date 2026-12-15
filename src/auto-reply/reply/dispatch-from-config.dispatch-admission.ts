import {
  claimSessionControllerTask,
  releaseSessionControllerClaim,
} from "../../sessions/session-controller.mailbox.js";
import { isNativeCommandTurn, resolveCommandTurnContext } from "../command-turn-context.js";
import {
  isAcpForwardedCommand,
  shouldBypassAcpDispatchForCommand,
} from "./dispatch-acp-command-bypass.js";
import type { PrepareDispatchOperationReadyState } from "./dispatch-from-config.prepare-operation.js";
import { readReplySourceInput } from "./reply-source-binding.js";
import { resolveReplyTurnKind } from "./reply-turn-kind.js";

export async function resolveAcpQuestionTakeover(state: PrepareDispatchOperationReadyState) {
  const sessionKey = state.acpDispatchSessionKey;
  if (
    state.dispatchKind !== "acp" ||
    !state.allowInboundHandlers ||
    state.sendPolicyDenied ||
    !sessionKey ||
    !state.hookRunner?.hasHooks("reply_dispatch", { dispatchKind: "acp" })
  ) {
    return undefined;
  }
  const { tryAnswerBoundAcpQuestion } = await import("./acp-channel-question-input.js");
  const answer = await state.runWithDispatchLifecycleAdmission(() =>
    tryAnswerBoundAcpQuestion(state, sessionKey),
  );
  if (!answer) {
    return undefined;
  }
  return {
    payload: answer.error ? { text: answer.error, isError: true } : {},
    deliveryId: "acp-question-input",
    recordProcessed: () =>
      state.recordProcessed(answer.error ? "error" : "completed", { reason: answer.reason }),
  };
}

export async function acquireDispatchTurn(
  state: PrepareDispatchOperationReadyState,
  forwardsToAcp = false,
) {
  const phase = state.activeRunSafeCommandTurn ? "command_resolution" : "dispatch";
  const acquisition = await state.traceReplyPhase(`reply.admit_${phase}`, () =>
    state.ensureDispatchReplyOperation(phase, false, forwardsToAcp),
  );
  if (acquisition.status === "aborted") {
    return { status: "complete" as const, result: state.finishReplyOperationAbortedDispatch() };
  }
  if (acquisition.status === "busy") {
    return {
      status: "complete" as const,
      result: state.finishReplyOperationBusyDispatch({ dedupeDisposition: "release" }),
    };
  }
  return undefined;
}

export async function acquireAcpDispatchTurn(state: PrepareDispatchOperationReadyState) {
  const replyOptions = state.params.replyOptions;
  const input = readReplySourceInput(replyOptions);
  const isNative = isNativeCommandTurn(resolveCommandTurnContext(state.ctx));
  const forwardsToAcp = isNative
    ? !(await shouldBypassAcpDispatchForCommand(state.ctx, state.cfg))
    : await isAcpForwardedCommand(state.ctx, state.cfg);
  if (forwardsToAcp) {
    state.sourceReplyDeliveryRuntimeOptions.onSourceReplyDeliveryModeResolved?.("automatic");
  }
  const refusal = await acquireDispatchTurn(state, forwardsToAcp);
  if (
    refusal ||
    state.activeRunSafeCommandTurn ||
    (isNative && !forwardsToAcp) ||
    state.getDispatchReplyOperation() ||
    input?.phase !== "preparing"
  ) {
    return refusal;
  }
  try {
    await claimSessionControllerTask(input, () => {}, resolveReplyTurnKind(replyOptions));
  } catch {
    return { status: "complete" as const, result: state.finishReplyOperationAbortedDispatch() };
  }
  const claimedRefusal = await acquireDispatchTurn(state, forwardsToAcp);
  if (!state.getDispatchReplyOperation() && input.claim) {
    releaseSessionControllerClaim(input.claim);
  }
  return claimedRefusal;
}
