import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isToolCallContentType,
  isToolResultContentType,
  readToolErrorFlag,
} from "../chat/tool-content.js";
import { readTranscriptDisplayPosition } from "../chat/transcript-display-position.js";
import {
  findTranscriptToolPreamble,
  type TranscriptPreambleSource,
} from "../config/sessions/transcript-tool-preamble.js";
import type { AgentHistoryActivity } from "../infra/agent-activity-events.js";
import {
  jsonUtf8Bytes,
  jsonUtf8BytesOrInfinity,
  stringifyJsonWithUtf8Bytes,
} from "../infra/json-utf8-bytes.js";
import { logLargePayload } from "../logging/diagnostic-payload.js";
import { extractAssistantPhaseText } from "../shared/chat-message-content.js";
import { mapChatDisplayMessages } from "./chat-display-projection.map.js";
import type { InFlightRunSnapshot } from "./chat-inflight-snapshot.js";
import { SerializedJsonArray, SerializedJsonField } from "./serialized-json.js";
import { readChatHistoryMessageId } from "./session-history-tail.js";

const DEFAULT_MAX_CHAT_HISTORY_MESSAGES_BYTES = 6 * 1024 * 1024; // keep history responses comfortably under client WS limits

export const getMaxChatHistoryMessagesBytes = () => DEFAULT_MAX_CHAT_HISTORY_MESSAGES_BYTES;

export const CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES = 128 * 1024;
export const CHAT_HISTORY_ACTIVITY_FRAMING_BYTES = 13;
const CHAT_HISTORY_OVERSIZED_PLACEHOLDER = "[chat.history omitted: message too large]";
const CHAT_HISTORY_UNAVAILABLE_SENTINEL =
  "[chat.history unavailable: chat history too large to display; the full history is preserved on disk]";
let chatHistoryOmittedEmitCount = 0;

export function createChatHistoryActivityProjection(
  messages: unknown[],
  activity: readonly AgentHistoryActivity[] = [],
) {
  const byId = new Map(activity.map((entry) => [entry.messageId, entry]));
  const projected = new Map<unknown, AgentHistoryActivity>();
  for (const message of messages) {
    const messageId = readChatHistoryMessageId(message);
    const entry = messageId ? byId.get(messageId) : undefined;
    const record = asOptionalRecord(message);
    if (
      entry &&
      record &&
      (isToolResultContentType(record.role) ||
        record.role === "tool" ||
        record.role === "function" ||
        (Array.isArray(record.content) &&
          record.content.some((block) => {
            const type = asOptionalRecord(block)?.type;
            return isToolCallContentType(type) || isToolResultContentType(type);
          })))
    ) {
      projected.set(message, entry);
    }
  }
  return projected;
}

export function createChatHistoryByteCounter(
  activity?: ReadonlyMap<unknown, AgentHistoryActivity>,
  measureJsonBytes = jsonUtf8Bytes,
) {
  const sizes = new Map<unknown, number>();
  const messageBytes = (message: unknown): number => {
    const cached = sizes.get(message);
    if (cached !== undefined) {
      return cached;
    }
    const descriptor = activity?.get(message);
    const bytes = measureJsonBytes(message) + (descriptor ? measureJsonBytes(descriptor) + 1 : 0);
    sizes.set(message, bytes);
    return bytes;
  };
  return {
    messageBytes,
    framingBytes: (messages: unknown[]) =>
      messages.some((message) => activity?.has(message)) ? CHAT_HISTORY_ACTIVITY_FRAMING_BYTES : 0,
  };
}

export function chatHistoryActivityBytes(activity: readonly AgentHistoryActivity[]): number {
  return activity.length > 0 ? jsonUtf8Bytes({ activity }) - 1 : 0;
}

