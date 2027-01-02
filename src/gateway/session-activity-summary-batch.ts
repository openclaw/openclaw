import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { projectPreservedCatalogMessageForDisplay } from "../chat/session-catalog-display.js";
import type {
  SessionActivitySummaryBatchInput,
  SessionActivitySummaryBatchResult,
} from "../config/sessions/activity-summary-source.types.js";
import { ACTIVITY_SUMMARY_FORMAT_REVISION } from "../config/sessions/activity-summary.js";
import {
  transcriptRewritePreservesCoveredPrefix,
  type TranscriptRewriteHop,
} from "../config/sessions/session-transcript-rewrite-continuity.js";
import { projectAssistantDisplayContent } from "../shared/assistant-display-content.js";
import {
  extractAssistantTextForPhase,
  isAssistantTextContentBlockType,
  readAssistantTextBlocksForPhase,
} from "../shared/chat-message-content.js";
import { isTranscriptOnlyOpenClawAssistantMessage } from "../shared/transcript-only-openclaw-assistant.js";
import { sanitizeAssistantPhasedContentBlocks } from "./chat-display-projection.commentary.js";
import {
  createChatHistoryRecoveryProjection,
  projectChatDisplayMessages,
  projectRecoveredChatMessages,
  type ChatDisplayProjectionOptions,
} from "./chat-display-projection.core.js";
import {
  asRoleContentMessage,
  extractProjectedText,
  isDisplayHeartbeatAcknowledgement,
} from "./chat-display-projection.helpers.js";
import {
  readChatHistoryMessageSeq,
  SILENT_CHAT_HISTORY_TAIL_SCAN_MAX_MESSAGES,
} from "./session-history-tail.js";
import { projectTranscriptEntryMessage } from "./session-transcript-entry-message.js";
import type { SubagentCoordinationDisplayResolver } from "./session-transcript-read.types.js";

type Batch = NonNullable<SessionActivitySummaryBatchResult>;
type Row = { event: unknown; seq: number; eventSeq?: number; rawSeq?: number };

function rowRawSeq(row: Row | undefined): number | undefined {
  const seq = row?.eventSeq ?? row?.rawSeq;
  return typeof seq === "number" && Number.isSafeInteger(seq) ? seq : undefined;
}

export const ACTIVITY_SUMMARY_MAX_BYTES = 128 * 1024;

function activityMessage({ event, seq }: Row): Record<string, unknown> | undefined {
  const entry = asOptionalRecord(projectTranscriptEntryMessage(event, seq));
  const message = entry && projectAssistantDisplayContent(entry);
  return message?.role === "assistant" &&
    Array.isArray(message.content) &&
    extractAssistantTextForPhase(message, { phase: "final_answer" })
    ? { ...message, content: sanitizeAssistantPhasedContentBlocks(message.content) }
    : message;
}

function activityTextBlocks(content: unknown[]) {
  return content.filter((block) => isAssistantTextContentBlockType(asOptionalRecord(block)?.type));
}

function standaloneProgress(message: Record<string, unknown>) {
  if (message.role !== "assistant" || !Array.isArray(message.content)) {
    return message;
  }
  const progress = readAssistantTextBlocksForPhase(message, "commentary");
  return progress.length && progress.length === activityTextBlocks(message.content).length
    ? { ...message, phase: undefined, content: progress.map(({ text }) => text).join("\n") }
    : message;
}

function activityText(message: Record<string, unknown>) {
  const content = message.content ?? message.text;
  return extractProjectedText(Array.isArray(content) ? activityTextBlocks(content) : content)
    .replace(/\s+/gu, " ")
    .trim();
}

