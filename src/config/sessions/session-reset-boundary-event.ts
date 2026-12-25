import { randomUUID } from "node:crypto";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { projectPlacedBackgroundResultMessage } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import {
  collectSessionContextEntryFact,
  iterateSessionContextEntryFacts,
  type SessionContextEntryFact,
} from "../../../packages/agent-core/src/harness/session/session.js";
import type { SessionTreeEntry } from "../../../packages/agent-core/src/harness/types.js";
import { selectRecentUserAssistantReplayRecords } from "./transcript-replay.js";
import {
  scanSessionTranscriptTree,
  selectSessionTranscriptTreePathNodes,
} from "./transcript-tree.js";

type SessionResetBoundaryReason = "new" | "reset" | "idle" | "daily" | "cron-stale";

export type SessionResetBoundaryRequest =
  | { context: "clear"; reason: Extract<SessionResetBoundaryReason, "new" | "reset"> }
  | {
      context: "preserve-tail";
      reason: Extract<SessionResetBoundaryReason, "reset" | "idle" | "daily" | "cron-stale">;
    };

type SessionResetBoundaryEvent = {
  type: "reset";
  id: string;
  parentId: string | null;
  timestamp: string;
  reason: SessionResetBoundaryReason;
  firstKeptEntryId?: string;
};

function recordId(record: unknown): string | undefined {
  return readNonBlankString(asOptionalRecord(record)?.id);
}

function uniqueBoundaryId(hasEntry: (id: string) => boolean): string {
  for (;;) {
    const id = randomUUID().slice(0, 8);
    if (!hasEntry(id)) {
      return id;
    }
  }
}

export function createSessionResetBoundaryId(): string {
  return randomUUID();
}

export function projectResetTailEntries(
  entries: readonly unknown[],
  reason: SessionResetBoundaryReason,
): unknown[] {
  const currentEntryIds = resetKeepsCurrentSessionOnly(reason)
    ? new Set(
        entries
          .slice(entries.findLastIndex((entry) => asOptionalRecord(entry)?.type === "reset") + 1)
          .map(recordId),
      )
    : undefined;
  const rows = new Map<SessionContextEntryFact, SessionTreeEntry>();
  for (const entry of entries) {
    if (recordId(entry) && typeof asOptionalRecord(entry)?.type === "string") {
      const row = entry as SessionTreeEntry;
      rows.set(collectSessionContextEntryFact(row), row);
    }
  }
  const projected = Array.from(
    iterateSessionContextEntryFacts([...rows.keys()]),
    ({ entry, placement }) => {
      const row = rows.get(entry)!;
      return placement && row.type === "message"
        ? {
            ...rows.get(placement),
            type: "message",
            message: projectPlacedBackgroundResultMessage(row.message),
          }
        : row;
    },
  );
  return currentEntryIds
    ? projected.filter((entry) => currentEntryIds.has(recordId(entry)))
    : projected;
}

export function resetKeepsCurrentSessionOnly(reason: SessionResetBoundaryReason): boolean {
  return reason === "idle" || reason === "daily";
}

export function buildSessionResetBoundaryEvent(
  params: {
    events: readonly unknown[];
    boundaryId?: string;
  } & SessionResetBoundaryRequest,
): SessionResetBoundaryEvent {
  const entries = params.events.filter((event) => isRecord(event) && event.type !== "session");
  const tree = scanSessionTranscriptTree(entries);
  const activePath = selectSessionTranscriptTreePathNodes(tree, tree.leafId);
  const activeEntries =
    activePath.length > 0 || tree.hasLeafControl ? activePath.map((node) => node.entry) : entries;
  const ids = new Set(params.events.map(recordId));
  return createSessionResetBoundaryEvent({
    ...params,
    activeEntries,
    parentId: tree.nodes.length > 0 ? tree.appendParentId : (recordId(entries.at(-1)) ?? null),
    hasEntry: (id) => ids.has(id),
  });
}

export function createSessionResetBoundaryEvent(
  params: {
    activeEntries: readonly unknown[];
    parentId: string | null;
    hasEntry: (id: string) => boolean;
    boundaryId?: string;
  } & SessionResetBoundaryRequest,
): SessionResetBoundaryEvent {
  const keptEntries =
    params.context === "preserve-tail"
      ? selectRecentUserAssistantReplayRecords(
          projectResetTailEntries(params.activeEntries, params.reason),
        )
      : [];
  const firstKeptEntryId = recordId(keptEntries[0]);
  const boundaryId = params.boundaryId?.trim() || uniqueBoundaryId(params.hasEntry);
  if (params.hasEntry(boundaryId)) {
    throw new Error(`Reset boundary ID already exists: ${boundaryId}`);
  }
  return {
    type: "reset",
    id: boundaryId,
    parentId: params.parentId,
    timestamp: new Date().toISOString(),
    reason: params.reason,
    ...(firstKeptEntryId ? { firstKeptEntryId } : {}),
  };
}
