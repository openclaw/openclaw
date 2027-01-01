import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { getSqliteDatabaseAdmissionIdentityForPath } from "../../infra/sqlite-database-admission.js";
import {
  sessionChangeScopeAffectsStoredRows,
  sessionChanges,
} from "../../sessions/session-row-changes.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import {
  readCommittedTranscriptRewrite,
  readPreparedSessionTranscriptChange,
} from "./session-transcript-authority.js";

export type TranscriptRewriteHop = {
  previousGeneration: string;
  generation: string;
  firstChangedSeq: number;
};

type RetainedRewriteHops = {
  identity: string;
  sessionId: string;
  hops: TranscriptRewriteHop[];
};

const MAX_SESSIONS = 256;
const MAX_HOPS = 1024;

const retained = resolveGlobalSingleton(Symbol.for("openclaw.transcriptRewriteContinuity"), () => {
  const hops = new Map<string, RetainedRewriteHops>();
  sessionChanges.subscribeFacts((change) => {
    if ("all" in change) {
      if (sessionChangeScopeAffectsStoredRows(change)) {
        hops.clear();
      }
      return;
    }
    if (change.factsInvalidated) {
      hops.delete(change.sessionKey);
      return;
    }
    const fact = readPreparedSessionTranscriptChange(change);
    if (!fact) {
      return;
    }
    if (fact.kind === "unchanged") {
      return;
    }
    if (fact.kind !== "postimage") {
      hops.delete(change.sessionKey);
      return;
    }
    const committed = readCommittedTranscriptRewrite(change);
    if (!committed || typeof committed.identity !== "string") {
      return;
    }
    const { sessionId, generation, unchangedPrefix, identity } = committed;
    const current = hops.get(change.sessionKey);
    const next =
      current?.sessionId === sessionId && current.identity === identity
        ? current
        : { identity, sessionId, hops: [] as TranscriptRewriteHop[] };
    next.hops.push({
      previousGeneration: unchangedPrefix.previousGeneration,
      generation,
      firstChangedSeq: unchangedPrefix.firstChangedSeq,
    });
    if (next.hops.length > MAX_HOPS) {
      next.hops.splice(0, next.hops.length - MAX_HOPS);
    }
    hops.delete(change.sessionKey);
    hops.set(change.sessionKey, next);
    pruneMapToMaxSize(hops, MAX_SESSIONS);
  });
  return hops;
});

export function readTranscriptRewriteHops(scope: {
  storePath?: string;
  sessionKey?: string;
  sessionId: string;
}): readonly TranscriptRewriteHop[] {
  if (!scope.sessionKey || !scope.storePath) {
    return [];
  }
  const current = retained.get(scope.sessionKey);
  return current?.sessionId === scope.sessionId &&
    getSqliteDatabaseAdmissionIdentityForPath(scope.storePath)?.key === "file:" + current.identity
    ? current.hops
    : [];
}

export function transcriptRewritePreservesCoveredPrefix(params: {
  hops: readonly TranscriptRewriteHop[];
  previousGeneration: string | null;
  currentGeneration: string | null;
  coveredRawSeq: number | undefined;
}): boolean {
  if (params.previousGeneration === params.currentGeneration) {
    return true;
  }
  if (
    typeof params.previousGeneration !== "string" ||
    typeof params.currentGeneration !== "string" ||
    typeof params.coveredRawSeq !== "number" ||
    !Number.isSafeInteger(params.coveredRawSeq)
  ) {
    return false;
  }
  let generation = params.previousGeneration;
  let firstChangedSeq = Infinity;
  const seen = new Set<string>();
  while (generation !== params.currentGeneration) {
    if (seen.has(generation)) {
      return false;
    }
    seen.add(generation);
    const matches = params.hops.filter((hop) => hop.previousGeneration === generation);
    if (matches.length !== 1) {
      return false;
    }
    const hop = matches[0]!;
    firstChangedSeq = Math.min(firstChangedSeq, hop.firstChangedSeq);
    generation = hop.generation;
  }
  return firstChangedSeq > params.coveredRawSeq;
}
