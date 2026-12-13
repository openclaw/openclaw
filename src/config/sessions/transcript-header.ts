import { randomUUID } from "node:crypto";
import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sqliteSessionFileMarkerMatchesSession } from "./legacy-sqlite-marker.js";
import type { InheritedTranscriptMessage } from "./session-transcript-anchor-read.types.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";
import {
  selectSessionTranscriptTreePathNodes,
  scanSessionTranscriptTree,
} from "./transcript-tree.js";
import type { SessionEntry } from "./types.js";
import { CURRENT_SESSION_VERSION } from "./version.js";

export function createSessionTranscriptHeader(
  params: {
    sessionId?: string;
    /** Copied history retains its original model projection policy. */
    version?: number;
    cwd?: string;
    /** Source transcript lineage recorded on forked transcript headers. */
    parentSession?: string;
    /** Copied events whose paths are already counted by the source transcript or its sources. */
    inheritedThrough?: readonly string[];
    /** Stable timestamp shared with sibling records written in the same operation. */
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

/** Event ids whose paths a copied transcript inherited; see `inheritedThrough`. */
export function readInheritedThrough(header: unknown): string[] {
  const value = asOptionalRecord(header)?.inheritedThrough;
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
}

export function readInheritedTranscriptEntrySource(
  entry: Pick<SessionEntry, "sessionId" | "forkSource"> | undefined,
  { sessionId, messageId, idempotencyKey }: InheritedTranscriptMessage,
  readHeader: () => unknown,
  readAnchor: (id: string) => TranscriptEntryAnchor | undefined,
  readCopiedNavigation: (tips: string[]) => Iterable<unknown>,
  readStoredKey: () => string | null | undefined,
) {
  const source = entry?.forkSource;
  if (!source || entry.sessionId !== sessionId) {
    return undefined;
  }
  const row = asOptionalRecord(readHeader());
  if (row?.type !== "session" || row.id !== sessionId) {
    return undefined;
  }
  if (
    typeof row.parentSession === "string"
      ? row.parentSession !== source.sessionId &&
        !sqliteSessionFileMarkerMatchesSession(row.parentSession, source.sessionId)
      : !source.entryId
  ) {
    return undefined;
  }
  const through = readInheritedThrough(row);
  if (!through.length) {
    return undefined;
  }
  const message = readAnchor(messageId);
  const tips = through.map(readAnchor);
  let copied: boolean;
  if (message && tips.every((tip) => tip !== undefined)) {
    copied = tips.some(
      (tip) =>
        message.rawSeq <= tip.rawSeq && message.activeMessagePosition <= tip.activeMessagePosition,
    );
  } else {
    const tree = scanSessionTranscriptTree(readCopiedNavigation(through));
    copied = through.some((tip) =>
      selectSessionTranscriptTreePathNodes(tree, tip).some((node) => node.id === messageId),
    );
  }
  return copied && (message?.idempotencyKey ?? readStoredKey()) === idempotencyKey
    ? source
    : undefined;
}

/** Retained header fallback for the session's creation boundary. */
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

/** The prior transcript owns its workspace; caller context covers an unset row. */
export function resolveResetBoundaryHeaderCwd(
  priorEntry: { spawnedCwd?: string; spawnedWorkspaceDir?: string },
  fallbackCwd: string,
): string {
  return priorEntry.spawnedCwd ?? priorEntry.spawnedWorkspaceDir ?? fallbackCwd;
}
