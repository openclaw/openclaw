import { readAgentRunTerminalMessageId } from "../../agents/agent-run-terminal-message.js";
import { encodeCompletionMessageId } from "../../shared/web-push-completion.js";
import type { QueuedFollowupReplyBatch } from "../get-reply-options.types.js";

const completionIdentity = Symbol("openclaw.queuedReplyCompletionIdentity");
type Completion = QueuedFollowupReplyBatch["completion"];
type CompletionWithIdentity = Completion & { [completionIdentity]?: string };

export function bindQueuedReplyCompletionIdentity(
  completion: Extract<Completion, { kind: "completed" }>,
  receipt:
    | {
        assistantTranscriptIdempotencyKey?: string;
      }
    | undefined,
): Extract<Completion, { kind: "completed" }> {
  const messageId = encodeCompletionMessageId(
    receipt?.assistantTranscriptIdempotencyKey,
    readAgentRunTerminalMessageId(receipt),
  );
  return messageId ? Object.assign(completion, { [completionIdentity]: messageId }) : completion;
}

export function readQueuedReplyCompletionIdentity(completion: Completion): string | undefined {
  const internal: CompletionWithIdentity = completion;
  return completion.kind === "completed" ? internal[completionIdentity] : undefined;
}
