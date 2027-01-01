import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { ACP_OUTPUT_LIMIT_NOTICE_TEXT } from "../../agents/reply-completion.js";
import { extractStoredAssistantText } from "../../agents/tools/chat-history-text.js";
import { recordAgentRunTerminalOutcome } from "../../channels/turn/agent-run-terminal-outcome.js";
import type { agentCommandFromGatewayIngress } from "../../commands/agent.js";
import { matchRunInput } from "../../config/sessions/session-run-input-match.js";
import type { RpcSourceIdentity } from "../../sessions/session-controller.rpc-sources.js";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import { isAssistantResultEventForRun } from "../../sessions/transcript-visible-record.js";
import { isSilentAssistantTranscriptMessage } from "../../shared/chat-message-content.js";
import { isStoppedPartialMessage } from "../../shared/transcript-only-openclaw-assistant.js";
import { hasAssistantDisplayableNonTextContent } from "../chat-display-projection.helpers.js";
import { readChatHistoryMessageId } from "../session-history-tail.js";
import { readSessionMessagesAroundIdWithStatsAsync } from "../session-transcript-readers.js";

const REPLY_PAGE_MESSAGES = 100;
const REPLY_MAX_PAGES = 20;

export async function readCommittedAgentReply(
  { agentId = "", sessionId, sessionKey, storePath = "" }: RpcSourceIdentity,
  runId: string,
  messageId: string,
): ReturnType<typeof agentCommandFromGatewayIngress> {
  const scope = { agentId, sessionId, sessionKey, storePath };
  let reply: ReturnType<typeof asOptionalRecord>;
  let turn: ReturnType<typeof matchRunInput>;
  let anchor: string | undefined = messageId;
  let chatEnded = false;
  const hasReply = () => reply && reply.stopReason !== "error" && reply.stopReason !== "aborted";
  for (let pages = 0; anchor && (turn || !hasReply()) && pages < REPLY_MAX_PAGES; pages++) {
    const page = await readSessionMessagesAroundIdWithStatsAsync(scope, {
      messageId: anchor,
      direction: "newer",
      excludeAnchor: pages > 0,
      maxMessages: REPLY_PAGE_MESSAGES,
    });
    for (const value of page.messages) {
      const message = asOptionalRecord(value);
      const steered = asOptionalRecord(message?.["__openclaw"])?.steerTargetRunId != null;
      if (message?.role === "user" && !steered) {
        turn = matchRunInput(message, runId);
      } else if (turn && message?.role === "assistant") {
        turn.replyRunId ??= readSessionTranscriptRunId(message);
        const silent = reply?.stopReason === "stop" && isSilentAssistantTranscriptMessage(message);
        const isReply = isAssistantResultEventForRun({ message }, turn.replyRunId ?? "");
        reply = isReply && !silent && !isStoppedPartialMessage(message) ? message : reply;
      }
    }
    chatEnded = page.found && page.offset === 0;
    anchor = chatEnded ? undefined : readChatHistoryMessageId(page.messages.at(-1));
  }
  if (!reply || !hasReply()) {
    throw new Error(
      chatEnded
        ? `Your message already arrived in ${sessionKey}, but its turn was interrupted before a reply was saved. It was not run again. To continue in that chat, run: openclaw agent --session-key "${sessionKey}" --message "Continue"`
        : `Your message already arrived in ${sessionKey} and was not run again. Open that chat to see the reply.`,
    );
  }
  const attachment = hasAssistantDisplayableNonTextContent(reply)
    ? `\n\nThe reply also has an attachment. Open ${sessionKey} to see it.`
    : "";
  const saved = extractStoredAssistantText(reply);
  const text = saved ? saved + attachment : `The reply has no text. Open ${sessionKey} to see it.`;
  const payloads = isSilentAssistantTranscriptMessage(reply) ? [] : [{ text, mediaUrl: null }];
  const cutoff =
    reply.stopReason === "length" && reply.errorMessage === ACP_OUTPUT_LIMIT_NOTICE_TEXT;
  const result = {
    payloads,
    meta: { durationMs: 0, ...(cutoff ? { stopReason: "max_tokens" } : {}) },
  };
  return cutoff
    ? recordAgentRunTerminalOutcome(result, "failed", ACP_OUTPUT_LIMIT_NOTICE_TEXT)
    : result;
}
