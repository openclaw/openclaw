import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import type { TranscriptDisplayPosition } from "../chat/transcript-display-position.js";
import { isManualSessionResetBoundary } from "../config/sessions/reset-policy.js";
import type { SessionTranscriptMessageEvent } from "../config/sessions/session-accessor.sqlite-projection-read.js";
import { isVisibleTranscriptRecord } from "../sessions/transcript-record-visibility.js";

/** Attach OpenClaw metadata to a transcript message without dropping existing metadata. */
export function attachOpenClawTranscriptMeta(
  message: unknown,
  meta: Record<string, unknown>,
): unknown {
  const record = asOptionalRecord(message);
  if (!record) {
    return message;
  }
  const existing = asOptionalRecord(record["__openclaw"]) ?? {};
  return {
    ...record,
    __openclaw: {
      ...existing,
      ...meta,
    },
  };
}

export function readTranscriptMessageIdempotencyKey(message: unknown): string | undefined {
  return readNonBlankString(asOptionalRecord(message)?.idempotencyKey);
}

export function sqliteMessageEventWithSeq(
  entry: Pick<SessionTranscriptMessageEvent, "event" | "seq" | "displayPosition">,
): unknown {
  return projectTranscriptEntryMessage(entry.event, entry.seq, entry.displayPosition);
}

/** Project one stored transcript entry onto the client-visible chat history shape. */
export function projectTranscriptEntryMessage(
  entry: unknown,
  seq: number,
  transcriptPosition?: TranscriptDisplayPosition,
): unknown {
  if (!isVisibleTranscriptRecord(entry)) {
    return null;
  }
  const record = entry;
  if (record.message) {
    const recordTimestampMs =
      typeof record.timestamp === "string"
        ? Date.parse(record.timestamp)
        : typeof record.timestamp === "number"
          ? record.timestamp
          : Number.NaN;
    const idempotencyKey = readTranscriptMessageIdempotencyKey(record.message);
    return attachOpenClawTranscriptMeta(record.message, {
      ...(typeof record.id === "string" ? { id: record.id } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(Number.isFinite(recordTimestampMs) ? { recordTimestampMs } : {}),
      transcriptPosition,
      seq,
    });
  }
  const parsedTimestamp =
    typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
  if (record.type === "custom_message") {
    return attachOpenClawTranscriptMeta(
      {
        role: "custom",
        customType: record.customType,
        content: record.content,
        display: record.display,
        details: record.details,
        timestamp: parsedTimestamp,
      },
      {
        ...(typeof record.id === "string" ? { id: record.id } : {}),
        recordTimestampMs: parsedTimestamp,
        transcriptPosition,
        seq,
      },
    );
  }
  if (record.type !== "compaction" && record.type !== "reset") {
    return null;
  }
  const kind = record.type;
  const resetBoundaryId = isManualSessionResetBoundary(record)
    ? readNonBlankString(record.id)
    : undefined;
  const compactionIdentity =
    kind === "compaction" ? asOptionalRecord(record["__openclaw"]) : undefined;
  return {
    role: "system",
    content: [{ type: "text", text: kind === "compaction" ? "Compaction" : "Reset" }],
    timestamp: Number.isFinite(parsedTimestamp) ? parsedTimestamp : Date.now(),
    __openclaw: {
      kind,
      id: typeof record.id === "string" ? record.id : undefined,
      ...(resetBoundaryId ? { boundaryId: resetBoundaryId } : {}),
      ...(typeof compactionIdentity?.runId === "string" ? { runId: compactionIdentity.runId } : {}),
      ...(typeof compactionIdentity?.itemId === "string"
        ? { itemId: compactionIdentity.itemId }
        : {}),
      ...(kind === "compaction" &&
      typeof record.tokensBefore === "number" &&
      Number.isFinite(record.tokensBefore)
        ? { tokensBefore: record.tokensBefore }
        : {}),
      ...(kind === "compaction" &&
      typeof record.tokensAfter === "number" &&
      Number.isFinite(record.tokensAfter)
        ? { tokensAfter: record.tokensAfter }
        : {}),
      transcriptPosition,
      seq,
    },
  };
}
