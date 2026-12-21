import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { selectResetKeptEntries } from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import {
  resolveTranscriptStandInThresholdBytes,
  SOURCE_PAGE_MAX_BYTES,
} from "../../gateway/session-transcript-source-pages.js";
import {
  MAX_OVERSIZED_TRANSCRIPT_RECORD_BYTES,
  oversizedTranscriptStandIn,
} from "../../sessions/transcript-display-row.js";
import {
  projectSessionTranscriptTerminalEvidence,
  type SessionTranscriptTerminalEvidence,
} from "../../sessions/transcript-terminal-model.js";
import type { SessionActorMemoryWindow } from "./session-actor-memory-state.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import { isVisibleHistoryNonMessageEvent } from "./session-history-visibility.js";
import {
  hasTranscriptMessage,
  shouldProjectActiveEvent,
} from "./session-transcript-projection-append.js";
import {
  scanSessionTranscriptTree,
  selectSessionTranscriptActiveEntries,
  type SessionTranscriptTreeNode,
} from "./transcript-tree.js";

export type SessionActorMemoryHistoryRow = SessionActorMemoryWindow["events"][number] & {
  node: SessionTranscriptTreeNode<unknown> | undefined;
  activePosition: number;
  messagePosition: number | null;
  serializedBytes: number;
};

export function memoryHistoryDisplayRowBytes(row: SessionActorMemoryHistoryRow, threshold: number) {
  return row.serializedBytes > threshold
    ? MAX_OVERSIZED_TRANSCRIPT_RECORD_BYTES
    : row.serializedBytes;
}

export function memoryHistoryDisplayEvent(row: SessionActorMemoryHistoryRow, threshold: number) {
  if (row.serializedBytes <= threshold) {
    return row.event;
  }
  const record = isRecord(row.event) ? row.event : undefined;
  const payload = isRecord(record?.message) ? record.message : undefined;
  return oversizedTranscriptStandIn({
    id: row.node?.id,
    parentId: row.node?.parentId,
    type: record?.type === "message" ? "message" : undefined,
    role: typeof payload?.role === "string" ? payload.role : undefined,
  });
}

export function createSessionActorMemoryHistoryNavigation(
  window: SessionActorMemoryWindow,
  includeTerminalModel = false,
) {
  const tree = scanSessionTranscriptTree(window.events.map((row) => row.event));
  const nodes = new Map(tree.nodes.map((node) => [window.events[node.index], node]));
  let messagePosition = 0;
  const active = selectSessionTranscriptActiveEntries({
    entries: window.events,
    recordOf: (row) => row.event,
    tree,
    failClosedOnInvalidLeafControl: true,
  })
    .filter((row) => shouldProjectActiveEvent(row.event))
    .map((row, activePosition): SessionActorMemoryHistoryRow => ({
      rawSeq: row.rawSeq,
      event: row.event,
      eventJson: row.eventJson,
      createdAt: row.createdAt,
      searchOrder: row.searchOrder,
      node: nodes.get(row),
      activePosition,
      messagePosition: hasTranscriptMessage(row.event) ? messagePosition++ : null,
      serializedBytes: Buffer.byteLength(row.eventJson) + 1,
    }));
  const reset = active.findLast((row) => isRecord(row.event) && row.event.type === "reset");
  const firstKeptId = reset && isRecord(reset.event) ? reset.event.firstKeptEntryId : undefined;
  const firstKept =
    typeof firstKeptId === "string"
      ? active.find((row) => isRecord(row.event) && row.event.id === firstKeptId)
      : undefined;
  const candidates =
    reset && firstKept && firstKept.activePosition < reset.activePosition
      ? active
          .slice(firstKept.activePosition, reset.activePosition)
          .flatMap((row) =>
            isIndexedSessionEntry(row.event) && row.event.type === "message"
              ? [{ row, event: row.event }]
              : [],
          )
      : [];
  const retained = new Set(selectResetKeptEntries(candidates.map(({ event }) => event)));
  const keptMessages = candidates.flatMap(({ row, event }) =>
    retained.has(event) && (event.message.role === "user" || event.message.role === "assistant")
      ? [row]
      : [],
  );
  const retainedMessages = candidates.flatMap(({ row, event }) =>
    retained.has(event) && row.messagePosition !== null ? [row] : [],
  );
  const afterReset = reset ? active.slice(reset.activePosition + 1) : active;
  const visibleMessages = [...keptMessages];
  let evidence: SessionTranscriptTerminalEvidence | undefined;
  for (const row of afterReset) {
    if (row.messagePosition !== null) {
      visibleMessages.push(row);
      if (includeTerminalModel) {
        evidence = projectSessionTranscriptTerminalEvidence(row.event, evidence);
      }
    }
  }
  const visibleHistory = [
    ...keptMessages,
    ...(reset ? [reset] : []),
    ...afterReset.filter(
      (row) =>
        row.messagePosition !== null ||
        (isRecord(row.event) && isVisibleHistoryNonMessageEvent(row.event)),
    ),
  ];
  return {
    tree,
    active,
    visibleMessages,
    terminalModel: evidence?.terminalModel ?? null,
    visibleHistory,
    latestResetRawSeq: reset?.rawSeq ?? null,
    latestResetId:
      reset && isRecord(reset.event) && typeof reset.event.id === "string"
        ? reset.event.id
        : undefined,
    keptMessages,
    retainedMessages,
    boundaryActivePosition: reset?.activePosition,
  };
}

export function resolveSessionActorMemoryHistoryStart(
  rows: SessionActorMemoryHistoryRow[],
  start: number,
  end: number,
  maxBytes: number,
  maxMessages: number,
  allowOversized: boolean,
  initialBytes = 0,
  requireComplete = false,
): number {
  let selected = end;
  let bytes = initialBytes;
  const standInAboveBytes = resolveTranscriptStandInThresholdBytes(maxBytes);
  while (selected > start && end - selected < maxMessages) {
    const row = rows[selected - 1]!;
    const rowBytes = memoryHistoryDisplayRowBytes(row, standInAboveBytes);
    if ((!allowOversized || selected < end) && bytes + rowBytes > maxBytes) {
      break;
    }
    bytes += rowBytes;
    selected--;
  }
  if (requireComplete && selected !== start) {
    throw new Error(
      `Transcript history page exceeds the ${SOURCE_PAGE_MAX_BYTES}-byte limit; request a smaller limit`,
    );
  }
  return selected;
}
