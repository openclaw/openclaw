import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";

export function readAssistantConsultReply(message: unknown, runId: string) {
  const entry = asOptionalRecord(message);
  if (entry?.role !== "assistant" || readSessionTranscriptRunId(entry) !== runId) {
    return undefined;
  }
  // Mirrored progress can have the same run ID and stop reason as the answer.
  const metadata = asOptionalRecord(entry["__openclaw"]);
  if (metadata?.mirrorOrigin !== undefined && metadata.runTerminal !== true) {
    return undefined;
  }
  return { entry, metadata };
}

export function findSavedAssistantTranscriptReply(
  messages: readonly unknown[],
  runId: string,
  answer: { messageId: string } | { text: string },
  readVisibleText: (message: unknown) => string | undefined,
): { id: string; text: string } | undefined {
  for (const message of messages.toReversed()) {
    const reply = readAssistantConsultReply(message, runId);
    if (!reply) {
      continue;
    }
    const { entry, metadata } = reply;
    const id = metadata?.id;
    if (typeof id !== "string" || !id) {
      continue;
    }
    if ("messageId" in answer && id !== answer.messageId) {
      continue;
    }
    const text = readVisibleText(entry);
    if (
      text &&
      (!("text" in answer) || metadata?.runTerminal === true || text.trim() === answer.text.trim())
    ) {
      return { id, text };
    }
  }
  return undefined;
}
