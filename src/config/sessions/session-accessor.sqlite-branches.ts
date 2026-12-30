import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { LruCache } from "../../infra/lru-cache.js";
import { estimateRetainedDataSize } from "../../infra/retained-data-size.js";
import {
  readSqliteDatabaseScopedWriteTokenForPath,
  readSqliteDatabaseWriteTokenForPath,
  sqliteSessionIdWriteScope,
} from "../../infra/sqlite-database-admission.js";
import { sessionChanges, type SessionRowChange } from "../../sessions/session-row-changes.js";
import type { SessionBranchSummary } from "./session-accessor.types.js";
import type { SessionBranchSummarySnapshot } from "./session-history-read.types.js";
import { readCommittedTranscriptPrefix } from "./session-transcript-authority.js";
import { collectSessionEntryLookupKeys } from "./store-entry.js";

export type {
  SessionBranchSummaryReadResult,
  SessionBranchSummaryWorkerResult,
} from "./session-history-read.types.js";

const SESSION_BRANCH_CACHE_MAX_ENTRIES = 64;
export const SESSION_BRANCH_CACHE_MAX_BYTES = 8 * 1024 * 1024;

type SessionBranchCacheEntry = SessionBranchSummarySnapshot & {
  writeToken: string | undefined;
  scopedWriteToken?: string;
};

type RetainedBranchSummary = {
  snapshot: SessionBranchCacheEntry;
  branchBytes: number;
  approximateBytes: number;
};

export type SessionBranchSummaryReadRequest = {
  database: { agentId: string; path: string };
  sessionKey: string;
  previous?: SessionBranchSummarySnapshot;
  paged?: boolean;
};
const sessionBranchCache = new LruCache<RetainedBranchSummary>(SESSION_BRANCH_CACHE_MAX_ENTRIES, {
  maxBytes: SESSION_BRANCH_CACHE_MAX_BYTES,
  sizeOf: (entry) => entry.approximateBytes,
});
let stopTrackingPrefixes: (() => void) | undefined;

function chargedEntry(
  key: string,
  snapshot: SessionBranchCacheEntry,
  branchBytes: number,
): RetainedBranchSummary {
  const metadata = {
    snapshot: { ...snapshot, branches: undefined, scan: undefined, packedBranches: undefined },
    branchBytes,
    approximateBytes: 0,
  };
  return {
    snapshot,
    branchBytes,
    approximateBytes: branchBytes + estimateRetainedDataSize([key, metadata]).approximateBytes,
  };
}

function trackRetainedPrefixes(): void {
  if (sessionBranchCache.size === 0) {
    stopTrackingPrefixes?.();
    stopTrackingPrefixes = undefined;
  } else {
    stopTrackingPrefixes ??= sessionChanges.subscribeFacts(trackBranchPrefix);
  }
}

function retainBranches(key: string, entry: RetainedBranchSummary, replace = false): void {
  // Reject one oversized result before LRU insertion, preserving other conversations.
  if (entry.approximateBytes > SESSION_BRANCH_CACHE_MAX_BYTES) {
    sessionBranchCache.delete(key);
  } else if (replace) {
    sessionBranchCache.replaceExisting(key, entry);
  } else {
    sessionBranchCache.set(key, entry);
  }
  trackRetainedPrefixes();
}