/** Delta envelopes share one prepared plain-data snapshot throughout their synchronous projection. */
export function createChatHistoryDeltaByteCounter(sessionSnapshot: Record<string, unknown>) {
  let snapshot: { bytes: number; keys: Set<string> } | undefined;
  return (envelope: Record<string, unknown>): number => {
    snapshot ??= {
      bytes: jsonUtf8BytesOrInfinity(sessionSnapshot),
      keys: new Set(Object.keys(sessionSnapshot)),
    };
    const fields: Record<string, unknown> = {};
    for (const key in envelope) {
      // The snapshot is the final writer, including keys whose undefined value omits a field.
      if (!snapshot.keys.has(key) && Object.hasOwn(envelope, key)) {
        fields[key] = envelope[key];
      }
    }
    const fieldsBytes = jsonUtf8BytesOrInfinity(fields);
    // Merge the object bodies with one brace pair and, when both have fields, one comma.
    return snapshot.bytes + fieldsBytes - 2 + (snapshot.bytes > 2 && fieldsBytes > 2 ? 1 : 0);
  };
}

function buildChatHistoryUnavailableSentinel(): Record<string, unknown> {
  return {
    role: "assistant",
    timestamp: Date.now(),
    content: [{ type: "text", text: CHAT_HISTORY_UNAVAILABLE_SENTINEL }],
  };
}

export function buildOversizedHistoryPlaceholder(message?: unknown): Record<string, unknown> {
  const entry = asOptionalRecord(message) ?? {};
  const role = typeof entry.role === "string" ? entry.role : "assistant";
  const timestamp = typeof entry.timestamp === "number" ? entry.timestamp : Date.now();
  const metadata = asOptionalRecord(entry["__openclaw"]) ?? {};
  // A bounded placeholder still identifies the tool so callers can reopen its
  // durable row. The caller checks this envelope against the byte cap as well.
  const toolIdentity = Object.fromEntries(
    ["toolCallId", "tool_call_id", "toolUseId", "tool_use_id", "toolName", "tool_name", "name"]
      .filter((key) => typeof entry[key] === "string")
      .map((key) => [key, entry[key]]),
  );
  const isError = readToolErrorFlag(entry);
  const metadataId = typeof metadata.id === "string" ? metadata.id : undefined;
  const metadataSeq = typeof metadata.seq === "number" ? metadata.seq : undefined;
  const metadataIdempotencyKey =
    typeof metadata.idempotencyKey === "string" ? metadata.idempotencyKey : undefined;
  const turnBoundary = metadata.turnBoundary === true;
  const transcriptPosition = readTranscriptDisplayPosition(metadata.transcriptPosition);
  const transport = asOptionalRecord(metadata.transport);
  return {
    role,
    timestamp,
    content: [{ type: "text", text: CHAT_HISTORY_OVERSIZED_PLACEHOLDER }],
    ...toolIdentity,
    ...(isError !== undefined ? { isError } : {}),
    __openclaw: {
      ...(metadata.toolOutput ? { toolOutput: metadata.toolOutput } : {}),
      ...(metadataId ? { id: metadataId } : {}),
      ...(typeof metadata.runId === "string" ? { runId: metadata.runId } : {}),
      ...(metadataSeq !== undefined ? { seq: metadataSeq } : {}),
      ...(metadataIdempotencyKey ? { idempotencyKey: metadataIdempotencyKey } : {}),
      ...(turnBoundary ? { turnBoundary: true } : {}),
      ...(transcriptPosition ? { transcriptPosition } : {}),
      ...(transport ? { transport } : {}),
      truncated: true,
      reason: "oversized",
    },
  };
}

export function replaceOversizedChatHistoryMessages(params: {
  byteCounter?: ReturnType<typeof createChatHistoryByteCounter>;
  messages: unknown[];
  maxSingleMessageBytes: number;
}): { messages: unknown[]; replacedCount: number } {
  const { messages, maxSingleMessageBytes } = params;
  const byteCounter = params.byteCounter ?? createChatHistoryByteCounter();
  let replacedCount = 0;
  const next = mapChatDisplayMessages(messages, (message) => {
    if (byteCounter.messageBytes(message) <= maxSingleMessageBytes) {
      return message;
    }
    replacedCount += 1;
    const placeholder = buildOversizedHistoryPlaceholder(message);
    return byteCounter.messageBytes(placeholder) <= maxSingleMessageBytes
      ? placeholder
      : buildChatHistoryUnavailableSentinel();
  });
  return { messages: next, replacedCount };
}

