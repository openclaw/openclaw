import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";

export function findSavedAssistantTranscriptReply(
  messages: readonly unknown[],
  runId: string,
  answer: { messageId: string } | { text: string },
  readVisibleText: (message: unknown) => string | undefined,
): { id: string; text: string } | undefined {
  for (const message of messages.toReversed()) {
    const entry = asOptionalRecord(message);
    if (entry?.role !== "assistant" || readSessionTranscriptRunId(entry) !== runId) {
      continue;
    }
    const metadata = asOptionalRecord(entry["__openclaw"]);
    const id = metadata?.id;
    if (typeof id !== "string" || !id) {
      continue;
    }
    // Mirrored progress can have the same run ID and stop reason as the answer.
    if (metadata?.mirrorOrigin !== undefined && metadata.runTerminal !== true) {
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
