import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import type { TranscriptDisplayPosition } from "../chat/transcript-display-position.js";
import type { SessionTranscriptMessageEvent } from "../config/sessions/session-accessor.sqlite-projection-read.js";
import type { TranscriptEntryAnchor } from "../config/sessions/transcript-entry-anchor.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { readNestedToolActivity } from "../sessions/nested-tool-activity.js";
import {
  createTranscriptDisplayPositionFromActivity,
  createTranscriptDisplaySource,
} from "../sessions/transcript-display-position.js";
import { isVisibleTranscriptRecord } from "../sessions/transcript-record-visibility.js";
import { resolveExplicitIncognitoAgentSqliteTarget } from "../state/openclaw-agent-db.paths.js";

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

export function projectTranscriptEntryMessage(
  entry: unknown,
  seq: number | undefined,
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
      ...(seq !== undefined ? { seq } : {}),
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
  const compactionIdentity =
    kind === "compaction" ? asOptionalRecord(record["__openclaw"]) : undefined;
  return {
    role: "system",
    content: [{ type: "text", text: kind === "compaction" ? "Compaction" : "Reset" }],
    timestamp: Number.isFinite(parsedTimestamp) ? parsedTimestamp : Date.now(),
    __openclaw: {
      kind,
      id: typeof record.id === "string" ? record.id : undefined,
      ...(typeof compactionIdentity?.runId === "string" ? { runId: compactionIdentity.runId } : {}),
      ...(typeof compactionIdentity?.itemId === "string"
        ? { itemId: compactionIdentity.itemId }
        : {}),
      ...(compactionIdentity?.idle === true ? { idle: true } : {}),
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

export function projectCommittedTranscriptMessage(
  message: unknown,
  anchor: TranscriptEntryAnchor,
): { message: unknown; seq: number | undefined; transcriptPosition: TranscriptDisplayPosition } {
  const backend =
    isIncognitoSessionKey(anchor.sessionKey) ||
    resolveExplicitIncognitoAgentSqliteTarget(anchor.storePath, { agentId: anchor.agentId })
      ? "memory"
      : "sqlite";
  const activity = readNestedToolActivity(message)?.details;
  const afterRawSeq = anchor.activityAfterRawSeq;
  const transcriptPosition = createTranscriptDisplayPositionFromActivity(
    createTranscriptDisplaySource([
      backend,
      anchor.storePath,
      anchor.agentId,
      anchor.sessionId,
      anchor.generation,
    ]),
    anchor.rawSeq,
    activity,
    (id) => (id === activity?.afterEntryId && afterRawSeq != null ? afterRawSeq : undefined),
  );
  const seq = anchor.displaySeq;
  return {
    message: projectTranscriptEntryMessage(
      {
        type: "message",
        id: anchor.entryId,
        ...(anchor.recordTimestampMs !== undefined ? { timestamp: anchor.recordTimestampMs } : {}),
        message,
      },
      seq,
      transcriptPosition,
    ),
    seq,
    transcriptPosition,
  };
}
