import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type {
  SessionActivitySummaryBatchInput,
  SessionActivitySummaryBatchResult,
} from "../config/sessions/activity-summary-source.types.js";
import {
  ACTIVITY_SUMMARY_FORMAT_REVISION,
  ACTIVITY_SUMMARY_TEXT_FORMAT_REVISION,
} from "../config/sessions/activity-summary.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";
import {
  extractAssistantPhaseText,
  extractAssistantTextForPhase,
  isSilentAssistantTranscriptMessage,
} from "../shared/chat-message-content.js";

type Batch = NonNullable<SessionActivitySummaryBatchResult>;

const RECAP_MESSAGE_LIMIT = 5;
export const ACTIVITY_SUMMARY_ROLES = ["user", "assistant"] as const;
export const ACTIVITY_SUMMARY_MAX_BYTES = 128 * 1024;

export function selectActivitySummaryBatch(params: {
  previous: SessionActivitySummaryBatchInput["previous"];
  snapshot: Batch["snapshot"];
  watermark: Batch["watermark"];
  isOnActivePath: (entryId: string) => boolean;
  hasOversizedMessages: () => boolean;
  messages: (start: number, end: number) => Iterable<unknown>;
}): Batch {
  const { snapshot, watermark } = params;
  let previous = params.previous;
  if (
    previous &&
    (previous.generation !== (snapshot.snapshot.generation ?? null) ||
      previous.coveredMessages > snapshot.totalMessages ||
      (previous.leafEntryId && !params.isOnActivePath(previous.leafEntryId)))
  ) {
    previous = undefined;
  }
  const { totalMessages } = snapshot;
  const notes: string[] = [];
  const refreshText = (previous?.formatRevision ?? 1) < ACTIVITY_SUMMARY_TEXT_FORMAT_REVISION;
  const keepOmission = () =>
    previous?.omittedContent === true &&
    (previous.formatRevision === ACTIVITY_SUMMARY_FORMAT_REVISION || params.hasOversizedMessages());
  if (previous?.coveredMessages === totalMessages && !refreshText) {
    return { previous, snapshot, watermark, notes, omitted: keepOmission() };
  }

  let omitted = false;
  const collect = (start: number, end: number) => {
    for (const event of params.messages(start, end)) {
      if (event === undefined) {
        omitted = true;
        continue;
      }
      const message = isRecord(event) ? event.message : undefined;
      if (
        !isRecord(message) ||
        message.display === false ||
        (message.role !== "user" && message.role !== "assistant")
      ) {
        continue;
      }
      if (message.role === "assistant" && isSilentAssistantTranscriptMessage(message)) {
        continue;
      }
      const text =
        message.role === "assistant"
          ? (extractAssistantPhaseText(message) ??
            extractAssistantTextForPhase(message, { phase: "commentary" }))
          : extractTextFromChatContent(message.content);
      const cleaned = (text ?? "").replace(/\s+/gu, " ").trim();
      if (!cleaned) {
        continue;
      }
      const excerpt =
        cleaned.length <= 800
          ? cleaned
          : `${sliceUtf16Safe(cleaned, 0, 395)} … ${sliceUtf16Safe(cleaned, -400)}`;
      notes.push(`${message.role}: ${excerpt}`);
      if (notes.length === RECAP_MESSAGE_LIMIT) {
        break;
      }
    }
  };
  const covered = previous && !refreshText ? previous.coveredMessages : 0;
  collect(covered, totalMessages);
  if (covered > 0 && notes.length > 0 && notes.length < RECAP_MESSAGE_LIMIT) {
    collect(0, covered);
  }
  return {
    previous,
    snapshot,
    watermark,
    notes: notes.toReversed(),
    omitted: omitted || (notes.length === 0 && !refreshText && keepOmission()),
  };
}
