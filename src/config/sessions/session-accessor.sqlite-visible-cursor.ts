import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionTranscriptVisibleMessageDeltaLimits } from "./session-accessor.sqlite-contract.js";

const VISIBLE_MESSAGE_CURSOR_VERSION = 1;
export const DEFAULT_VISIBLE_MESSAGE_MAX_MESSAGES = 1_000;
export const DEFAULT_VISIBLE_MESSAGE_MAX_BYTES = 1_000_000;
export const MAX_VISIBLE_MESSAGE_MAX_MESSAGES = 10_000;
export const MAX_VISIBLE_MESSAGE_MAX_BYTES = 64 * 1024 * 1024;

const VISIBLE_MESSAGE_DELTA_STARTS = new Set(["transcript", "reset-window"]);

export type VisibleMessageCursor = {
  agentId: string;
  generation: string;
  lastEventSeq: number;
  lastMessagePosition: number;
  resetBoundarySeq?: number;
  resetBoundaryId?: string;
  sessionId: string;
  version: typeof VISIBLE_MESSAGE_CURSOR_VERSION;
};

export type BoundedMessageRangeOptions = {
  maxBytes: number;
  maxMessages: number;
  offset: number;
  endExclusive?: number;
  commandResetFallback?: { maxMessages: number; maxBytes: number };
};

function fittingMessageRangeBytes(
  sizes: Iterable<number>,
  readMessages: () => Iterable<{ event: unknown }>,
  maxBytes: number,
) {
  let storedBytes = 0;
  for (const size of sizes) {
    storedBytes += size;
    if (storedBytes > MAX_VISIBLE_MESSAGE_MAX_BYTES) {
      return undefined;
    }
  }
  if (storedBytes > maxBytes) {
    let remaining = maxBytes;
    for (const { event } of readMessages()) {
      remaining -= Buffer.byteLength(JSON.stringify(asOptionalRecord(event)?.message) ?? "");
      if (remaining < 0) {
        return undefined;
      }
    }
  }
  return Math.max(storedBytes, maxBytes);
}

export function resolveBoundedMessageRange(
  options: BoundedMessageRangeOptions,
  totalMessages: number,
  messageSizes: () => Iterable<number>,
  readMessages: () => Iterable<{ event: unknown }>,
) {
  const upper = resolveIntegerOption(options.endExclusive, totalMessages, {
    min: 0,
    max: totalMessages,
  });
  const end = upper - resolveIntegerOption(options.offset, 0, { min: 0, max: upper });
  const maxMessages = resolveIntegerOption(options.maxMessages, 0, {
    min: 0,
    max: MAX_VISIBLE_MESSAGE_MAX_MESSAGES,
  });
  const maxBytes = resolveIntegerOption(options.maxBytes, 0, { min: 0 });
  const fallback = options.commandResetFallback;
  if (fallback) {
    const fullBytes =
      totalMessages <= maxMessages
        ? fittingMessageRangeBytes(messageSizes(), readMessages, maxBytes)
        : undefined;
    if (fullBytes !== undefined) {
      return { start: 0, end, maxBytes: fullBytes };
    }
    return {
      start: Math.max(0, end - Math.min(maxMessages, fallback.maxMessages)),
      end,
      maxBytes: Math.min(maxBytes, fallback.maxBytes),
    };
  }
  return { start: Math.max(0, end - maxMessages), end, maxBytes };
}

export function normalizeVisibleMessageLimit(
  value: number | undefined,
  fallback: number,
  maximum: number,
  name: string,
): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 1 || resolved > maximum) {
    throw new RangeError(`${name} must be an integer between 1 and ${String(maximum)}`);
  }
  return resolved;
}

export function normalizeVisibleDeltaLimits(limits: SessionTranscriptVisibleMessageDeltaLimits) {
  if (limits.start !== undefined && !VISIBLE_MESSAGE_DELTA_STARTS.has(limits.start)) {
    throw new RangeError('start must be "transcript" or "reset-window"');
  }
  return {
    start: limits.start ?? "transcript",
    maxMessages: normalizeVisibleMessageLimit(
      limits.maxMessages,
      DEFAULT_VISIBLE_MESSAGE_MAX_MESSAGES,
      MAX_VISIBLE_MESSAGE_MAX_MESSAGES,
      "maxMessages",
    ),
    maxBytes: normalizeVisibleMessageLimit(
      limits.maxBytes,
      DEFAULT_VISIBLE_MESSAGE_MAX_BYTES,
      MAX_VISIBLE_MESSAGE_MAX_BYTES,
      "maxBytes",
    ),
  };
}

