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

export const UNVERIFIED_TEXT_TOOL_CALL_NOTICE_TEXT =
  "Note: No tool ran for the tool-call text above. If you wanted OpenClaw to run the tool, ask again or use a model with native tool calling.";

function createInternalHostNotice(
  runParams: {
    runId: string;
    sessionKey?: string;
    messageChannel?: string;
    messageProvider?: string;
  },
  text: string,
  idempotencySuffix: string,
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
              idempotencyKey: `${runParams.runId}:${idempotencySuffix}`,
            }
          : undefined,
    },
  );
}

/** Host notice after a reply cut off at the output limit, mirrored once into internal chats. */
export function createTruncatedReplyNotice(runParams: {
  runId: string;
  sessionKey?: string;
  messageChannel?: string;
  messageProvider?: string;
}): ReplyPayload {
  return createInternalHostNotice(runParams, TRUNCATED_REPLY_NOTICE_TEXT, "truncated-reply");
}

/** Informational host notice when printed tool-call intent could not be confirmed. */
export function createUnverifiedTextToolCallNotice(runParams: {
  runId: string;
  sessionKey?: string;
  messageChannel?: string;
  messageProvider?: string;
}): ReplyPayload {
  return createInternalHostNotice(
    runParams,
    UNVERIFIED_TEXT_TOOL_CALL_NOTICE_TEXT,
    "text-tool-call-notice",
  );
}

/** Host notice after a tool-free summary of a turn cut off at the output limit. */
export function createCutOffSummaryNotice(): ReplyPayload {
  return setReplyPayloadMetadata({ text: CUT_OFF_SUMMARY_NOTICE_TEXT }, { hostNotice: true });
}