export function selectActivitySummaryBatch(params: {
  previous: SessionActivitySummaryBatchInput["previous"];
  snapshot: Batch["snapshot"];
  watermark: Batch["watermark"];
  rewriteHops?: readonly TranscriptRewriteHop[];
  rawSeqAt?: (messageIndex: number) => number | undefined;
  isOnActivePath: (entryId: string) => boolean;
  subagentCoordination?: SubagentCoordinationDisplayResolver;
  messageById: (id: string) => Row | undefined;
  recoveryRows: (
    start: number,
    end: number,
    onByteLimit: (rawSeq: number) => void,
  ) => Iterable<Row>;
  readPage: (
    start: number,
    count: number,
    includeEarlier?: boolean,
  ) => { events: Row[]; scannedMessages: number; hasOversizedMessages?: boolean };
}): Batch {
  const { snapshot, watermark } = params;
  let previous = params.previous;
  const previousBoundary = previous?.verifiedRawSeq ?? previous?.maxSeq ?? undefined;
  if (
    previous &&
    ((previous.generation !== (snapshot.snapshot.generation ?? null) &&
      !transcriptRewritePreservesCoveredPrefix({
        hops: params.rewriteHops ?? [],
        previousGeneration: previous.generation,
        currentGeneration: snapshot.snapshot.generation ?? null,
        coveredRawSeq: previousBoundary,
      })) ||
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
  let batchSize = Math.min(64, snapshot.totalMessages - covered);
  let page = params.readPage(covered, batchSize);
  while (batchSize > 1 && page.events.length < page.scannedMessages) {
    batchSize = Math.floor(batchSize / 2);
    page = params.readPage(covered, batchSize);
  }
  const display: ChatDisplayProjectionOptions = {
    includeCommentaryFallbacks: true,
    subagentCoordination: params.subagentCoordination,
    resolveCronJobName: () => undefined,
    maxChars: ACTIVITY_SUMMARY_MAX_BYTES,
  };
  const lastSeq = page.events.at(-1)?.seq ?? 0;
  const projectRow = (row: Row) => {
    const { event, seq } = row;
    const message = activityMessage(row);
    if (seq <= lastSeq && isTranscriptOnlyOpenClawAssistantMessage(message)) {
      const mirror = asOptionalRecord(message?.openclawDeliveryMirror);
      const id = mirror?.sourceAssistantMessageId ?? asOptionalRecord(event)?.parentId;
      const source = typeof id === "string" ? params.messageById(id) : undefined;
      if (source && source.seq < seq) {
        const pair = projectChatDisplayMessages([activityMessage(source), message], display);
        const delivered = pair.findLast((entry) => readChatHistoryMessageSeq(entry) === seq);
        if (!delivered) {
          return [];
        }
        if (mirror?.kind === "channel-final" && mirror.sourceAssistantMessageId) {
          const answer = pair.findLast((entry) => readChatHistoryMessageSeq(entry) === source.seq);
          if (answer?.role === "assistant" && activityText(answer) === activityText(delivered)) {
            return [];
          }
        }
      }
    }
    return projectPreservedCatalogMessageForDisplay(message);
  };
  const recovery = createChatHistoryRecoveryProjection(display);
  recovery.append(page.events.flatMap(projectRow));
  const next = covered + page.scannedMessages;
  let verifiedRawSeq = Math.max(
    previous ? (previousBoundary ?? 0) : 0,
    (next > 0 ? params.rawSeqAt?.(next - 1) : 0) ??
      page.events.reduce((max, row) => Math.max(max, rowRawSeq(row) ?? 0), 0),
  );
  if (recovery.pending && next < snapshot.totalMessages) {
    const end = Math.min(snapshot.totalMessages, next + SILENT_CHAT_HISTORY_TAIL_SCAN_MAX_MESSAGES);
    let blockedRawSeq: number | undefined;
    const rows = params.recoveryRows(next, end, (rawSeq) => {
      blockedRawSeq = rawSeq;
    });
    for (const row of rows) {
      verifiedRawSeq = Math.max(verifiedRawSeq, rowRawSeq(row) ?? 0);
      recovery.append(projectRow(row));
      if (!recovery.pending) {
        break;
      }
    }
    if (recovery.pending) {
      verifiedRawSeq = Math.max(
        verifiedRawSeq,
        blockedRawSeq ?? params.rawSeqAt?.(end - 1) ?? watermark.maxSeq ?? Number.MAX_SAFE_INTEGER,
      );
    }
  }
  const firstSeq = page.events[0]?.seq ?? 0;
  const current = recovery
    .result()
    .messages.filter((message) => (readChatHistoryMessageSeq(message) ?? Infinity) <= lastSeq);
  const first = current[0] && asRoleContentMessage(current[0]);
  if (covered && first && isDisplayHeartbeatAcknowledgement(first, true)) {
    const prior = params.readPage(covered - 1, 1).events[0];
    const prompt = prior && activityMessage(prior);
    if (prompt?.role === "user") {
      current.unshift(prompt);
    }
  }
  const visible = projectRecoveredChatMessages(current.map(standaloneProgress), display).messages;
  const entries = new Map<number, { role: string; answer?: string; progress: string[] }>();
  for (const message of visible) {
    const seq = readChatHistoryMessageSeq(message);
    if (
      seq === undefined ||
      seq < firstSeq ||
      (message.role !== "user" && message.role !== "assistant")
    ) {
      continue;
    }
    const text = activityText(message);
    if (!text) {
      continue;
    }
    let entry = entries.get(seq);
    if (!entry) {
      entry = { role: message.role, progress: [] };
      entries.set(seq, entry);
    }
    if (message.openclawStreamFallback) {
      entry.progress.push(text);
    } else {
      entry.answer = text;
    }
  }
  const notes: string[] = [];
  for (const { role, answer, progress } of entries.values()) {
    const cleaned = answer ?? progress.join(" ");
    const excerpt =
      cleaned.length <= 800
        ? cleaned
        : `${sliceUtf16Safe(cleaned, 0, 395)} … ${sliceUtf16Safe(cleaned, -400)}`;
    notes.push(`${role}: ${excerpt}`);
  }
  return {
    previous,
    snapshot,
    watermark,
    covered,
    page: { ...page, events: page.events.map(({ event }) => ({ event })) },
    notes,
    omitted: earlierOmission === true || page.hasOversizedMessages === true,
    verifiedRawSeq,
  };
}
