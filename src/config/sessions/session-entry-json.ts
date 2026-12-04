import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { z } from "zod";
import { decodeQueuedOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.codec.js";
import { projectSessionEntryNumericSnapshot } from "./session-entry-numeric-snapshot.js";
import type { SessionLifecycleRestartRequester } from "./session-run-lifecycle-projection.js";
import { projectCanonicalSessionEntryShape } from "./store-entry-shape.js";
import type { InternalSessionEntry, SessionEntry } from "./types.js";

const lifecycleRestartRequesterSchema = z
  .strictObject({
    runId: z.string().min(1).max(4096),
    sessionId: z.string().min(1).max(4096),
    sourceInputId: z.string().min(1).max(4096).optional(),
    sourceRunId: z.string().min(1).max(4096).optional(),
    operatorSource: z.unknown(),
  })
  .refine(
    (requester) => requester.sourceRunId === undefined || requester.sourceRunId === requester.runId,
  );

function decodeLifecycleRestartRequester(value: unknown): SessionLifecycleRestartRequester {
  const parsed = lifecycleRestartRequesterSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error("Session lifecycle restart requester is invalid.");
  }
  const requester = parsed.data;
  return {
    runId: requester.runId,
    sessionId: requester.sessionId,
    ...(requester.sourceInputId !== undefined ? { sourceInputId: requester.sourceInputId } : {}),
    ...(requester.sourceRunId !== undefined ? { sourceRunId: requester.sourceRunId } : {}),
    operatorSource:
      requester.operatorSource === null
        ? null
        : decodeQueuedOperatorRecoverySource(requester.operatorSource),
  };
}

export function hasValidSessionEntryIdentity(entry: {
  sessionId?: unknown;
  updatedAt?: unknown;
}): entry is { sessionId: string; updatedAt: number } {
  return (
    typeof entry.sessionId === "string" &&
    typeof entry.updatedAt === "number" &&
    Number.isFinite(entry.updatedAt)
  );
}

type SessionEntryJsonRow = {
  current_session_id?: string;
  entry_json: string;
  updated_at?: number;
};

/** Identity-only decoding lets migrations inspect legacy fields before canonical admission. */
export function parseSqliteSessionEntryRecord(
  row: SessionEntryJsonRow,
): (Record<string, unknown> & { sessionId: string; updatedAt: number }) | null {
  let record: unknown;
  try {
    record = JSON.parse(row.entry_json);
  } catch {
    return null;
  }
  if (!isRecord(record) || !hasValidSessionEntryIdentity(record)) {
    return null;
  }
  if (
    (row.current_session_id !== undefined && row.current_session_id !== record.sessionId) ||
    (row.updated_at !== undefined && row.updated_at !== record.updatedAt)
  ) {
    return null;
  }
  return record;
}

/** Admit unknown persisted or imported metadata once, before typed consumers use it. */
export function admitCanonicalSessionEntry(value: Record<string, unknown>): InternalSessionEntry {
  const entry: InternalSessionEntry = projectCanonicalSessionEntryShape(value);
  if (value.delegatedOperatorSource !== undefined) {
    entry.delegatedOperatorSource = decodeQueuedOperatorRecoverySource(
      value.delegatedOperatorSource,
    );
  }
  if (value.lifecycleRestartRequester !== undefined) {
    entry.lifecycleRestartRequester = decodeLifecycleRestartRequester(
      value.lifecycleRestartRequester,
    );
  }
  return { ...entry, ...projectSessionEntryNumericSnapshot(entry) };
}

export function parseCanonicalSqliteSessionEntry(
  row: SessionEntryJsonRow,
): InternalSessionEntry | null {
  const record = parseSqliteSessionEntryRecord(row);
  return record ? admitCanonicalSessionEntry(record) : null;
}

export function normalizeSessionEntryTimestamp(entry: SessionEntry): SessionEntry {
  const hasLegacyDeliveryFields = [
    "route",
    "deliveryContext",
    "origin",
    "channel",
    "lastChannel",
    "lastTo",
    "lastAccountId",
    "lastThreadId",
  ].some((key) => key in entry);
  const delivery =
    entry.delivery ?? (hasLegacyDeliveryFields ? undefined : { kind: "none" as const });
  if (asFiniteNumber(entry.updatedAt) !== undefined) {
    if (entry.delivery === delivery) {
      return entry;
    }
    return delivery ? { ...entry, delivery } : entry;
  }
  const updatedAt = asFiniteNumber(entry.sessionStartedAt) ?? Date.now();
  return delivery ? { ...entry, delivery, updatedAt } : { ...entry, updatedAt };
}
