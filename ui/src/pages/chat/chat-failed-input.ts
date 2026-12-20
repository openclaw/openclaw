import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { CHAT_PENDING_INPUT_MESSAGE_PREFIX } from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import {
  nativeHistoryMessageSourceId,
  readChatThreadMessageIdentity,
} from "../../lib/chat/history-message-identity.ts";
import { prepareChatMessageRender } from "../../lib/chat/message-display.ts";
import { isRealUserInput, resolveMessageRole } from "../../lib/chat/message-normalizer.ts";
import { isVisibleChatHistoryMessage } from "../../lib/chat/message-visibility.ts";
import { readTranscriptSenderIdentity } from "../../lib/chat/sender-identity.ts";
import { assistantMessageCanOwnTurnActions } from "./chat-assistant-reply.ts";
import { transcriptRunId } from "./chat-thread-run-identity.ts";

function isAnswerForRun(message: Record<string, unknown>, runId: string): boolean {
  const mirror = asNullableRecord(message.openclawDeliveryMirror);
  if (mirror) {
    if (
      mirror.kind !== "message-tool-source-reply" ||
      mirror.final !== true ||
      mirror.sourceTurnId !== runId
    ) {
      return false;
    }
  } else if (transcriptRunId(message) !== runId) {
    return false;
  }
  const provenance = asNullableRecord(message.provenance);
  return (
    resolveMessageRole(message) === "assistant" &&
    message.display !== false &&
    message.endTurn !== false &&
    !message.openclawRunError &&
    provenance?.kind !== "internal_system" &&
    provenance?.kind !== "inter_session" &&
    asNullableRecord(message["__openclaw"])?.silentTurnActivity !== true &&
    (message.channel === undefined || message.channel === "final") &&
    isVisibleChatHistoryMessage(message) &&
    assistantMessageCanOwnTurnActions(message, !mirror)
  );
}

export function hasLaterAnswer(messages: readonly unknown[], runId: string): boolean {
  let answered = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = asNullableRecord(messages[i]);
    if (!message || isRealUserInput(message)) {
      break;
    }
    if (asNullableRecord(message.openclawRunError)?.runId === runId) {
      return answered;
    }
    answered ||= isAnswerForRun(message, runId);
  }
  return false;
}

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
