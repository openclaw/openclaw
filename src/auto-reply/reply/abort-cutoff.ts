import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SessionAbortTargetCutoff } from "../../config/sessions/session-accessor.types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { MsgContext } from "../templating.js";

export type AbortCutoff = SessionAbortTargetCutoff;

type SessionAbortCutoffEntry = Pick<SessionEntry, "abortCutoffMessageSid" | "abortCutoffTimestamp">;

function buildAbortCutoff(
  messageSid: string | undefined,
  rawTimestamp: unknown,
): AbortCutoff | undefined {
  const timestamp = asFiniteNumber(rawTimestamp);
  return messageSid || timestamp !== undefined ? { messageSid, timestamp } : undefined;
}

export function resolveAbortCutoffFromContext(ctx: MsgContext): AbortCutoff | undefined {
  return buildAbortCutoff(
    normalizeOptionalString(ctx.MessageSidFull) ?? normalizeOptionalString(ctx.MessageSid),
    ctx.Timestamp,
  );
}

export function readAbortCutoffFromSessionEntry(
  entry: SessionAbortCutoffEntry | undefined,
): AbortCutoff | undefined {
  return buildAbortCutoff(
    normalizeOptionalString(entry?.abortCutoffMessageSid),
    entry?.abortCutoffTimestamp,
  );
}

export function hasAbortCutoff(entry: SessionAbortCutoffEntry | undefined): boolean {
  return readAbortCutoffFromSessionEntry(entry) !== undefined;
}

export function applyAbortCutoffToSessionEntry(
  entry: SessionAbortCutoffEntry,
  cutoff: AbortCutoff | undefined,
): void {
  entry.abortCutoffMessageSid = cutoff?.messageSid;
  entry.abortCutoffTimestamp = cutoff?.timestamp;
}

function toNumericMessageSid(value: string): bigint | undefined {
  if (!/^\d+$/.test(value)) {
    return undefined;
  }
  try {
    return BigInt(value);
  } catch {
    return undefined;
  }
}

function toTimestampMessageSid(value: string, timestamp: number): bigint | undefined {
  if (!/^\d{10}\.\d{6}$/.test(value) || Math.round(Number(value) * 1000) !== timestamp) {
    return undefined;
  }
  return toNumericMessageSid(value.replace(".", ""));
}

type MessageCutoffComparison = {
  cutoffMessageSid?: string;
  cutoffTimestamp?: number;
  messageSid?: string;
  timestamp?: number;
};

export function shouldSkipMessageByAbortCutoff(params: MessageCutoffComparison): boolean {
  return isMessageAtOrBeforeAbortCutoff(params) === true;
}

export function isMessageAtOrBeforeAbortCutoff(
  params: MessageCutoffComparison,
): boolean | undefined {
  const cutoffTimestamp = asFiniteNumber(params.cutoffTimestamp);
  const timestamp = asFiniteNumber(params.timestamp);
  const cutoffSid = normalizeOptionalString(params.cutoffMessageSid);
  const currentSid = normalizeOptionalString(params.messageSid);
  if (cutoffSid && currentSid) {
    const cutoffNumeric = toNumericMessageSid(cutoffSid);
    const currentNumeric = toNumericMessageSid(currentSid);
    if (cutoffNumeric !== undefined && currentNumeric !== undefined) {
      return currentNumeric <= cutoffNumeric;
    }
    if (currentSid === cutoffSid) {
      return true;
    }
    if (cutoffTimestamp !== undefined && timestamp === cutoffTimestamp) {
      const cutoffPrecise = toTimestampMessageSid(cutoffSid, cutoffTimestamp);
      const currentPrecise = toTimestampMessageSid(currentSid, timestamp);
      if (cutoffPrecise !== undefined && currentPrecise !== undefined) {
        return currentPrecise <= cutoffPrecise;
      }
    }
  }
  return cutoffTimestamp !== undefined && timestamp !== undefined
    ? timestamp <= cutoffTimestamp
    : undefined;
}

export function shouldPersistAbortCutoff(params: {
  commandSessionKey?: string;
  targetSessionKey?: string;
}): boolean {
  const commandSessionKey = normalizeOptionalString(params.commandSessionKey);
  const targetSessionKey = normalizeOptionalString(params.targetSessionKey);
  if (!commandSessionKey || !targetSessionKey) {
    return true;
  }
  return commandSessionKey === targetSessionKey;
}
