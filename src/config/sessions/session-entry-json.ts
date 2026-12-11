import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import { decodeQueuedOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.codec.js";
import { exactToolGrant } from "../../shared/tool-grant.js";
import { projectSessionEntryNumericSnapshot } from "./session-entry-numeric-snapshot.js";
import { projectCanonicalSessionEntryShape } from "./store-entry-shape.js";
import type { SessionEntry } from "./types.js";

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
export function admitCanonicalSessionEntry(value: Record<string, unknown>): SessionEntry {
  const marker = value.cronRunContinuation;
  let admitted = value;
  if (isRecord(marker)) {
    if (marker.exactToolGrant !== undefined) {
      throw new Error("Invalid stored cron continuation grant");
    }
    if (marker.exact !== undefined) {
      if (!isRecord(marker.exact) || !isStringArray(marker.exact.toolsAllow)) {
        throw new Error("Invalid exact tool list on stored cron continuation");
      }
      const { toolsAllow, ...continuation } = marker.exact;
      admitted = {
        ...value,
        cronRunContinuation: {
          ...continuation,
          lifecycleRevision: marker.lifecycleRevision,
          toolsAllow: [],
          exactToolGrant: exactToolGrant(toolsAllow),
        },
      };
    }
  }
  const entry = projectCanonicalSessionEntryShape(admitted);
  if (value.delegatedOperatorSource !== undefined) {
    entry.delegatedOperatorSource = decodeQueuedOperatorRecoverySource(
      value.delegatedOperatorSource,
    );
  }
  return { ...entry, ...projectSessionEntryNumericSnapshot(entry) };
}

export function parseCanonicalSqliteSessionEntry(row: SessionEntryJsonRow): SessionEntry | null {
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
