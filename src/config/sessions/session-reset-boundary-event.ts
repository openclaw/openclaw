import { randomUUID } from "node:crypto";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import {
  isPendingBackgroundResultMessage,
  projectPlacedBackgroundResultMessage,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import {
  collectSessionContextEntryFact,
  iterateSessionContextEntryFacts,
  type SessionContextEntryFact,
} from "../../../packages/agent-core/src/harness/session/session.js";
import type { SessionTreeEntry } from "../../../packages/agent-core/src/harness/types.js";
import {
  selectRecentUserAssistantReplayRecords,
  selectTrailingAssistantReplies,
} from "./transcript-replay.js";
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
  withExcluded = false,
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
      const fact = collectSessionContextEntryFact(row);
      rows.set(withExcluded ? { ...fact, excluded: false } : fact, row);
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
            resultEntryId: row.id,
            message: projectPlacedBackgroundResultMessage(row.message),
          }
        : row;
    },
  );
  return currentEntryIds
    ? projected.filter((entry) => currentEntryIds.has(recordId(entry)))
    : projected;
}

/** Reads a stored event with its message content, which reset reads leave out. */
export type ResetEventReader = (id: string) => unknown;

/**
 * The first entry an automatic reset carries over. Scheduled results or a long tool turn can push
 * the last user message out of the recent tail, which then keeps nothing. A daily reset can fall
 * between a question and its answer, so it carries over the replies that close the chat instead.
 * The carried range brings back messages excluded from context, so closingRecords must show them.
 */
export function selectResetTailStart(
  records: readonly unknown[],
  reason: SessionResetBoundaryReason,
  readEvent?: ResetEventReader,
  closingRecords: () => readonly unknown[] = () => records,
): string | undefined {
  const [recent] = selectRecentUserAssistantReplayRecords(records);
  if (recent || reason !== "daily") {
    return recordId(recent);
  }
  return recordId(
    selectTrailingAssistantReplies(closingRecords(), (record) => {
      if (!readEvent) {
        return record;
      }
      // A placed background result carries its marker's ID; its text is in the result entry.
      const resultId = readNonBlankString(asOptionalRecord(record)?.resultEntryId);
      const event = asOptionalRecord(readEvent(resultId ?? recordId(record)!));
      return resultId && isPendingBackgroundResultMessage(event?.message)
        ? { ...event, message: projectPlacedBackgroundResultMessage(event.message) }
        : event;
    })[0],
  );
}

export function buildSessionResetBoundaryEvent(
  params: {
    events: readonly unknown[];
    boundaryId?: string;
    readEvent?: ResetEventReader;
  } & SessionResetBoundaryRequest,
): SessionResetBoundaryEvent {
  const entries = params.events.filter((event) => isRecord(event) && event.type !== "session");
  const activeEntries = selectSessionTranscriptLeafControlledPath(entries) ?? entries;
  const currentSessionOnly = params.reason === "idle" || params.reason === "daily";
  const firstKeptEntryId =
    params.context === "preserve-tail"
      ? selectResetTailStart(
          projectLatestBoundaryWindow(activeEntries, currentSessionOnly),
          params.reason,
          params.readEvent,
          () => projectLatestBoundaryWindow(activeEntries, currentSessionOnly, true),
        )
      : undefined;
  return createSessionResetBoundaryEvent({
    boundaryId: params.boundaryId,
    reason: params.reason,
    parentId: recordId(activeEntries.at(-1)) ?? null,
    firstKeptEntryId,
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
