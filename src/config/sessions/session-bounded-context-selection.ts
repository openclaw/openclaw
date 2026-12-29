import { classifyToolUseResultPairing } from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import {
  DEFAULT_VISIBLE_MESSAGE_MAX_BYTES,
  DEFAULT_VISIBLE_MESSAGE_MAX_MESSAGES,
  MAX_VISIBLE_MESSAGE_MAX_BYTES,
  MAX_VISIBLE_MESSAGE_MAX_MESSAGES,
  normalizeVisibleMessageLimit,
} from "./session-accessor.sqlite-visible-cursor.js";
import type { SessionTranscriptContextSelection } from "./session-history-read.types.js";

export function normalizeBoundedContextLimits(selection: SessionTranscriptContextSelection) {
  return "compaction" in selection
    ? undefined
    : {
        maxBytes: normalizeVisibleMessageLimit(
          selection.maxBytes,
          DEFAULT_VISIBLE_MESSAGE_MAX_BYTES,
          MAX_VISIBLE_MESSAGE_MAX_BYTES,
          "maxBytes",
        ),
        maxEvents: normalizeVisibleMessageLimit(
          selection.maxEvents,
          DEFAULT_VISIBLE_MESSAGE_MAX_MESSAGES,
          MAX_VISIBLE_MESSAGE_MAX_MESSAGES,
          "maxEvents",
        ),
        omitReplacedMessages: selection.omitReplacedMessages,
      };
}

export function selectBoundedContextRows<
  T extends { serialized_bytes: number; prompt_checkpoint?: unknown },
>(
  rows: Iterable<T>,
  headerBytes: number,
  limits?: { maxBytes: number; maxEvents: number; omitReplacedMessages?: true | "reset" },
  boundary?: {
    serialized_bytes: number;
    matches: (row: T) => boolean;
    replaces: (row: T) => boolean;
  },
): {
  selectedRows: T[];
  /** Superseded prompt checkpoints left out on purpose; every other omission sets truncated. */
  skippedRows: T[];
  serializedBytes: number;
  truncated: boolean;
  omittedRow?: T;
  replacedCount: number;
  boundaryReserved: boolean;
} {
  if (limits && headerBytes > limits.maxBytes) {
    throw new RangeError("Session transcript header exceeds the active-context byte limit");
  }
  const reserved =
    limits && boundary && headerBytes + boundary.serialized_bytes <= limits.maxBytes
      ? boundary
      : undefined;
  let selectedRows: T[] = [];
  const skippedRows: T[] = [];
  let serializedBytes = headerBytes + (reserved?.serialized_bytes ?? 0);
  let truncated = false;
  let omittedRow: T | undefined;
  let examinedRows = 0;
  let checkpointSelected = false;
  for (const row of rows) {
    if (limits && examinedRows++ >= limits.maxEvents) {
      truncated = true;
      omittedRow = row;
      break;
    }
    if (limits && row.prompt_checkpoint) {
      if (checkpointSelected) {
        skippedRows.push(row);
        continue;
      }
      checkpointSelected = true;
    }
    const bytes = reserved?.matches(row) ? 0 : row.serialized_bytes;
    if (limits && serializedBytes + bytes > limits.maxBytes) {
      truncated = true;
      omittedRow = row;
      break;
    }
    selectedRows.push(row);
    serializedBytes += bytes;
  }
  let replacedCount = 0;
  if (truncated && limits?.omitReplacedMessages && boundary) {
    const replaced = selectedRows.filter(boundary.replaces);
    if (replaced.length > 0) {
      omittedRow = replaced[0];
      replacedCount = replaced.length;
      serializedBytes -= replaced.reduce((bytes, row) => bytes + row.serialized_bytes, 0);
      selectedRows = selectedRows.filter((row) => !boundary.replaces(row));
    }
  }
  return {
    selectedRows,
    skippedRows,
    serializedBytes,
    truncated,
    omittedRow,
    replacedCount,
    boundaryReserved: reserved !== undefined,
  };
}

export function selectBoundedContextStart(
  messages: readonly AgentMessage[],
  maxBytes: number | undefined,
  tokenBudget: number | undefined,
  measure: (index: number) => { bytes: number; tokens: number },
  options: { enforceTokenBudget?: boolean } = {},
): number {
  let bytes = 2;
  let tokens = 0;
  let cut = messages.length;
  let exceedsLimit = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const size = measure(index);
    bytes += size.bytes + 1;
    tokens += size.tokens;
    if (maxBytes !== undefined && bytes > maxBytes) {
      exceedsLimit = true;
      break;
    }
    if (tokenBudget !== undefined && tokens > tokenBudget) {
      if (maxBytes === undefined) {
        exceedsLimit = true;
        break;
      }
      continue;
    }
    if (index === 0 || messages[index]!.role === "user") {
      cut = index;
    }
  }
  if (
    !exceedsLimit &&
    (!options.enforceTokenBudget || tokenBudget === undefined || tokens <= tokenBudget)
  ) {
    return 0;
  }
  for (const frame of classifyToolUseResultPairing(messages)) {
    if (frame.startIndex >= cut) {
      break;
    }
    for (const occurrence of frame.occurrences) {
      if (occurrence.sourceResultIndex !== undefined && occurrence.sourceResultIndex >= cut) {
        cut = occurrence.sourceResultIndex + 1;
        while (cut < messages.length && messages[cut]?.role !== "user") {
          cut++;
        }
      }
    }
  }
  return cut;
}
