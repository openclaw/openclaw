import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { classifyToolUseResultPairing } from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import type { SessionTranscriptBoundedActiveContext } from "./session-accessor.sqlite-contract.js";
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
      };
}

export function selectBoundedContextRows<
  T extends { serialized_bytes: number; prompt_checkpoint?: unknown },
>(
  rows: Iterable<T>,
  headerBytes: number,
  limits?: { maxBytes: number; maxEvents: number },
  boundary?: { serialized_bytes: number; matches: (row: T) => boolean },
): {
  selectedRows: T[];
  /** Superseded prompt checkpoints left out on purpose; every other omission sets truncated. */
  skippedRows: T[];
  serializedBytes: number;
  truncated: boolean;
  omittedRow?: T;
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
  return {
    selectedRows,
    skippedRows,
    serializedBytes,
    truncated,
    omittedRow,
    boundaryReserved: reserved !== undefined,
  };
}

type ContextRow = { event: unknown; activePosition: number };

export function selectBoundedContextNavigation<T extends ContextRow>(
  rows: readonly T[],
  options: {
    parents: ReadonlyMap<string, string | null>;
    leafId: string | null | undefined;
    injected: unknown;
    firstBackgroundId: string | undefined;
    headerOffset: number;
    omittedPosition: number;
    detached: (row: T) => boolean;
    firstPositions: (ids: ReadonlySet<string>) => ReadonlyMap<string, number>;
  },
) {
  const { parents, leafId, injected, firstBackgroundId, headerOffset } = options;
  // Keep storage slots aligned with resident rows and held payloads. Side appends
  // can put a newer turn before its parent, so navigation follows the active path.
  const order = rows.some(
    (row, index) => index > 0 && row.activePosition < rows[index - 1]!.activePosition,
  )
    ? rows
        .map((_, index) => index)
        .toSorted((a, b) => rows[a]!.activePosition - rows[b]!.activePosition)
    : undefined;
  const at = (index: number) => rows[order?.[index] ?? index]!;
  const opaqueParents = new Map<string, string | null>();
  const cuts: { id: string; firstId: string; end: number }[] = [];
  let previousId: string | undefined;
  let hasBackground = false;
  for (let index = 0; index < rows.length; index++) {
    const { event } = at(index);
    const entry = asOptionalRecord(event);
    if (typeof entry?.id !== "string") {
      continue;
    }
    if (
      (entry.type === "compaction" || entry.type === "reset") &&
      typeof entry.firstKeptEntryId === "string"
    ) {
      cuts.push({ id: entry.id, firstId: entry.firstKeptEntryId, end: index });
    }
    // Only a retained result requires a path across an injected compaction.
    // A reset or detached settings alone must never restore earlier history.
    const connect = event !== injected || (hasBackground && entry.type === "compaction");
    const parentId = parents.has(entry.id) ? parents.get(entry.id) : entry.parentId;
    if (
      connect &&
      previousId !== undefined &&
      typeof parentId === "string" &&
      parentId !== previousId
    ) {
      opaqueParents.set(parentId, previousId);
    }
    hasBackground ||= entry.id === firstBackgroundId;
    previousId = entry.id;
  }
  if (leafId && leafId !== previousId) {
    opaqueParents.set(leafId, previousId ?? null);
  }
  const firstKeptRanges: SessionTranscriptBoundedActiveContext["firstKeptRanges"] = new Map();
  if (cuts.length === 0) {
    return { opaqueParents, firstKeptRanges };
  }
  const positions = options.firstPositions(new Set(cuts.map((cut) => cut.firstId)));
  for (const { id, firstId, end } of cuts) {
    const first = positions.get(firstId);
    if (first === undefined || first > at(end).activePosition) {
      continue;
    }
    // A kept anchor may itself be outside the byte window. Find its first
    // surviving descendant before the cut, excluding detached settings.
    let start = 0;
    let upper = end;
    while (start < upper) {
      const middle = Math.floor((start + upper) / 2);
      if (at(middle).activePosition < first) {
        start = middle + 1;
      } else {
        upper = middle;
      }
    }
    while (start < end && options.detached(at(start))) {
      start++;
    }
    firstKeptRanges.set(id, {
      startIndex: start + headerOffset,
      endIndex: end + headerOffset,
      ...(options.omittedPosition >= first ? { truncated: true as const } : {}),
    });
  }
  const firstKeptEventIndexes = order && [
    ...(headerOffset ? [0] : []),
    ...order.map((index) => index + headerOffset),
  ];
  return {
    opaqueParents,
    firstKeptRanges,
    ...(firstKeptEventIndexes && { firstKeptEventIndexes }),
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
