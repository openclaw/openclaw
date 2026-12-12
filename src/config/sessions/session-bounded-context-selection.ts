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
  // Compaction keeps its complete semantic window independently of replay limits.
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
      };
}

/**
 * The newest contiguous eligible rows must fit together with the canonical header.
 * The latest boundary stands for all history before it, so it is charged with the header and
 * newer rows fill what is left; it is omitted only when it cannot fit with the header at all.
 * Readers restore only the newest system-prompt checkpoint, so a bounded read omits older
 * checkpoints instead of letting them displace conversation rows.
 */
export function selectBoundedContextRows<
  T extends { serialized_bytes: number; prompt_checkpoint?: number | null },
>(
  rows: Iterable<T>,
  headerBytes: number,
  limits?: { maxBytes: number; maxEvents: number },
  boundary?: { serialized_bytes: number; matches: (row: T) => boolean },
): {
  selectedRows: T[];
  serializedBytes: number;
  truncated: boolean;
  boundaryReserved: boolean;
} {
  if (limits && headerBytes > limits.maxBytes) {
    throw new RangeError("Session transcript header exceeds the active-context byte limit");
  }
  const reserved =
    limits && boundary && headerBytes + boundary.serialized_bytes <= limits.maxBytes
      ? boundary
      : undefined;
  const selectedRows: T[] = [];
  let serializedBytes = headerBytes + (reserved?.serialized_bytes ?? 0);
  let truncated = false;
  // Omitted checkpoints still count against the event cap, which the SQL row limit applies.
  let examinedRows = 0;
  let checkpointSelected = false;
  for (const row of rows) {
    if (limits && examinedRows++ >= limits.maxEvents) {
      truncated = true;
      break;
    }
    if (limits && row.prompt_checkpoint === 1) {
      if (checkpointSelected) {
        continue;
      }
      checkpointSelected = true;
    }
    const bytes = reserved?.matches(row) ? 0 : row.serialized_bytes;
    if (limits && serializedBytes + bytes > limits.maxBytes) {
      truncated = true;
      break;
    }
    selectedRows.push(row);
    serializedBytes += bytes;
  }
  return { selectedRows, serializedBytes, truncated, boundaryReserved: reserved !== undefined };
}

/** Shared cut policy; cold readers measure payloads lazily from newest to oldest. */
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
      // A token-only selection is for disposable history at a hard request boundary.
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
  // Ordinary token pressure still belongs to semantic compaction.
  if (
    !exceedsLimit &&
    (!options.enforceTokenBudget || tokenBudget === undefined || tokens <= tokenBudget)
  ) {
    return 0;
  }
  // Pairing uses the complete navigation, including calls outside the measured suffix.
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
