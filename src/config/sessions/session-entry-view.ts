import { isDeepStrictEqual } from "node:util";
import { readRunFailureNotice } from "../../shared/run-failure-notice.js";
import type { InternalSessionEntry, SessionEntry } from "./types.js";

type EntryView = Partial<Omit<SessionEntry, "lifecycleRevision" | "archivedAt">> &
  Pick<InternalSessionEntry, "lastRunId"> & {
    lifecycleRevision?: string | null;
    archivedAt?: number | null;
  };

export function captureSessionEntryView(
  entry: EntryView | undefined,
  fields: readonly (keyof EntryView)[],
) {
  const selectedFields = [...fields];
  const read = (value: EntryView | undefined) =>
    value &&
    selectedFields.map((field) =>
      field === "lifecycleRevision" || field === "archivedAt"
        ? (value[field] ?? null)
        : value[field],
    );
  const expected = structuredClone(read(entry));
  return Object.freeze({
    matches: (current: EntryView | undefined) => isDeepStrictEqual(expected, read(current)),
  });
}

export function sessionEntryViewPrecondition(
  entry: Pick<SessionEntry, "sessionId" | "lifecycleRevision">,
) {
  return {
    expectedSessionId: entry.sessionId,
    expectedLifecycleRevision: entry.lifecycleRevision ?? null,
  };
}

export function sessionEntryMatchesSelectedTranscript(
  entry: Pick<SessionEntry, "sessionId"> & { archived?: boolean },
  selected: { sessionId?: string },
): boolean {
  return (
    Boolean(selected.sessionId) &&
    entry.sessionId === selected.sessionId &&
    entry.archived === false
  );
}

export function sessionEntryMatchesScopedAccess(
  entry: Pick<SessionEntry, "sessionId"> & { archived?: boolean },
  access: { expectedSessionId?: string },
): boolean {
  return (
    access.expectedSessionId === undefined ||
    sessionEntryMatchesSelectedTranscript(entry, { sessionId: access.expectedSessionId })
  );
}

export function validateSessionPurgePrecondition(request: {
  expectedSessionId?: string | null;
  deleteTranscript?: boolean;
}) {
  if (!request.expectedSessionId?.trim() || request.deleteTranscript !== undefined) {
    return "Permanent purge requires an exact expectedSessionId and cannot be combined with deleteTranscript.";
  }
  return undefined;
}

export function pendingSessionFailure<T extends { runId: string; sessionId?: string }>(
  event: T | undefined,
  sessionId: string | undefined,
) {
  return event && sessionId && event.sessionId === sessionId ? event : undefined;
}

export function omitPendingSessionFailure(messages: unknown[], pending: { runId: string }) {
  return messages.filter((message) => readRunFailureNotice(message)?.runId !== pending.runId);
}
