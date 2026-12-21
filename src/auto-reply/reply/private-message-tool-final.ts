import type { AgentRunTerminalReplySnapshot } from "../../agents/agent-run-terminal-reply.types.js";
import {
  isRequiredReplyExpectation,
  type ReplyExpectation,
} from "../../agents/reply-completion.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { SourceReplyDeliveryMode } from "../get-reply-options.types.js";

const privateFinalReplyLogger = createSubsystemLogger("source-reply/private-final");

type PrivateMessageToolFinalContext = {
  terminalReply?: AgentRunTerminalReplySnapshot;
  intentionalEmptyReply?: boolean;
  replyExpectation: ReplyExpectation;
  sourceReplyDeliveryMode: SourceReplyDeliveryMode | undefined;
  sendPolicyDenied: boolean;
  successfulSourceReplyDelivery: boolean;
  isRoomEvent: boolean;
};

export function isStrandedPrivateMessageToolFinal(params: PrivateMessageToolFinalContext): boolean {
  return Boolean(
    isRequiredReplyExpectation(params.replyExpectation) &&
    params.terminalReply &&
    params.terminalReply.disposition !== "silent" &&
    (params.replyExpectation === "result-required" || !params.intentionalEmptyReply) &&
    params.sourceReplyDeliveryMode === "message_tool_only" &&
    !params.isRoomEvent &&
    !params.sendPolicyDenied &&
    !params.successfulSourceReplyDelivery,
  );
}

export function warnPrivateMessageToolFinal(params: {
  sessionKey: string | undefined;
  channel: string | undefined;
  finalTextLength: number;
}): void {
  privateFinalReplyLogger.warn(
    "agent produced a private final reply without calling the configured delivery tool (message_tool_only); response kept private and not delivered to the source channel",
    {
      sessionKey: params.sessionKey,
      channel: params.channel,
      chars: params.finalTextLength,
    },
  );
}
