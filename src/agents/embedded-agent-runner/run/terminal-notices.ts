import { type ReplyPayload, setReplyPayloadMetadata } from "../../../auto-reply/reply-payload.js";
import type { AssistantHistoryMessage } from "../../../llm/types.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../../utils/message-channel-constants.js";
import { CUT_OFF_SUMMARY_NOTICE_TEXT } from "../../reply-completion.js";
import { hasAttemptTerminalState, type TerminalAttemptState } from "./attempt-terminal-evidence.js";
import { resolveFinalAssistantVisibleText } from "./helpers.js";
import { TRUNCATED_REPLY_NOTICE_TEXT } from "./incomplete-turn-resolution.js";

/**
 * Label only partial assistant prose: terminal tool output already completes
 * the reply, and a silent result must not gain a visible notice.
 */
export function isTruncatedPartialReply(params: {
  stopReason: string | undefined;
  attempt: TerminalAttemptState & { assistantTexts: readonly string[] };
  attemptAssistant: AssistantHistoryMessage | undefined;
}): boolean {
  return (
    params.stopReason === "length" &&
    !hasAttemptTerminalState(params.attempt) &&
    (params.attempt.assistantTexts.some((text) => text.trim().length > 0) ||
      resolveFinalAssistantVisibleText(params.attemptAssistant) !== undefined)
  );
}

type ReplyNoticeRunParams = {
  runId: string;
  sessionKey?: string;
  messageChannel?: string;
  messageProvider?: string;
};

function createMirroredReplyNotice(
  runParams: ReplyNoticeRunParams,
  text: string,
  kind: string,
): ReplyPayload {
  return setReplyPayloadMetadata(
    { text },
    {
      hostNotice: true,
      sourceReplyTranscriptMirror:
        (runParams.messageChannel ?? runParams.messageProvider) === INTERNAL_MESSAGE_CHANNEL &&
        runParams.sessionKey
          ? {
              sessionKey: runParams.sessionKey,
              text,
              idempotencyKey: `${runParams.runId}:${kind}`,
            }
          : undefined,
    },
  );
}

/** Host notice after a reply cut off at the output limit, mirrored once into internal chats. */
export function createTruncatedReplyNotice(runParams: ReplyNoticeRunParams): ReplyPayload {
  return createMirroredReplyNotice(runParams, TRUNCATED_REPLY_NOTICE_TEXT, "truncated-reply");
}

export function createPermissionDenialNotice(
  runParams: ReplyNoticeRunParams,
  { agentLabel }: { agentLabel: string },
): ReplyPayload {
  return setReplyPayloadMetadata(
    createMirroredReplyNotice(
      runParams,
      `${agentLabel} was not given permission for a tool it asked to use, so part of this request may not be done. Ask for another way to do it, or change what this chat is allowed to do.`,
      "permission-denied",
    ),
    { permissionDenialNotice: true },
  );
}

/** Host notice after a tool-free summary of a turn cut off at the output limit. */
export function createCutOffSummaryNotice(): ReplyPayload {
  return setReplyPayloadMetadata({ text: CUT_OFF_SUMMARY_NOTICE_TEXT }, { hostNotice: true });
}