export function encodeVisibleMessageCursor(cursor: VisibleMessageCursor): string {
  const canonical: VisibleMessageCursor = {
    agentId: cursor.agentId,
    generation: cursor.generation,
    sessionId: cursor.sessionId,
    lastEventSeq: cursor.lastEventSeq,
    lastMessagePosition: cursor.lastMessagePosition,
    ...(cursor.resetBoundarySeq !== undefined ? { resetBoundarySeq: cursor.resetBoundarySeq } : {}),
    ...(cursor.resetBoundaryId !== undefined ? { resetBoundaryId: cursor.resetBoundaryId } : {}),
    version: cursor.version,
  };
  return Buffer.from(JSON.stringify(canonical), "utf8").toString("base64url");
}

export function createVisibleMessageCursor(params: {
  agentId: string;
  generation: string;
  sessionId: string;
}): VisibleMessageCursor {
  return {
    agentId: params.agentId,
    generation: params.generation,
    sessionId: params.sessionId,
    lastEventSeq: -1,
    lastMessagePosition: -1,
    version: VISIBLE_MESSAGE_CURSOR_VERSION,
  };
}

export type VisibleResetBoundary = { seq: number; event_id?: string } | null;

export function withVisibleResetBoundary(
  cursor: VisibleMessageCursor,
  latest: VisibleResetBoundary,
): VisibleMessageCursor {
  return {
    ...cursor,
    resetBoundarySeq: latest?.seq ?? -1,
    ...(latest?.event_id !== undefined ? { resetBoundaryId: latest.event_id } : {}),
  };
}

export function hasVisibleResetBoundaryChanged(
  cursor: VisibleMessageCursor,
  latest: VisibleResetBoundary,
  sameGeneration: boolean,
): boolean {
  return sameGeneration
    ? (latest?.seq ?? -1) !== cursor.resetBoundarySeq
    : latest?.event_id !== cursor.resetBoundaryId;
}

export function parseVisibleMessageCursor(value: string): VisibleMessageCursor | undefined {
  if (value.length > 4_096) {
    return undefined;
  }
  try {
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) {
      return undefined;
    }
    const parsed = JSON.parse(bytes.toString("utf8")) as Partial<VisibleMessageCursor>;
    if (
      parsed.version !== VISIBLE_MESSAGE_CURSOR_VERSION ||
      typeof parsed.agentId !== "string" ||
      typeof parsed.sessionId !== "string" ||
      typeof parsed.generation !== "string" ||
      typeof parsed.lastEventSeq !== "number" ||
      !Number.isSafeInteger(parsed.lastEventSeq) ||
      parsed.lastEventSeq < -1 ||
      typeof parsed.lastMessagePosition !== "number" ||
      !Number.isSafeInteger(parsed.lastMessagePosition) ||
      parsed.lastMessagePosition < -1 ||
      (parsed.lastEventSeq === -1) !== (parsed.lastMessagePosition === -1) ||
      (parsed.resetBoundarySeq !== undefined &&
        (typeof parsed.resetBoundarySeq !== "number" ||
          !Number.isSafeInteger(parsed.resetBoundarySeq) ||
          parsed.resetBoundarySeq < -1)) ||
      (parsed.resetBoundaryId !== undefined &&
        (typeof parsed.resetBoundaryId !== "string" ||
          parsed.resetBoundaryId.length === 0 ||
          parsed.resetBoundarySeq === undefined ||
          parsed.resetBoundarySeq < 0))
    ) {
      return undefined;
    }
    const cursor: VisibleMessageCursor = {
      agentId: parsed.agentId,
      generation: parsed.generation,
      sessionId: parsed.sessionId,
      lastEventSeq: parsed.lastEventSeq,
      lastMessagePosition: parsed.lastMessagePosition,
      ...(parsed.resetBoundarySeq !== undefined
        ? { resetBoundarySeq: parsed.resetBoundarySeq }
        : {}),
      ...(parsed.resetBoundaryId !== undefined ? { resetBoundaryId: parsed.resetBoundaryId } : {}),
      version: parsed.version,
    };
    return encodeVisibleMessageCursor(cursor) === value ? cursor : undefined;
  } catch {
    return undefined;
  }
}
