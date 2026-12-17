import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import {
  readSqliteDatabaseScopedWriteTokenForPath,
  readSqliteDatabaseWriteTokenForPath,
  sqliteSessionIdWriteScope,
} from "../../infra/sqlite-database-admission.js";
import { sessionChanges, type SessionRowChange } from "../../sessions/session-row-changes.js";
import { readPreparedSessionEntryPublicationSource } from "./session-accessor.sqlite-entry-cache-publication-state.js";
import type { SessionBranchSummary } from "./session-accessor.types.js";
import type { SessionBranchSummarySnapshot } from "./session-history-read.types.js";
import { readFinalSessionTranscriptProjection } from "./session-transcript-authority.js";
import { collectSessionEntryLookupKeys } from "./store-entry.js";

export type { SessionBranchSummaryReadResult } from "./session-history-read.types.js";

const SESSION_BRANCH_CACHE_MAX_ENTRIES = 64;

type SessionBranchCacheEntry = SessionBranchSummarySnapshot & {
  writeToken: string | undefined;
  scopedWriteToken?: string;
};

export type SessionBranchSummaryReadRequest = {
  database: { agentId: string; path: string };
  sessionKey: string;
  previous?: SessionBranchSummarySnapshot;
};
const sessionBranchCache = new Map<string, SessionBranchCacheEntry>();
let stopTrackingPrefixes: (() => void) | undefined;

function trackBranchPrefix(change: SessionRowChange): void {
  if (!("sessionKey" in change) || change.scope !== "transcript" || !change.storePath) {
    return;
  }
  const key = sessionBranchCacheKey(change.storePath, change.sessionKey);
  const cached = sessionBranchCache.get(key);
  if (!cached?.appendSafe || !cached.source || !cached.generation || cached.maxSeq === null) {
    return;
  }
  const committed = readFinalSessionTranscriptProjection(change);
  if (
    committed?.generation &&
    committed.sessionId === cached.source.sessionId &&
    committed.unchangedPrefix?.previousGeneration === cached.generation &&
    committed.unchangedPrefix.firstChangedSeq > cached.maxSeq &&
    committed.rawSeq !== null &&
    committed.rawSeq >= cached.maxSeq &&
    readPreparedSessionEntryPublicationSource(change).identity === cached.source.databaseIdentity
  ) {
    sessionBranchCache.set(key, {
      ...cached,
      generation: committed.generation,
      writeToken: undefined,
      scopedWriteToken: undefined,
    });
  }
}

function sessionBranchCacheKey(databasePath: string, sessionKey: string): string {
  return `${databasePath}\0${sessionKey}`;
}

function branchWriteToken(databasePath: string, sessionKey: string, sessionId: string) {
  return readSqliteDatabaseScopedWriteTokenForPath(databasePath, [
    ...collectSessionEntryLookupKeys(sessionKey),
    sqliteSessionIdWriteScope(sessionId),
  ]);
}

export function cloneSessionBranchSummaries(branches: readonly SessionBranchSummary[]) {
  return branches.map((branch) => ({ ...branch }));
}

export function readCachedSessionBranchSummaries(
  databasePath: string,
  sessionKey: string,
  writeToken?: string,
): SessionBranchCacheEntry | undefined {
  const cacheKey = sessionBranchCacheKey(databasePath, sessionKey);
  const cached = sessionBranchCache.get(cacheKey);
  if (!cached) {
    return undefined;
  }
  if (
    writeToken !== undefined &&
    cached.writeToken !== writeToken &&
    cached.scopedWriteToken !== undefined &&
    cached.source &&
    branchWriteToken(databasePath, sessionKey, cached.source.sessionId) === cached.scopedWriteToken
  ) {
    cached.writeToken = writeToken;
  }
  sessionBranchCache.delete(cacheKey);
  sessionBranchCache.set(cacheKey, cached);
  return cached;
}

export function cacheSessionBranchSummaries(
  databasePath: string,
  sessionKey: string,
  writeToken: string | undefined,
  snapshot: SessionBranchSummarySnapshot,
): void {
  if (writeToken === undefined) {
    return;
  }
  stopTrackingPrefixes ??= sessionChanges.subscribeFacts(trackBranchPrefix);
  const scopedWriteToken = snapshot.source
    ? branchWriteToken(databasePath, sessionKey, snapshot.source.sessionId)
    : undefined;
  const cacheKey = sessionBranchCacheKey(databasePath, sessionKey);
  sessionBranchCache.delete(cacheKey);
  sessionBranchCache.set(cacheKey, {
    ...snapshot,
    writeToken,
    scopedWriteToken:
      readSqliteDatabaseWriteTokenForPath(databasePath) === writeToken
        ? scopedWriteToken
        : undefined,
  });
  pruneMapToMaxSize(sessionBranchCache, SESSION_BRANCH_CACHE_MAX_ENTRIES);
}

export function invalidateSessionBranchCache(
  databasePath: string,
  sessionIds: readonly string[],
): void {
  const selected = new Set(uniqueStrings(sessionIds));
  for (const [key, snapshot] of sessionBranchCache) {
    if (
      key.startsWith(`${databasePath}\0`) &&
      snapshot.source &&
      selected.has(snapshot.source.sessionId)
    ) {
      sessionBranchCache.delete(key);
    }
  }
  if (sessionBranchCache.size === 0) {
    stopTrackingPrefixes?.();
    stopTrackingPrefixes = undefined;
  }
}