function trackBranchPrefix(change: SessionRowChange): void {
  if (!("sessionKey" in change) || change.scope !== "transcript" || !change.storePath) {
    return;
  }
  const key = sessionBranchCacheKey(change.storePath, change.sessionKey);
  const retained = sessionBranchCache.peek(key);
  if (!retained) {
    return;
  }
  const cached = retained.snapshot;
  if (
    !(cached.appendSafe || cached.scan) ||
    !cached.source ||
    !cached.generation ||
    cached.maxSeq === null
  ) {
    return;
  }
  const prefix = readCommittedTranscriptPrefix(
    change,
    { sessionId: cached.source.sessionId, generation: cached.generation, rawSeq: cached.maxSeq },
    cached.source.databaseIdentity,
  );
  const kept = cached.maxSeq + (cached.scan ? 1 : 0);
  if (prefix && prefix.rawSeq !== null && prefix.rawSeq >= kept) {
    retainBranches(
      key,
      chargedEntry(
        key,
        {
          ...cached,
          generation: prefix.generation,
          writeToken: undefined,
          scopedWriteToken: undefined,
        },
        retained.branchBytes,
      ),
      true,
    );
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

function cloneBranchSnapshot(snapshot: SessionBranchCacheEntry): SessionBranchCacheEntry {
  return {
    ...snapshot,
    branches: cloneSessionBranchSummaries(snapshot.branches),
    ...(snapshot.source ? { source: { ...snapshot.source } } : {}),
  };
}

export function readCachedSessionBranchSummaries(
  databasePath: string,
  sessionKey: string,
  writeToken?: string,
): SessionBranchCacheEntry | undefined {
  const cacheKey = sessionBranchCacheKey(databasePath, sessionKey);
  const retained = sessionBranchCache.get(cacheKey);
  if (!retained) {
    return undefined;
  }
  let cached = retained.snapshot;
  if (
    writeToken !== undefined &&
    cached.writeToken !== writeToken &&
    cached.scopedWriteToken !== undefined &&
    cached.source &&
    branchWriteToken(databasePath, sessionKey, cached.source.sessionId) === cached.scopedWriteToken
  ) {
    cached = { ...cached, writeToken };
    retainBranches(cacheKey, chargedEntry(cacheKey, cached, retained.branchBytes), true);
  }
  return cloneBranchSnapshot(cached);
}

export function cacheSessionBranchSummaries(
  databasePath: string,
  sessionKey: string,
  writeToken: string | undefined,
  snapshot: SessionBranchSummarySnapshot,
  previous?: SessionBranchSummarySnapshot,
): void {
  if (writeToken === undefined) {
    return;
  }
  const scopedWriteToken = snapshot.source
    ? branchWriteToken(databasePath, sessionKey, snapshot.source.sessionId)
    : undefined;
  const cacheKey = sessionBranchCacheKey(databasePath, sessionKey);
  const current = sessionBranchCache.peek(cacheKey)?.snapshot;
  if (
    current &&
    (isSameTranscript(current, snapshot)
      ? (current.maxSeq ?? -1) > (snapshot.maxSeq ?? -1)
      : (current.scan || current.writeToken === undefined) && !isSameTranscript(current, previous))
  ) {
    return;
  }
  const branchSize = estimateRetainedDataSize([snapshot.branches]);
  const entry = chargedEntry(
    cacheKey,
    {
      ...snapshot,
      writeToken,
      scopedWriteToken:
        readSqliteDatabaseWriteTokenForPath(databasePath) === writeToken
          ? scopedWriteToken
          : undefined,
    },
    branchSize.approximateBytes,
  );
  if (branchSize.truncated || entry.approximateBytes > SESSION_BRANCH_CACHE_MAX_BYTES) {
    if (snapshot.packedBranches) {
      const packed = { ...snapshot, branches: [] };
      advanceSessionBranchScan(databasePath, sessionKey, previous, packed);
      return;
    }
    const isPosition = current?.scan || (current && current.writeToken === undefined);
    if (!isPosition || !isSameTranscript(current, snapshot)) {
      sessionBranchCache.delete(cacheKey);
      trackRetainedPrefixes();
    }
    return;
  }
  entry.snapshot = cloneBranchSnapshot(entry.snapshot);
  retainBranches(cacheKey, entry);
}

function isSameTranscript(
  left: SessionBranchSummarySnapshot,
  right: SessionBranchSummarySnapshot | undefined,
): boolean {
  return (
    left.generation === right?.generation &&
    left.source?.sessionId === right.source?.sessionId &&
    left.source?.databaseIdentity === right.source?.databaseIdentity
  );
}

function headlineRowsLeft(snapshot: SessionBranchSummarySnapshot | undefined): number {
  const search = snapshot?.headlineSearch;
  return search ? (search.through ?? snapshot.maxSeq ?? 0) - search.after : 0;
}

export function advanceSessionBranchScan(
  databasePath: string,
  sessionKey: string,
  previous: SessionBranchSummarySnapshot | undefined,
  progress: SessionBranchSummarySnapshot,
): SessionBranchSummarySnapshot {
  const key = sessionBranchCacheKey(databasePath, sessionKey);
  const current = sessionBranchCache.peek(key)?.snapshot;
  const seq = current?.maxSeq ?? -1;
  const reached =
    seq > (progress.maxSeq ?? -1) ||
    (seq === (progress.maxSeq ?? -1) &&
      headlineRowsLeft(current) <= headlineRowsLeft(progress) &&
      (current?.scan?.length ?? 0) >= (progress.scan?.length ?? 0));
  const movedOn =
    current &&
    (isSameTranscript(current, progress)
      ? current.scan
        ? !(progress.scan || progress.packedBranches) || reached
        : progress.scan
          ? !previous || previous.scan || seq > (previous.maxSeq ?? -1)
          : reached
      : !isSameTranscript(current, previous));
  if (movedOn) {
    return cloneBranchSnapshot(current);
  }
  const packed = progress.packedBranches ? [progress.packedBranches] : progress.scan;
  const bytes = packed
    ? packed.reduce((total, chunk) => total + chunk.byteLength, 0)
    : estimateRetainedDataSize([progress.branches]).approximateBytes;
  const entry = chargedEntry(key, { ...progress, writeToken: undefined }, bytes);
  if (entry.approximateBytes <= SESSION_BRANCH_CACHE_MAX_BYTES) {
    retainBranches(key, entry);
  } else if (progress.scan && !(current?.scan && isSameTranscript(current, progress))) {
    sessionBranchCache.delete(key);
    trackRetainedPrefixes();
  }
  return progress;
}

export function invalidateSessionBranchCache(
  databasePath: string,
  sessionIds: readonly string[],
): void {
  const selected = new Set(uniqueStrings(sessionIds));
  for (const key of sessionBranchCache.keys()) {
    const snapshot = sessionBranchCache.peek(key)!.snapshot;
    if (
      key.startsWith(`${databasePath}\0`) &&
      snapshot.source &&
      selected.has(snapshot.source.sessionId)
    ) {
      sessionBranchCache.delete(key);
    }
  }
  trackRetainedPrefixes();
}
