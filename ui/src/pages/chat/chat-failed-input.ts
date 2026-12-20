import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { CHAT_PENDING_INPUT_MESSAGE_PREFIX } from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import {
  nativeHistoryMessageSourceId,
  readChatThreadMessageIdentity,
} from "../../lib/chat/history-message-identity.ts";
import { prepareChatMessageRender } from "../../lib/chat/message-display.ts";
import { isRealUserInput } from "../../lib/chat/message-normalizer.ts";
import { readTranscriptSenderIdentity } from "../../lib/chat/sender-identity.ts";

export function resolveFailedInputText(
  messages: readonly unknown[],
  runId: string,
  userId: string,
): string | undefined {
  let found: string | undefined;
  for (const message of messages) {
    if (found && isRealUserInput(message)) {
      return undefined;
    }
    const identity = readChatThreadMessageIdentity(message);
    if (identity?.role !== "user" || (identity.runId !== runId && identity.sendId !== runId)) {
      continue;
    }
    const record = asNullableRecord(message);
    const meta = asNullableRecord(record?.["__openclaw"]);
    const sender = readTranscriptSenderIdentity(meta?.senderIdentity);
    const id = nativeHistoryMessageSourceId(message);
    const content = record?.content;
    const block =
      Array.isArray(content) && content.length === 1 ? asNullableRecord(content[0]) : null;
    const text =
      typeof content === "string" ? content : block?.type === "text" ? block.text : undefined;
    if (
      found ||
      !id ||
      id.startsWith(CHAT_PENDING_INPUT_MESSAGE_PREFIX) ||
      identity.runId !== runId ||
      identity.idempotencyKey !== `${runId}:user` ||
      identity.isImported ||
      !isRealUserInput(message) ||
      record?.excludeFromContext ||
      meta?.truncated ||
      record?.senderSession ||
      sender?.type !== "profile" ||
      sender.id !== userId ||
      typeof text !== "string" ||
      !text.trim() ||
      prepareChatMessageRender(message).displayMarkdown !== text
    ) {
      return undefined;
    }
    found = text;
  }
  return found;
}
