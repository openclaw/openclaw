import { randomUUID } from "node:crypto";
import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { CURRENT_SESSION_VERSION } from "./version.js";

export function createSessionTranscriptHeader(
  params: {
    sessionId?: string;
    version?: number;
    cwd?: string;
    parentSession?: string;
    inheritedThrough?: readonly string[];
    timestamp?: string;
  } = {},
) {
  return {
    type: "session",
    version: params.version ?? CURRENT_SESSION_VERSION,
    id: params.sessionId ?? randomUUID(),
    timestamp: params.timestamp ?? new Date().toISOString(),
    cwd: params.cwd ?? process.cwd(),
    ...(params.parentSession ? { parentSession: params.parentSession } : {}),
    ...(params.inheritedThrough?.length ? { inheritedThrough: [...params.inheritedThrough] } : {}),
  };
}

export function readInheritedThrough(header: unknown): string[] {
  const value = asOptionalRecord(header)?.inheritedThrough;
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
}

export function readSessionTranscriptHeaderStartedAt(
  value: unknown,
  sessionId: string,
): number | undefined {
  const header = asOptionalRecord(value);
  if (
    header?.type !== "session" ||
    (typeof header.id === "string" && header.id.trim() && header.id !== sessionId)
  ) {
    return undefined;
  }
  const timestamp = header.timestamp;
  const parsed =
    typeof timestamp === "number"
      ? timestamp
      : typeof timestamp === "string" && timestamp.trim()
        ? Date.parse(timestamp)
        : undefined;
  const timestampMs = asDateTimestampMs(parsed);
  return timestampMs !== undefined && timestampMs >= 0 ? timestampMs : undefined;
}

export function resolveResetBoundaryHeaderCwd(
  priorEntry: { spawnedCwd?: string; spawnedWorkspaceDir?: string },
  fallbackCwd: string,
): string {
  return priorEntry.spawnedCwd ?? priorEntry.spawnedWorkspaceDir ?? fallbackCwd;
}
