import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { extractStoredAssistantText } from "../../agents/tools/chat-history-text.js";
import type { agentCommandFromGatewayIngress } from "../../commands/agent.js";
import { matchRunInput } from "../../config/sessions/session-run-input-match.js";
import type { RpcSourceIdentity } from "../../sessions/session-controller.rpc-sources.js";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import { isAssistantResultEventForRun } from "../../sessions/transcript-visible-record.js";
import { isSilentAssistantTranscriptMessage } from "../../shared/chat-message-content.js";
import { readSessionMessagesAsync } from "../session-transcript-readers.js";

export async function readCommittedAgentReply(
  { agentId = "", sessionId, sessionKey, storePath = "" }: RpcSourceIdentity,
  runId: string,
): ReturnType<typeof agentCommandFromGatewayIngress> {
  const scope = { agentId, sessionId, sessionKey, storePath };
  let reply: ReturnType<typeof asOptionalRecord>;
  let turn: ReturnType<typeof matchRunInput>;
  for (const value of await readSessionMessagesAsync(scope, { mode: "full", reason: "resend" })) {
    const message = asOptionalRecord(value);
    const steered = asOptionalRecord(message?.["__openclaw"])?.steerTargetRunId != null;
    if (message?.role === "user" && !steered) {
      turn = matchRunInput(message, runId);
    } else if (turn && message?.role === "assistant") {
      turn.replyRunId ??= readSessionTranscriptRunId(message);
      const silent = reply?.stopReason === "stop" && isSilentAssistantTranscriptMessage(message);
      const isReply = isAssistantResultEventForRun({ message }, turn.replyRunId ?? "");
      reply = isReply && !silent ? message : reply;
    }
  }
  if (!reply || reply.stopReason === "error" || reply.stopReason === "aborted") {
    throw new Error(
      `Your message already arrived in ${sessionKey}, but its turn was interrupted before a reply was saved. It was not run again. To continue in that chat, run: openclaw agent --session-key "${sessionKey}" --message "Continue"`,
    );
  }
  const text = isSilentAssistantTranscriptMessage(reply)
    ? ""
    : extractStoredAssistantText(reply) || `The reply has no text. Open ${sessionKey} to see it.`;
  return { payloads: text ? [{ text, mediaUrl: null }] : [], meta: { durationMs: 0 } };
}
