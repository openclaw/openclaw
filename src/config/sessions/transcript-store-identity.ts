import { getPostgresPhysicalFactsForPath } from "../../infra/database-engine/physical-facts.js";
import { getSqliteDatabaseAdmissionIdentityForPath } from "../../infra/sqlite-database-admission.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";

/** Match admitted aliases without probing paths or admitting a new database. */
export function sameSessionTranscriptStorePath(
  left: string | undefined,
  right: string | undefined,
): boolean {
  if (left === right) {
    return true;
  }
  if (!left || !right) {
    return false;
  }
  const leftIdentity = getSqliteDatabaseAdmissionIdentityForPath(left);
  const rightIdentity = getSqliteDatabaseAdmissionIdentityForPath(right);
  if (!leftIdentity || !rightIdentity) {
    return false;
  }
  // The registry gate keeps PostgreSQL fact reads on already admitted paths.
  const leftPostgres = getPostgresPhysicalFactsForPath(left);
  const rightPostgres = getPostgresPhysicalFactsForPath(right);
  if (leftPostgres || rightPostgres) {
    return Boolean(
      leftPostgres &&
      rightPostgres &&
      leftPostgres.namespace === rightPostgres.namespace &&
      leftPostgres.storeId === rightPostgres.storeId,
    );
  }
  return (
    leftIdentity.key === rightIdentity.key && leftIdentity.birthtime === rightIdentity.birthtime
  );
}

/** Match a transcript within its already selected session store. */
export function matchesSessionTranscriptRef(
  source: { sessionKey?: string; sessionId?: string },
  sessionKey: string,
  sessionId: string,
): boolean {
  return source.sessionKey === sessionKey && source.sessionId === sessionId;
}

/** Match the exact physical transcript captured by a session-scoped lifecycle writer. */
export function matchesSessionTranscriptAddress(
  source:
    | { agentId?: string; sessionKey?: string; sessionId?: string; storePath?: string }
    | undefined,
  target: { agentId: string; sessionKey: string; sessionId: string; storePath: string },
): boolean {
  return Boolean(
    source &&
    source.agentId === target.agentId &&
    matchesSessionTranscriptRef(source, target.sessionKey, target.sessionId) &&
    sameSessionTranscriptStorePath(source.storePath, target.storePath),
  );
}

export function findSessionTranscriptPrefixAnchor(
  anchor: TranscriptEntryAnchor,
  view: {
    sessionId: string;
    version: Readonly<SessionTranscriptContextVersion> | undefined;
    branch: readonly { id: string }[];
  },
): number {
  const { version } = view;
  if (
    view.sessionId !== anchor.sessionId ||
    !version ||
    version.generation !== anchor.generation ||
    version.rawSeq === null ||
    version.rawSeq < anchor.rawSeq
  ) {
    return -1;
  }
  return view.branch.findIndex((entry) => entry.id === anchor.entryId);
}
