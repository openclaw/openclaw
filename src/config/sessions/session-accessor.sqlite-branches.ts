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
import type {
  SessionBranchPosition,
  SessionBranchScan,
  SessionBranchSummarySnapshot,
} from "./session-history-read.types.js";
import { readCommittedTranscriptPrefix } from "./session-transcript-authority.js";
import { collectSessionEntryLookupKeys } from "./store-entry.js";

export type {
  SessionBranchSummaryReadResult,
  SessionBranchSummaryWorkerResult,
} from "./session-history-read.types.js";

const SESSION_BRANCH_CACHE_MAX_ENTRIES = 64;
const SESSION_BRANCH_CACHE_MAX_BYTES = 8 * 1024 * 1024;

type BranchPosition = Pick<SessionBranchSummarySnapshot, "generation" | "maxSeq" | "source">;

type SessionBranchCacheEntry = SessionBranchSummarySnapshot & {
  writeToken: string | undefined;
  scopedWriteToken?: string;
  parts?: SessionBranchScan["parts"];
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
  scan?: SessionBranchPosition & { parts?: readonly string[] };
  maxRows?: number;
  stop?: Int32Array<SharedArrayBuffer>;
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
    snapshot: { ...snapshot, branches: undefined, parts: undefined },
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
    !(cached.appendSafe || cached.parts) ||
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
  if (prefix && prefix.rawSeq !== null && prefix.rawSeq >= cached.maxSeq) {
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
  if (!retained || retained.snapshot.parts) {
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
  sent?: BranchPosition,
): void {
  if (writeToken === undefined) {
    return;
  }
  const scopedWriteToken = snapshot.source
    ? branchWriteToken(databasePath, sessionKey, snapshot.source.sessionId)
    : undefined;
  const cacheKey = sessionBranchCacheKey(databasePath, sessionKey);
  const current = sessionBranchCache.peek(cacheKey)?.snapshot;
  if (current?.parts && !supersedesScan(current, snapshot, sent)) {
    return;
  }
  const branchSize = estimateRetainedDataSize([snapshot.branches]);
  if (branchSize.truncated || branchSize.approximateBytes > SESSION_BRANCH_CACHE_MAX_BYTES) {
    if (!current?.parts) {
      sessionBranchCache.delete(cacheKey);
      trackRetainedPrefixes();
    }
    return;
  }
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
  if (entry.approximateBytes <= SESSION_BRANCH_CACHE_MAX_BYTES) {
    entry.snapshot = cloneBranchSnapshot(entry.snapshot);
  } else if (current?.parts) {
    return;
  }
  retainBranches(cacheKey, entry);
}

function isSameTranscript(left: BranchPosition, right: BranchPosition): boolean {
  return (
    left.generation === right.generation &&
    left.source?.sessionId === right.source?.sessionId &&
    left.source?.databaseIdentity === right.source?.databaseIdentity
  );
}

function wasSent(current: BranchPosition, sent: BranchPosition | undefined): boolean {
  return sent !== undefined && isSameTranscript(current, sent) && current.maxSeq === sent.maxSeq;
}

function supersedesScan(
  current: BranchPosition,
  next: BranchPosition,
  sent: BranchPosition | undefined,
): boolean {
  return (
    wasSent(current, sent) ||
    (isSameTranscript(current, next) && (current.maxSeq ?? -1) <= (next.maxSeq ?? -1))
  );
}

export function readSessionBranchScan(
  databasePath: string,
  sessionKey: string,
): SessionBranchScan | undefined {
  const cached = sessionBranchCache.get(sessionBranchCacheKey(databasePath, sessionKey))?.snapshot;
  return cached?.source && cached.parts
    ? {
        source: cached.source,
        generation: cached.generation,
        maxSeq: cached.maxSeq,
        parts: cached.parts,
      }
    : undefined;
}

export function advanceSessionBranchScan(
  databasePath: string,
  sessionKey: string,
  sent: BranchPosition | undefined,
  scan: SessionBranchScan,
): SessionBranchScan {
  const key = sessionBranchCacheKey(databasePath, sessionKey);
  const kept = readSessionBranchScan(databasePath, sessionKey);
  if (kept && !supersedesScan(kept, scan, sent)) {
    return kept;
  }
  const list = kept ? undefined : sessionBranchCache.peek(key)?.snapshot;
  if (list && !wasSent(list, sent)) {
    return scan;
  }
  const partSizes = scan.parts.map((part) => part.buffer.byteLength);
  const entry = chargedEntry(
    key,
    { ...scan, branches: [], writeToken: undefined },
    partSizes.reduce(
      (bytes, size) => bytes + size,
      estimateRetainedDataSize([partSizes]).approximateBytes,
    ),
  );
  if (
    entry.approximateBytes <= SESSION_BRANCH_CACHE_MAX_BYTES ||
    (kept && !isSameTranscript(kept, scan))
  ) {
    retainBranches(key, entry);
  }
  return scan;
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
