import type { AgentRunTerminalReplySnapshot } from "../../agents/agent-run-terminal-reply.types.js";
import {
  isRequiredReplyExpectation,
  type ReplyExpectation,
} from "../../agents/reply-completion.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { SourceReplyDeliveryMode } from "../get-reply-options.types.js";

const privateFinalReplyLogger = createSubsystemLogger("source-reply/private-final");

type PrivateMessageToolFinalContext = {
  replyExpectation: ReplyExpectation;
  sourceReplyDeliveryMode: SourceReplyDeliveryMode | undefined;
  sendPolicyDenied: boolean;
  successfulSourceReplyDelivery: boolean;
  isRoomEvent: boolean;
  terminalReply?: AgentRunTerminalReplySnapshot;
};

/** A private terminal reply is stranded when no final source delivery was confirmed. */
export function isStrandedPrivateMessageToolFinal(params: PrivateMessageToolFinalContext): boolean {
  return Boolean(
    isRequiredReplyExpectation(params.replyExpectation) &&
    params.terminalReply &&
    params.terminalReply.disposition !== "silent" &&
    params.sourceReplyDeliveryMode === "message_tool_only" &&
    !params.isRoomEvent &&
    !params.sendPolicyDenied &&
    !params.successfulSourceReplyDelivery,
  );
}

/**
 * Emit metadata-only operator signal. The body is intentionally omitted:
 * `message_tool_only` keeps normal final text private by design.
 */
export function warnPrivateMessageToolFinal(params: {
  sessionKey: string | undefined;
  channel: string | undefined;
  finalTextLength: number;
}): void {
  privateFinalReplyLogger.warn(
    "agent produced a private final reply without confirmed final delivery to the source channel (message_tool_only)",
    {
      sessionKey: params.sessionKey,
      channel: params.channel,
      chars: params.finalTextLength,
    },
  );
}
