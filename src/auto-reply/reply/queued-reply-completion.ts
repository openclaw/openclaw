import {
  bindAgentRunTerminalMessageId,
  readAgentRunTerminalMessageId,
} from "../../agents/agent-run-terminal-message.js";
import { encodeCompletionMessageId } from "../../shared/web-push-completion.js";
import type { QueuedFollowupReplyBatch } from "../get-reply-options.types.js";

type Completion = QueuedFollowupReplyBatch["completion"];
type Completed = Extract<Completion, { kind: "completed" }>;

export function bindQueuedReplyCompletionIdentity(
  completion: Completed,
  receipt:
    | {
        assistantTranscriptIdempotencyKey?: string;
      }
    | undefined,
): Completed {
  const messageId = encodeCompletionMessageId(
    receipt?.assistantTranscriptIdempotencyKey,
    readAgentRunTerminalMessageId(receipt),
  );
  return bindAgentRunTerminalMessageId(completion, messageId);
}

export function readQueuedReplyCompletionIdentity(completion: Completion): string | undefined {
  return completion.kind === "completed" ? readAgentRunTerminalMessageId(completion) : undefined;
}