export function reportOmittedChatHistory(params: {
  omittedCount: number;
  maxHistoryBytes: number;
  logDebug: (message: string) => void;
}): number {
  const { omittedCount, maxHistoryBytes, logDebug } = params;
  if (omittedCount === 0) {
    return 0;
  }
  chatHistoryOmittedEmitCount += omittedCount;
  // Sizing discarded input here would undo bounded page selection.
  logLargePayload({
    surface: "gateway.chat.history",
    action: "truncated",
    limitBytes: maxHistoryBytes,
    count: omittedCount,
    reason: "chat_history_budget",
  });
  logDebug(
    `chat.history omitted oversized payloads count=${omittedCount} total=${chatHistoryOmittedEmitCount}`,
  );
  return omittedCount;
}

/** A live native row can arrive in history before the canonical run row commits. */
function deliveredNativePrefix(
  snapshot: InFlightRunSnapshot,
  page: unknown[] | SerializedJsonArray,
) {
  const receipts = new Map<string, { session: string; end: number }>();
  for (const event of snapshot.events ?? []) {
    const { nativeReplyId, cliSessionId, nativeReplyEnd } = event.data;
    if (
      event.stream === "assistant" &&
      typeof nativeReplyId === "string" &&
      typeof cliSessionId === "string" &&
      typeof nativeReplyEnd === "number" &&
      nativeReplyEnd <= snapshot.text.length
    ) {
      receipts.set(nativeReplyId, { session: cliSessionId, end: nativeReplyEnd });
    }
  }
  if (!receipts.size) {
    return undefined;
  }
  let end = 0;
  const indices: number[] = [];
  for (const [index, message] of (page instanceof SerializedJsonArray
    ? page.materialize()
    : page
  ).entries()) {
    const row = asOptionalRecord(message);
    const meta = asOptionalRecord(row?.["__openclaw"]);
    if (
      row?.role !== "assistant" ||
      meta?.importedFrom !== "claude-cli" ||
      typeof meta.externalId !== "string"
    ) {
      continue;
    }
    const receipt = receipts.get(meta.externalId);
    if (!receipt || receipt.session !== meta.cliSessionId || receipt.end <= end) {
      continue;
    }
    const text = extractAssistantPhaseText(message);
    if (text && snapshot.text.slice(end, receipt.end) === (end ? "\n\n" : "") + text) {
      indices.push(index);
      end = receipt.end;
    }
  }
  return indices.length
    ? {
        wire: {
          textFromMessage: indices.length === 1 ? indices[0] : indices,
          text: snapshot.text.slice(end),
        },
        source: undefined,
      }
    : undefined;
}

function evictedPreamble(
  snapshot: InFlightRunSnapshot,
  retained: number,
  page: unknown[] | SerializedJsonArray,
  source?: TranscriptPreambleSource,
) {
  const match = findTranscriptToolPreamble(
    snapshot,
    (snapshot.events?.length ?? 0) - retained,
    () => (page instanceof SerializedJsonArray ? page.materialize() : page),
    source,
  );
  return (
    match && {
      wire: { textFromMessage: match.messageIndex, text: snapshot.text.slice(match.end) },
      source: match.source,
    }
  );
}

type InFlightRunBudget = {
  snapshot: InFlightRunSnapshot | undefined;
  messages: unknown[] | SerializedJsonArray;
  messagesBytes?: number;
  maxBytes: number;
  preambleSource?: TranscriptPreambleSource;
  onPreambleBudgetMiss?: (minimumSnapshotBytes: number, source: TranscriptPreambleSource) => void;
};

