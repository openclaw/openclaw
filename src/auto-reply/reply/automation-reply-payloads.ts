import { hasOutboundReplyContent } from "openclaw/plugin-sdk/reply-payload";
import { resolveExplicitFinalSourceReplyDeliveryEvidence } from "../../agents/embedded-agent-runner/delivery-evidence.js";
import {
  resolveClaimedReplyExpectation,
  resolveReplyCompletion,
  type ReplyCompletion,
  type ReplyDeliveryState,
  type ReplyExpectation,
} from "../../agents/reply-completion.js";
import { hasPendingAutomationContinuation } from "../../cron/automation-result.js";
import { owesJoinedChannelReply } from "../../sessions/reply-operation-steered-input.js";
import {
  getReplyPayloadMetadata,
  isHostNoticePayload,
  isReplyPayloadTerminalContent,
} from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import type { SettledAgentTurn } from "./agent-runner-execution.types.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";

export function resolveAutomationReplyState(
  execution: SettledAgentTurn,
  params: {
    opts?: InternalGetReplyOptions;
    terminalFailurePayload?: ReplyPayload;
    replyOperation?: object;
  } = {},
) {
  const { opts, terminalFailurePayload = execution.terminalFailurePayload } = params;
  const result = execution.result;
  const blocked =
    result.meta?.error?.kind === "hook_block" || result.didSendDeterministicApprovalPrompt === true;
  const successfulTerminal =
    execution.status === "ok" &&
    !blocked &&
    !result.meta?.error &&
    result.meta?.aborted !== true &&
    !terminalFailurePayload;
  const authoredSilence =
    successfulTerminal && result.meta?.terminalReply?.disposition === "silent";
  const pendingContinuation = hasPendingAutomationContinuation(result.meta);
  if (successfulTerminal && pendingContinuation) {
    opts?.onReplyPending?.();
  }
  const quietAutomation =
    successfulTerminal &&
    !pendingContinuation &&
    execution.automation?.result?.outcome === "no_change";
  const joinedAnswerOnly = quietAutomation && owesJoinedChannelReply(params.replyOperation);
  const automationNoChange = quietAutomation && !joinedAnswerOnly;
  const reasoningPayloadsEnabled = execution.automation
    ? execution.automation.includeReasoning &&
      successfulTerminal &&
      !pendingContinuation &&
      !authoredSilence &&
      !automationNoChange
    : opts?.reasoningPayloadsEnabled === true;
  return {
    resolveCompletion: (expectation: ReplyExpectation, delivery: ReplyDeliveryState) => {
      const claimed = resolveClaimedReplyExpectation(expectation, result.meta);
      if (blocked) {
        return resolveReplyCompletion(claimed, "blocked");
      }
      if (delivery !== "missing" && (!authoredSilence || expectation === "result-required")) {
        return resolveReplyCompletion(claimed, delivery);
      }
      return resolveReplyCompletion(
        claimed,
        authoredSilence || automationNoChange
          ? "silent"
          : pendingContinuation
            ? "pending"
            : "empty",
      );
    },
    successfulTerminal,
    authoredSilence,
    pendingContinuation,
    automationNoChange,
    joinedAnswerOnly,
    reasoningPayloadsEnabled,
  };
}

export function retainAutomationReasoningWithFinal(
  payloads: ReplyPayload[],
  reasoningForJobOnly: boolean | undefined,
  replyOperation: object | undefined,
): ReplyPayload[] {
  const hasFinal =
    !payloads.some((payload) => payload.isError) &&
    payloads.some(
      (payload) =>
        isReplyPayloadTerminalContent(payload) &&
        !isHostNoticePayload(payload) &&
        hasOutboundReplyContent(payload),
    );
  const beforeJoinOnly = reasoningForJobOnly && owesJoinedChannelReply(replyOperation);
  return payloads.filter(
    (payload) =>
      payload.isReasoning !== true ||
      (hasFinal && (!beforeJoinOnly || getReplyPayloadMetadata(payload)?.beforeFirstInput)),
  );
}

/** Call only after route and content dedupe confirms an already delivered final. */
export function canCompleteMessagingToolDuplicate(params: {
  result: SettledAgentTurn["result"];
  completion: ReplyCompletion;
  successfulTerminal: boolean;
  pendingContinuation: boolean;
  sourceReplyDeliveryMode: InternalGetReplyOptions["sourceReplyDeliveryMode"];
  steeredInputUnanswered: boolean;
}): boolean {
  const { result, completion, successfulTerminal, pendingContinuation, sourceReplyDeliveryMode } =
    params;
  if (
    params.steeredInputUnanswered ||
    ["blocked", "pending", "silent"].includes(completion.outcome)
  ) {
    return false;
  }
  // A successful automatic final can confirm an earlier send. "missing" means
  // the runtime has not observed a terminal reply; it does not retain custody.
  const canConfirmEarlierSend =
    successfulTerminal && !pendingContinuation && sourceReplyDeliveryMode !== "message_tool_only";
  return (
    (result.sourceReplyDeliveryState === undefined ||
      (result.sourceReplyDeliveryState === "missing" && canConfirmEarlierSend)) &&
    (resolveExplicitFinalSourceReplyDeliveryEvidence(result) === undefined || canConfirmEarlierSend)
  );
}
