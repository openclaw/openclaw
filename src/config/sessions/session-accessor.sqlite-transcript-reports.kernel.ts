import { randomUUID } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeUsage } from "../../agents/usage.js";
import { registerNodeSqliteDisposeCallback } from "../../infra/kysely-sync-cache-state.js";
import { createSqliteQueryCache } from "../../infra/kysely-sync.js";
import { LruCache } from "../../infra/lru-cache.js";
import { sqlPublicationAnchor } from "../../infra/sql-connection.js";
import type { AssistantMessage } from "../../llm/types.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { readSessionEntryRow, writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import type { ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import { ensureTranscriptHeader } from "./session-accessor.sqlite-transcript-header.js";
import { appendTranscriptMessageInTransaction } from "./session-accessor.sqlite-transcript-message-append.js";
import type { PreparedTranscriptMessageAppend } from "./session-accessor.sqlite-transcript-message-append.types.js";
import type {
  AbortedSessionTranscriptPartial,
  AbortedSessionTranscriptPartialResult,
  CustomMessageReportAppend,
  PreparedTranscriptReport,
  SelectedTranscriptReport,
  TranscriptReportSelection,
} from "./session-accessor.sqlite-transcript-reports.types.js";
import { appendTranscriptEventInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { assertSessionTranscriptHot } from "./session-cold-storage-state.js";
import { projectSessionUsageSnapshot } from "./session-entry-usage.js";
import {
  hasSettledTranscriptAssistant,
  readCustomReportRunId,
  selectTranscriptReport,
} from "./session-transcript-report-policy.js";
import {
  readIndexedTranscriptReport,
  readTranscriptReportNavigation,
  readTranscriptReportEvent,
} from "./session-transcript-report-read.js";
import type { TranscriptReportRunIndex } from "./session-transcript-report-runs.js";
import { applyAssistantDeliveryDirectives } from "./transcript-assistant-delivery.js";
import { SessionTranscriptWriterClaimReboundError } from "./transcript-write-context.js";
import type { InternalSessionEntry } from "./types.js";

const reportRunIds = createSqliteQueryCache((db) => {
  const ids = new LruCache<string>(4096);
  registerNodeSqliteDisposeCallback(sqlPublicationAnchor(db), () => ids.clear());
  return ids;
});

export function prepareTranscriptReportSelection(
  database: OpenClawAgentDatabase,
  resolved: ResolvedTranscriptScope,
  selection: TranscriptReportSelection,
  generation?: string | null,
  recordRuns?: (index: TranscriptReportRunIndex) => void,
): PreparedTranscriptReport {
  const runId = selection.kind === "custom" ? selection.customRunId : undefined;
  const ids = generation && runId ? reportRunIds(database.db) : undefined;
  const cacheKey = (seq: number) => ids && JSON.stringify([resolved.sessionId, generation, seq]);
  const loadEvent = (seq: number, key: string | undefined) => {
    const event = readTranscriptReportEvent(database, resolved.sessionId, seq);
    const stored = readCustomReportRunId(event);
    if (key && key.length <= 1024 && stored !== undefined && stored.length <= 256) {
      ids?.set(key, stored);
    }
    return { event, stored };
  };
  const readEvent = (seq: number) => {
    const key = cacheKey(seq);
    const known = key ? ids?.get(key) : undefined;
    if (known !== undefined && known !== runId) {
      return undefined;
    }
    return loadEvent(seq, key).event;
  };
  const readRunId = (seq: number) => {
    const key = cacheKey(seq);
    return (key ? ids?.get(key) : undefined) ?? loadEvent(seq, key).stored;
  };
  return (
    (selection.kind === "custom"
      ? readIndexedTranscriptReport(database, resolved.sessionId, selection, readEvent, {
          generation,
          readRunId,
          record: recordRuns,
        })
      : undefined) ??
    selectTranscriptReport(
      readTranscriptReportNavigation(database, resolved.sessionId).facts(),
      readEvent,
      selection,
    )
  );
}

export function appendAbortedSessionTranscriptPartialInTransaction(
  database: OpenClawAgentDatabase,
  resolved: ResolvedTranscriptScope,
  partial: AbortedSessionTranscriptPartial,
  preparedMessage: PreparedTranscriptMessageAppend<Record<string, unknown>>,
  projection?: { scheduleProjectionReconcile: false; onProjectionReconcileNeeded: () => void },
  onEntryUpdated?: (entry: InternalSessionEntry) => void,
): AbortedSessionTranscriptPartialResult {
  assertSessionTranscriptHot(database.db, resolved.sessionId);
  const entry = readSessionEntryRow(database, resolved.sessionKey)?.entry;
  if (
    !entry ||
    entry.sessionId !== resolved.sessionId ||
    (partial.expectedLifecycleRevision !== undefined &&
      entry.lifecycleRevision !== (partial.expectedLifecycleRevision ?? undefined))
  ) {
    throw new SessionTranscriptWriterClaimReboundError();
  }
  const branch = readTranscriptReportNavigation(database, resolved.sessionId).facts();
  if (
    hasSettledTranscriptAssistant(
      branch,
      (seq) => readTranscriptReportEvent(database, resolved.sessionId, seq),
      partial.runId,
    )
  ) {
    return { skipped: true };
  }
  if (
    entry.activeWriterRunId !== undefined &&
    entry.activeWriterRunId !== partial.runId &&
    entry.activeWriterRunId !== partial.previousWriterRunId
  ) {
    throw new SessionTranscriptWriterClaimReboundError();
  }
  const committed = appendTranscriptMessageInTransaction(
    database,
    resolved,
    {
      message: preparedMessage.persistedMessage,
      parentId: branch.appendParentId,
      idempotencyLookup: "scan-assistant",
      now: partial.now,
      useRawWhenLinear: true,
    },
    preparedMessage,
    projection,
  );
  const append = committed?.result;
  if (!append) {
    throw new Error("Aborted assistant partial was not appended");
  }
  if (append.appended) {
    const current = readSessionEntryRow(database, resolved.sessionKey)?.entry;
    if (!current || current.sessionId !== resolved.sessionId) {
      throw new SessionTranscriptWriterClaimReboundError();
    }
    const updatedEntry = writeSessionEntry(
      database,
      resolved.sessionKey,
      {
        ...current,
        ...projectSessionUsageSnapshot(
          normalizeUsage(asOptionalRecord(preparedMessage.persistedMessage.usage)),
          undefined,
        ),
        updatedAt: Math.max(current.updatedAt ?? 0, Date.now()),
      },
      { canonicalPreviousEntry: current },
    );
    onEntryUpdated?.(updatedEntry);
  }
  return {
    skipped: false,
    append,
    lifecycleRevision: entry.lifecycleRevision,
    ...(append.anchor ? { messageSeq: append.anchor.activeMessagePosition + 1 } : {}),
  };
}

export function prepareCustomTranscriptReport(
  selected: CustomMessageReportAppend,
  appendParentId: string | null,
): Extract<SelectedTranscriptReport, { kind: "custom" }> {
  const eventJson = JSON.stringify({
    type: "custom_message",
    ...selected,
    id: randomUUID(),
    parentId: appendParentId,
    timestamp: new Date().toISOString(),
  });
  if (eventJson === undefined) {
    throw new Error("Session transcript report serialization did not produce an event");
  }
  return { kind: "custom", eventJson };
}

export function appendSelectedTranscriptReportInTransaction(
  database: OpenClawAgentDatabase,
  resolved: ResolvedTranscriptScope,
  appendParentId: string | null,
  report: SelectedTranscriptReport,
  projection?: { scheduleProjectionReconcile: false; onProjectionReconcileNeeded: () => void },
  preparedMessage?: PreparedTranscriptMessageAppend<AssistantMessage & { responseId: string }>,
) {
  if (report.kind === "assistant") {
    return appendTranscriptMessageInTransaction(
      database,
      resolved,
      {
        message:
          preparedMessage?.persistedMessage ?? applyAssistantDeliveryDirectives(report.message),
        parentId: appendParentId,
      },
      preparedMessage,
      projection,
    )?.result;
  }
  ensureTranscriptHeader(database, resolved, undefined, projection);
  const event: unknown = JSON.parse(report.eventJson);
  const appended = appendTranscriptEventInTransaction(database, resolved, event, {
    ...projection,
    eventJson: report.eventJson,
  });
  if (!appended) {
    throw new Error("Session transcript report was not appended");
  }
  return undefined;
}

export function readTranscriptReportTimestampMs(timestamp: unknown): number | undefined {
  if (typeof timestamp === "number" && Number.isFinite(timestamp)) {
    return timestamp;
  }
  if (typeof timestamp === "string") {
    const parsed = Date.parse(timestamp);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function advanceUnreadActivityInTransaction(
  database: OpenClawAgentDatabase,
  resolved: ResolvedTranscriptScope,
  noticeAt: number,
): InternalSessionEntry | undefined {
  const current = readSessionEntryRow(database, resolved.sessionKey)?.entry;
  if (!current || current.sessionId !== resolved.sessionId || current.incognito) {
    return undefined;
  }
  if (noticeAt <= (current.lastActivityAt ?? 0)) {
    return undefined;
  }
  return writeSessionEntry(
    database,
    resolved.sessionKey,
    { ...current, lastActivityAt: noticeAt },
    { canonicalPreviousEntry: current },
  );
}