export function boundInFlightRunSnapshotForChatHistory(
  params: InFlightRunBudget & { encodeSnapshot?: false },
): InFlightRunSnapshot | undefined;
export function boundInFlightRunSnapshotForChatHistory(
  params: InFlightRunBudget & { encodeSnapshot: boolean },
): InFlightRunSnapshot | SerializedJsonField | undefined;
export function boundInFlightRunSnapshotForChatHistory(
  params: InFlightRunBudget & { encodeSnapshot?: boolean },
): InFlightRunSnapshot | SerializedJsonField | undefined {
  if (!params.snapshot) {
    return undefined;
  }
  const messagesBytes = params.messagesBytes ?? jsonUtf8Bytes(params.messages);
  let bounded = params.snapshot;
  let boundedJson: string | undefined;
  const reply = () =>
    params.encodeSnapshot && boundedJson !== undefined
      ? new SerializedJsonField(boundedJson, bounded)
      : bounded;
  const retainIfWithinBudget = (
    candidate: InFlightRunSnapshot,
    source?: TranscriptPreambleSource,
  ): boolean => {
    const { bytes, json } = stringifyJsonWithUtf8Bytes(candidate);
    if (!(messagesBytes + bytes <= params.maxBytes)) {
      if (source) {
        params.onPreambleBudgetMiss?.(bytes, source);
      }
      return false;
    }
    bounded = candidate;
    boundedJson = json;
    return true;
  };
  // A smaller page may lose its input anchor. Keep the first page's proof only if the
  // fresh run still marks the same call beside the same delivered native row.
  const retried = params.preambleSource
    ? evictedPreamble(params.snapshot, 0, params.messages, params.preambleSource)
    : undefined;
  const delivered = deliveredNativePrefix(params.snapshot, params.messages) ?? retried;
  const full = delivered ? { ...params.snapshot, ...delivered.wire } : params.snapshot;
  if (retainIfWithinBudget(full)) {
    return reply();
  }
  // Recovery priority is run adoption, authoritative timing, active progress,
  // plan replay, and opportunistic text. Explicit empty projections
  // authoritatively clear stale client state when a richer snapshot cannot fit.
  const minimum: InFlightRunSnapshot = {
    runId: params.snapshot.runId,
    text: "",
    ...(params.snapshot.events ? { events: [] } : {}),
    ...(params.snapshot.plan ? { plan: { steps: [] } } : {}),
  };
  bounded = minimum;

  if (params.snapshot.startedAt !== undefined) {
    retainIfWithinBudget({ ...bounded, startedAt: params.snapshot.startedAt });
  }

  if (params.snapshot.events) {
    const events = params.snapshot.events;
    let start = 0;
    let end = events.length;
    // Try all progress first, then search suffixes instead of serializing each eviction.
    let middle = 0;
    while (start < end) {
      if (retainIfWithinBudget({ ...bounded, events: events.slice(middle) })) {
        end = middle;
      } else {
        start = middle + 1;
      }
      middle = Math.floor((start + end) / 2);
    }
  }

  if (params.snapshot.plan) {
    retainIfWithinBudget({ ...bounded, plan: params.snapshot.plan });
  }

  let completeTail = !params.snapshot.text;
  if (params.snapshot.text) {
    const preamble =
      delivered ?? evictedPreamble(params.snapshot, bounded.events?.length ?? 0, params.messages);
    if (!preamble) {
      completeTail = retainIfWithinBudget({ ...bounded, text: params.snapshot.text });
    } else if (retainIfWithinBudget({ ...bounded, ...preamble.wire })) {
      completeTail = true;
    } else {
      // The next raw delta needs this receipt even when the answer itself cannot fit.
      const { text, textFromMessage } = preamble.wire;
      const receipt = { ...minimum, textFromMessage };
      completeTail = retainIfWithinBudget({ ...receipt, text });
      if (!completeTail && !retainIfWithinBudget({ ...bounded, textFromMessage })) {
        retainIfWithinBudget(receipt, preamble.source);
      }
    }
  }
  // An omitted suffix is not an authoritative text baseline for a live client.
  if (completeTail && params.snapshot.textThroughEventSeq !== undefined) {
    retainIfWithinBudget({ ...bounded, textThroughEventSeq: params.snapshot.textThroughEventSeq });
  }
  return reply();
}
