import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";

export function findSavedAssistantTranscriptReply(
  messages: readonly unknown[],
  runId: string,
  readVisibleText: (message: unknown) => string | undefined,
): { id: string; text: string } | undefined {
  for (const message of messages.toReversed()) {
    const entry = asOptionalRecord(message);
    if (entry?.role !== "assistant" || readSessionTranscriptRunId(entry) !== runId) {
      continue;
    }
    const id = asOptionalRecord(entry["__openclaw"])?.id;
    if (typeof id !== "string" || !id) {
      continue;
    }
    const text = readVisibleText(entry);
    if (text) {
      return { id, text };
    }
  }
  return undefined;
}
