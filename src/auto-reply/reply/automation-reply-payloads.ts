import { hasOutboundReplyContent } from "openclaw/plugin-sdk/reply-payload";
import {
  isIntentionalEmptyReply,
  resolveClaimedReplyExpectation,
  resolveReplyCompletion,
  type ReplyDeliveryState,
  type ReplyExpectation,
} from "../../agents/reply-completion.js";
import { hasPendingAutomationContinuation } from "../../cron/automation-result.js";
import { isHostNoticePayload, isReplyPayloadTerminalContent } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import type { SettledAgentTurn } from "./agent-runner-execution.types.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";

export function resolveAutomationReplyState(
  execution: SettledAgentTurn,
  params: {
    opts?: InternalGetReplyOptions;
    terminalFailurePayload?: ReplyPayload;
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
  const intentionalEmptyReply =
    successfulTerminal && isIntentionalEmptyReply(result.meta, result.payloads);
  const pendingContinuation = hasPendingAutomationContinuation(result.meta);
  if (successfulTerminal && pendingContinuation) {
    opts?.onReplyPending?.();
  }
  const automationNoChange =
    successfulTerminal &&
    !pendingContinuation &&
    execution.automation?.result?.outcome === "no_change";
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
        return resolveReplyCompletion(
          claimed,
          delivery,
          intentionalEmptyReply ? "tool-batch" : undefined,
        );
      }
      return resolveReplyCompletion(
        claimed,
        authoredSilence || automationNoChange
          ? "silent"
          : pendingContinuation
            ? "pending"
            : "empty",
        intentionalEmptyReply ? "tool-batch" : undefined,
      );
    },
    successfulTerminal,
    intentionalEmptyReply,
    authoredSilence,
    pendingContinuation,
    automationNoChange,
    reasoningPayloadsEnabled,
  };
}

export function retainAutomationReasoningWithFinal(payloads: ReplyPayload[]): ReplyPayload[] {
  return !payloads.some((payload) => payload.isError) &&
    payloads.some(
      (payload) =>
        isReplyPayloadTerminalContent(payload) &&
        !isHostNoticePayload(payload) &&
        hasOutboundReplyContent(payload),
    )
    ? payloads
    : payloads.filter((payload) => payload.isReasoning !== true);
}
