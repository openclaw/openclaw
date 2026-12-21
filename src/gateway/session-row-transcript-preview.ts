import { parseDateFirstTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionRow } from "../../packages/gateway-protocol/src/index.js";
import { isHeartbeatAcknowledgementText } from "../auto-reply/heartbeat.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { readSessionTranscriptFailureRunId } from "../sessions/transcript-events.js";
import {
  isSessionTranscriptTerminalModel,
  readSessionTranscriptTerminalModel,
  type SessionTranscriptTerminalModel,
} from "../sessions/transcript-terminal-model.js";
import { projectSessionDisplayMessage } from "./session-display-projection.js";

export const SESSION_ROW_TRANSCRIPT_PREVIEW_MAX_BYTES = 64 * 1024;

export function needsSessionRowFallbackTitle(
  entry: Pick<InternalSessionEntry, "titleFallbackReady" | "displayName" | "label">,
) {
  return Boolean(entry.titleFallbackReady && !entry.displayName && !entry.label);
}

export function owesSessionRowTranscriptFacts(facts: {
  entry: Pick<InternalSessionEntry, "titleFallbackReady" | "displayName" | "label">;
  transcriptPreview?: unknown;
  transcriptHasMessages?: boolean;
  transcriptAssistantMessage?: SessionRowAssistantMessageFact;
  fallbackTitle?: string | null;
}) {
  return (
    facts.transcriptPreview === undefined ||
    facts.transcriptHasMessages === undefined ||
    facts.transcriptAssistantMessage === "unknown" ||
    (facts.fallbackTitle === undefined && needsSessionRowFallbackTitle(facts.entry))
  );
}
export const SESSION_ROW_TRANSCRIPT_TERMINAL_MAX_BYTES = 256 * 1024;

export type SessionRowAssistantMessage = NonNullable<SessionRow["lastAssistantMessage"]>;
export type SessionRowAssistantMessageFact = SessionRowAssistantMessage | null | "unknown";
export type SessionRowAssistantMessageUpdate = SessionRowAssistantMessageFact | "unchanged";

export function isSessionRowAssistantMessage(value: unknown): value is SessionRowAssistantMessage {
  return (
    isRecord(value) &&
    typeof value.text === "string" &&
    typeof value.timestamp === "number" &&
    Number.isFinite(value.timestamp)
  );
}

export function projectSessionRowAssistantMessage(
  event: unknown,
  text: string,
): SessionRowAssistantMessage | null {
  if (!isRecord(event)) {
    return null;
  }
  const timestamp =
    (isRecord(event.message) ? parseDateFirstTimestampMs(event.message.timestamp) : undefined) ??
    parseDateFirstTimestampMs(event.timestamp);
  return timestamp === undefined
    ? null
    : { text: Buffer.from(text, "utf16le").toString("utf16le"), timestamp };
}

export type SessionRowTranscriptProjection = {
  hasMessages?: boolean;
  lastMessagePreview: string | null;
  lastAssistantMessage: SessionRowAssistantMessageUpdate;
  terminalModel: SessionTranscriptTerminalModel | null;
  refreshInputKey?: string;
  indexedSeq: number | null;
};

export const EMPTY_SESSION_ROW_TRANSCRIPT_PROJECTION = {
  hasMessages: false,
  lastMessagePreview: null,
  lastAssistantMessage: null,
  terminalModel: null,
  indexedSeq: null,
} as const satisfies SessionRowTranscriptProjection;

export function sessionRowPreviewMessage(event: unknown): unknown {
  if (!isRecord(event) || event.type === "session") {
    return undefined;
  }
  if (
    event.type === "custom_message" &&
    event.display === true &&
    typeof event.content === "string" &&
    readSessionTranscriptFailureRunId(event)
  ) {
    return { role: "assistant", content: event.content, display: true };
  }
  return event.message;
}

export function projectSessionRowTranscriptFields(
  event: unknown,
  message: unknown,
  serializedBytes: number,
  indexedSeq: number,
  previousAssistantMessage: SessionRowAssistantMessageUpdate,
  markerFacts:
    | Pick<SessionRowTranscriptProjection, "hasMessages" | "terminalModel" | "refreshInputKey">
    | undefined,
): SessionRowTranscriptProjection | undefined {
  if (!message || (isRecord(event) && event.type === "custom_message" && !markerFacts)) {
    return undefined;
  }
  const projected =
    serializedBytes <= SESSION_ROW_TRANSCRIPT_PREVIEW_MAX_BYTES
      ? projectSessionDisplayMessage(message, { flattenMarkdown: true })
      : null;
  if (!projected && serializedBytes <= SESSION_ROW_TRANSCRIPT_PREVIEW_MAX_BYTES) {
    return undefined;
  }
  return {
    hasMessages: markerFacts ? markerFacts.hasMessages : true,
    ...(markerFacts?.refreshInputKey ? { refreshInputKey: markerFacts.refreshInputKey } : {}),
    lastMessagePreview: projected
      ? Buffer.from(projected.text, "utf16le").toString("utf16le")
      : null,
    lastAssistantMessage: !projected
      ? null
      : projected.role === "assistant"
        ? projectSessionRowAssistantMessage(event, projected.text)
        : previousAssistantMessage,
    terminalModel: markerFacts
      ? markerFacts.terminalModel
      : serializedBytes <= SESSION_ROW_TRANSCRIPT_TERMINAL_MAX_BYTES
        ? readSessionTranscriptTerminalModel(event)
        : null,
    indexedSeq,
  };
}

export function readStoredSessionRowTranscriptProjection(params: {
  json: string | null | undefined;
  updatedAt: number | null | undefined;
  transcriptUpdatedAt: number | null | undefined;
  indexedSeq: number | null | undefined;
}):
  | (Omit<SessionRowTranscriptProjection, "lastAssistantMessage"> & {
      lastAssistantMessage: SessionRowAssistantMessageFact;
    })
  | undefined {
  if (!params.json || params.updatedAt !== params.transcriptUpdatedAt) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(params.json);
    return isRecord(value) &&
      (value.hasMessages === undefined || typeof value.hasMessages === "boolean") &&
      (value.lastMessagePreview === null || typeof value.lastMessagePreview === "string") &&
      (value.lastAssistantMessage === undefined ||
        value.lastAssistantMessage === "unknown" ||
        value.lastAssistantMessage === "unchanged" ||
        value.lastAssistantMessage === null ||
        (isSessionRowAssistantMessage(value.lastAssistantMessage) &&
          !isHeartbeatAcknowledgementText(value.lastAssistantMessage.text))) &&
      (value.terminalModel === null || isSessionTranscriptTerminalModel(value.terminalModel)) &&
      value.indexedSeq === (params.indexedSeq ?? null)
      ? {
          hasMessages: value.hasMessages,
          lastMessagePreview: value.lastMessagePreview,
          lastAssistantMessage:
            value.lastAssistantMessage === undefined || value.lastAssistantMessage === "unchanged"
              ? "unknown"
              : value.lastAssistantMessage,
          terminalModel: value.terminalModel,
          ...(typeof value.refreshInputKey === "string"
            ? { refreshInputKey: value.refreshInputKey }
            : {}),
          indexedSeq: params.indexedSeq ?? null,
        }
      : undefined;
  } catch {
    return undefined;
  }
}
