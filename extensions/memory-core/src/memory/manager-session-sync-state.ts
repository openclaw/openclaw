import type {
  SessionEntrySummary,
  SessionFileState,
  SessionTranscriptCorpusEntry,
} from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import {
  isCronRunSessionKey,
  isDreamingNarrativeSessionStoreKey,
} from "openclaw/plugin-sdk/session-key-runtime";
import { isActiveMemoryRecallSession } from "../active-memory-recall-session.js";
import type { MemorySourceFileStateRow } from "./manager-source-state.js";

const CRON_SESSION_KEY = /^agent:[^:]+:cron:/i;

export type MemorySessionStartupFileState =
  | SessionFileState
  | Pick<SessionFileState, "absPath" | "path">;

export function isMemorySessionIndexable(
  entry: Pick<
    SessionTranscriptCorpusEntry,
    "generatedByDreamingNarrative" | "generatedByCronRun" | "sessionKind"
  > &
    Partial<Pick<SessionTranscriptCorpusEntry, "sessionId" | "sessionKey" | "pluginOwnerId">> &
    Partial<Pick<SessionEntrySummary, "lineOriginClasses">>,
  archivedSessionKey?: string,
): boolean {
  return !(
    entry.generatedByDreamingNarrative ||
    entry.generatedByCronRun ||
    isActiveMemoryRecallSession({
      sessionId: entry.sessionId,
      pluginOwnerId: entry.pluginOwnerId,
      sessionKey: entry.sessionKey ?? archivedSessionKey,
    }) ||
    entry.sessionKind === "cron" ||
    entry.sessionKind === "heartbeat" ||
    (archivedSessionKey !== undefined &&
      (isDreamingNarrativeSessionStoreKey(archivedSessionKey) ||
        isCronRunSessionKey(archivedSessionKey) ||
        archivedSessionKey.endsWith(":heartbeat"))) ||
    (entry.lineOriginClasses !== undefined &&
      entry.lineOriginClasses.length > 0 &&
      entry.lineOriginClasses.every((originClass) => originClass === "system"))
  );
}

export function selectRetainedChatWindows(
  entries: readonly SessionTranscriptCorpusEntry[],
): SessionTranscriptCorpusEntry[] {
  const liveSessionKeys = new Set(
    entries.flatMap((entry) =>
      entry.artifactKind === "active-session" && entry.sessionKey ? [entry.sessionKey] : [],
    ),
  );
  return entries.flatMap((entry) => {
    if (entry.artifactKind !== "retained-session") {
      return [entry];
    }
    if (
      !entry.sessionKey ||
      !liveSessionKeys.has(entry.sessionKey) ||
      CRON_SESSION_KEY.test(entry.sessionKey)
    ) {
      return [];
    }
    return [{ ...entry, sessionFile: `${entry.sessionFile}#${entry.sessionId}` }];
  });
}

export function resolveUnchangedSessionState(
  entry: SessionTranscriptCorpusEntry,
  indexed: MemorySourceFileStateRow | undefined,
): SessionFileState | undefined {
  const revisionMs = entry.transcriptUpdatedAtMs;
  if (
    !indexed ||
    revisionMs === undefined ||
    entry.updatedAtMs === undefined ||
    !indexed.hash.startsWith(`sqlite:${revisionMs}:`) ||
    Number(indexed.mtime) !== entry.updatedAtMs
  ) {
    return undefined;
  }
  return {
    absPath: entry.sessionFile,
    path: indexed.path,
    mtimeMs: entry.updatedAtMs,
    revisionMs,
    size: Number(indexed.size),
  };
}

export function resolveMemorySessionStartupState(params: {
  files: MemorySessionStartupFileState[];
  existingRows?: MemorySourceFileStateRow[] | null;
}): { dirtyFiles: string[]; hasStaleIndexedPaths: boolean } {
  const existingRows = params.existingRows ?? [];
  const indexedRows = new Map(existingRows.map((row) => [row.path, row]));
  const activePaths = new Set(params.files.map((file) => file.path));
  const dirtyFiles: string[] = [];
  for (const file of params.files) {
    const existing = indexedRows.get(file.path);
    if (!existing || existing.hash === "" || !("size" in file)) {
      dirtyFiles.push(file.absPath);
      continue;
    }
    const indexedMtimeMs = Number(existing.mtime);
    const indexedSize = Number(existing.size);
    if (
      !Number.isFinite(indexedMtimeMs) ||
      !Number.isFinite(indexedSize) ||
      file.size !== indexedSize ||
      file.mtimeMs !== indexedMtimeMs ||
      (file.revisionMs !== undefined && !existing.hash.startsWith(`sqlite:${file.revisionMs}:`))
    ) {
      dirtyFiles.push(file.absPath);
    }
  }
  return {
    dirtyFiles,
    hasStaleIndexedPaths: existingRows.some((row) => !activePaths.has(row.path)),
  };
}

export function resolveMemorySessionSyncPlan(params: {
  needsFullReindex: boolean;
  files: string[];
  targetSessionFiles: Set<string> | null;
  existingRows?: MemorySourceFileStateRow[] | null;
  sessionPathForFile: (file: string) => string;
}) {
  const activePaths = params.targetSessionFiles
    ? null
    : new Set(params.files.map((file) => params.sessionPathForFile(file)));
  const existingRows = activePaths === null ? null : (params.existingRows ?? []);
  return {
    activePaths,
    existingRows,
    indexAll: params.needsFullReindex || Boolean(params.targetSessionFiles),
  };
}
