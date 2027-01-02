import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { isSubagentSessionKey, parseAgentSessionKey } from "../sessions/session-key-utils.js";

export function isSubagentSessionRow(
  key: string,
  entry?: { spawnedBy?: string; category?: string },
): boolean {
  return (
    isSubagentSessionKey(key) ||
    Boolean(
      entry?.spawnedBy &&
      !parseAgentSessionKey(key)?.rest.toLowerCase().startsWith("dashboard:") &&
      !normalizeOptionalString(entry.category),
    )
  );
}

export function isPhantomSessionRow(
  key: string,
  entry?: { sessionId?: string; updatedAt?: number | null },
  parsedKey = parseAgentSessionKey(key),
): boolean {
  return (
    entry?.updatedAt == null &&
    !normalizeOptionalString(entry?.sessionId) &&
    parsedKey?.rest === "sessions"
  );
}

export function isCronSessionDisplayKey(key: string): boolean {
  return /^(?:cron:|agent::*[^:]+:+cron:+[^:])/u.test(normalizeLowercaseStringOrEmpty(key));
}

export function isReservedGitHubPublicationSessionKey(key: string): boolean {
  return /^agent:[^:]+:dashboard:(?:github-publication-[a-f0-9]{32}|github-[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/iu.test(
    key,
  );
}

export function isSystemCreatedSessionRow(row: {
  key: string;
  createdActor?: { type: string };
  createdVia?: string;
  createdSurface?: string;
  label?: string;
  displayName?: string;
  subject?: string;
  classification?: string;
}): boolean {
  if (isCronSessionDisplayKey(row.key)) {
    return false;
  }
  if (row.classification === "github-publication" || row.createdSurface === "github-publication") {
    return true;
  }
  const key = row.key.trim();
  if (key.at(-13) === ":" && /^agent:[^:]+:(?:.+:)?active-memory:[a-f0-9]{12}$/iu.test(key)) {
    return true;
  }
  if (row.classification === "heartbeat") {
    return !(row.label?.trim() || row.displayName?.trim() || row.subject?.trim());
  }
  if (row.createdActor?.type === "system") {
    return true;
  }
  if (row.createdVia !== "run" && row.createdVia !== "internal") {
    return false;
  }
  if (row.createdActor?.type === "human") {
    return false;
  }
  return !(row.label?.trim() || row.displayName?.trim() || row.subject?.trim());
}
