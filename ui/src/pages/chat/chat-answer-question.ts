import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import { nativeHistoryMessagePosition } from "./chat-history-pagination.ts";
import { persistedMessageEntryId } from "./chat-thread-item-identity.ts";
import { isInterSessionMessage, readAutomationRun } from "./chat-turn-boundary.ts";
import { persistedSteerTargetRunId } from "./stream-causal-boundary.ts";

export function answerQuestionReference(answer: unknown) {
  const identity = readSessionMessageIdentity(answer);
  const record = asOptionalRecord(answer);
  if (
    identity?.role !== "assistant" ||
    !identity.id ||
    identity.isImported ||
    record?.stopReason === "aborted" ||
    record?.stopReason === "error" ||
    isInterSessionMessage(answer)
  ) {
    return null;
  }
  const reply = normalizeMessage(answer).replyTarget;
  if (reply?.kind === "id") {
    return { messageId: reply.id };
  }
  return identity.runId ? { runId: identity.runId } : null;
}

export function questionForAnswer(
  messages: readonly unknown[],
  answer: unknown,
): string | null | undefined {
  const reference = answerQuestionReference(answer);
  if (!reference) {
    return null;
  }
  const source = nativeHistoryMessagePosition(answer)?.source;
  let target: string | undefined;
  for (const message of messages) {
    if (message === answer) {
      break;
    }
    const user = readSessionMessageIdentity(message);
    if (
      user?.role !== "user" ||
      (reference.messageId ? user.id !== reference.messageId : user.runId !== reference.runId)
    ) {
      continue;
    }
    if (
      !user.id ||
      !persistedMessageEntryId(message) ||
      user.isImported ||
      nativeHistoryMessagePosition(message)?.source !== source ||
      isInterSessionMessage(message) ||
      readAutomationRun(message) ||
      (!reference.messageId && persistedSteerTargetRunId(message)) ||
      asOptionalRecord(message)?.display === false ||
      (target && target !== user.id)
    ) {
      return null;
    }
    target = user.id;
  }
  return target;
}
