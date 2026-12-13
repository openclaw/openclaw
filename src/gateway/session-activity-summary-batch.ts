import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { projectPreservedCatalogMessageForDisplay } from "../chat/session-catalog-display.js";
import type {
  SessionActivitySummaryBatchInput,
  SessionActivitySummaryBatchResult,
} from "../config/sessions/activity-summary-source.types.js";
import { ACTIVITY_SUMMARY_FORMAT_REVISION } from "../config/sessions/activity-summary.js";
import {
  extractAssistantPhaseText,
  isAssistantTextContentBlockType,
} from "../shared/chat-message-content.js";
import { isTranscriptOnlyOpenClawAssistantMessage } from "../shared/transcript-only-openclaw-assistant.js";
import {
  createChatHistoryRecoveryProjection,
  projectChatDisplayMessages,
  projectRecoveredChatMessages,
  type ChatDisplayProjectionOptions,
} from "./chat-display-projection.core.js";
import { extractProjectedText } from "./chat-display-projection.helpers.js";
import {
  readChatHistoryMessageSeq,
  SILENT_CHAT_HISTORY_TAIL_SCAN_MAX_MESSAGES,
} from "./session-history-tail.js";
import { projectTranscriptEntryMessage } from "./session-transcript-entry-message.js";
import type { SubagentCoordinationDisplayResolver } from "./session-transcript-read.types.js";

type Batch = NonNullable<SessionActivitySummaryBatchResult>;
type Row = { event: unknown; seq: number };

export const ACTIVITY_SUMMARY_MAX_BYTES = 128 * 1024;

export function selectActivitySummaryBatch(params: {
  previous: SessionActivitySummaryBatchInput["previous"];
  snapshot: Batch["snapshot"];
  watermark: Batch["watermark"];
  isOnActivePath: (entryId: string) => boolean;
  subagentCoordination?: SubagentCoordinationDisplayResolver;
  messageById: (id: string) => Row | undefined;
  readPage: (
    start: number,
    count: number,
    includeEarlier?: boolean,
  ) => { events: Row[]; scannedMessages: number; hasOversizedMessages?: boolean };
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
  const covered = previous?.coveredMessages ?? 0;
  const earlierOmission =
    previous?.omittedContent &&
    (previous.formatRevision === ACTIVITY_SUMMARY_FORMAT_REVISION ||
      params.readPage(covered, 0, true).hasOversizedMessages);
  const readBatch = (start: number, end = snapshot.totalMessages) => {
    let size = Math.min(64, end - start);
    let page = params.readPage(start, size);
    while (size > 1 && page.events.length < page.scannedMessages) {
      size = Math.floor(size / 2);
      page = params.readPage(start, size);
    }
    return page;
  };
  const page = readBatch(covered);
  const notes: string[] = [];
  const display: ChatDisplayProjectionOptions = {
    includeCommentaryFallbacks: true,
    subagentCoordination: params.subagentCoordination,
    resolveCronJobName: () => undefined,
    maxChars: ACTIVITY_SUMMARY_MAX_BYTES,
  };
  const projectRow = ({ event, seq }: Row) => {
    const message = projectTranscriptEntryMessage(event, seq);
    if (isTranscriptOnlyOpenClawAssistantMessage(message)) {
      const mirror = asOptionalRecord(asOptionalRecord(message)?.openclawDeliveryMirror);
      const id = mirror?.sourceAssistantMessageId ?? asOptionalRecord(event)?.parentId;
      const source = typeof id === "string" ? params.messageById(id) : undefined;
      if (source && source.seq < seq) {
        const original = projectTranscriptEntryMessage(source.event, source.seq);
        const pair = projectChatDisplayMessages([original, message], display);
        if (!pair.some((entry) => readChatHistoryMessageSeq(entry) === seq)) {
          return [];
        }
      }
    }
    return projectPreservedCatalogMessageForDisplay(message);
  };
  const recovery = createChatHistoryRecoveryProjection(display);
  recovery.append(page.events.flatMap(projectRow));
  let next = covered + page.scannedMessages;
  const end = Math.min(snapshot.totalMessages, next + SILENT_CHAT_HISTORY_TAIL_SCAN_MAX_MESSAGES);
  let remaining = ACTIVITY_SUMMARY_MAX_BYTES;
  lookahead: while (recovery.pending && next < end) {
    const newer = readBatch(next, end);
    if (!newer.scannedMessages || newer.hasOversizedMessages) {
      break;
    }
    for (const row of newer.events) {
      remaining -= Buffer.byteLength(JSON.stringify(row.event));
      if (remaining < 0) {
        break lookahead;
      }
      recovery.append(projectRow(row));
      if (!recovery.pending) {
        break lookahead;
      }
    }
    next += newer.scannedMessages;
  }
  const lastSeq = page.events.at(-1)?.seq ?? 0;
  const current = recovery
    .result()
    .messages.filter((message) => (readChatHistoryMessageSeq(message) ?? Infinity) <= lastSeq);
  const visible = projectRecoveredChatMessages(current, display).messages;
  const answeredSequences = new Set(
    visible
      .filter(
        (message) =>
          message.role === "assistant" &&
          !message.openclawStreamFallback &&
          extractAssistantPhaseText(message),
      )
      .map(readChatHistoryMessageSeq),
  );
  for (const message of visible) {
    if (message.role !== "user" && message.role !== "assistant") {
      continue;
    }
    if (
      message.openclawStreamFallback &&
      answeredSequences.has(readChatHistoryMessageSeq(message))
    ) {
      continue;
    }
    const content = message.content ?? message.text;
    const cleaned = extractProjectedText(
      Array.isArray(content)
        ? content.filter((block) => isAssistantTextContentBlockType(asOptionalRecord(block)?.type))
        : content,
    )
      .replace(/\s+/gu, " ")
      .trim();
    if (!cleaned) {
      continue;
    }
    const excerpt =
      cleaned.length <= 800
        ? cleaned
        : `${sliceUtf16Safe(cleaned, 0, 395)} … ${sliceUtf16Safe(cleaned, -400)}`;
    notes.push(`${message.role}: ${excerpt}`);
  }
  return {
    previous,
    snapshot,
    watermark,
    covered,
    page: { ...page, events: page.events.map(({ event }) => ({ event })) },
    notes,
    omitted: earlierOmission === true || page.hasOversizedMessages === true,
  };
}
