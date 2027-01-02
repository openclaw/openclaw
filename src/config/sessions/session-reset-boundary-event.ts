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
import { selectSessionTranscriptLeafControlledPath } from "./transcript-tree.js";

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

export function isConversationClear(event: unknown): boolean {
  const record = asOptionalRecord(event);
  return (
    record?.type === "reset" &&
    (record.reason === "new" || record.reason === "reset") &&
    record.firstKeptEntryId === undefined
  );
}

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

function projectLatestBoundaryWindow(
  entries: readonly unknown[],
  currentSessionOnly: boolean,
): unknown[] {
  const currentEntryIds = currentSessionOnly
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

export function buildSessionResetBoundaryEvent(
  params: {
    events: readonly unknown[];
    boundaryId?: string;
  } & SessionResetBoundaryRequest,
): SessionResetBoundaryEvent {
  const entries = params.events.filter((event) => isRecord(event) && event.type !== "session");
  const activeEntries = selectSessionTranscriptLeafControlledPath(entries) ?? entries;
  const keptEntries =
    params.context === "preserve-tail"
      ? selectRecentUserAssistantReplayRecords(
          projectLatestBoundaryWindow(
            activeEntries,
            params.reason === "idle" || params.reason === "daily",
          ),
        )
      : [];
  return createSessionResetBoundaryEvent({
    boundaryId: params.boundaryId,
    reason: params.reason,
    parentId: recordId(activeEntries.at(-1)) ?? null,
    firstKeptEntryId: recordId(keptEntries[0]),
    hasEntry: (id) => params.events.some((event) => recordId(event) === id),
  });
}

export function createSessionResetBoundaryEvent(params: {
  boundaryId?: string;
  reason: SessionResetBoundaryReason;
  parentId: string | null;
  firstKeptEntryId?: string;
  hasEntry: (id: string) => boolean;
}): SessionResetBoundaryEvent {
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
    ...(params.firstKeptEntryId ? { firstKeptEntryId: params.firstKeptEntryId } : {}),
  };
}
