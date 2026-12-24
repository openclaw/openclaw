import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import { projectAssistantTranscriptText } from "./transcript-assistant-delivery-read.js";

export function findSavedAssistantTranscriptReply(
  messages: readonly unknown[],
  runId: string,
): { id: string; text: string } | undefined {
  for (const message of messages.toReversed()) {
    if (readSessionTranscriptRunId(message) !== runId) {
      continue;
    }
    const id = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.id;
    const reply = projectAssistantTranscriptText(message, id);
    if (reply?.id) {
      return { id: reply.id, text: reply.text };
    }
  }
  return undefined;
}
