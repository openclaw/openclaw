import { isDeepStrictEqual } from "node:util";
import type { SessionRowFacts } from "../../sessions/session-row-changes.js";
import type {
  SessionEntryPlaceholder,
  SessionSharingEntry,
} from "./session-accessor.sqlite-entry-cache.types.js";
import {
  attachSessionEntrySnapshots,
  sessionEntrySnapshotColumnsDefinition,
  type SessionEntryProjection,
} from "./session-entry-snapshot-values.js";
import type { SessionMember } from "./session-membership-facts.types.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export type PreparedSessionEntryPredicate = {
  entry: SessionEntry | undefined;
  matches: (entry: SessionEntry | undefined) => boolean;
  state: "acquiring" | "current" | "unknown" | "changed";
  revision: number;
  pending: Set<object>;
  projection?: SessionEntryProjection;
};

export function projectSessionEntryPredicatePostimage(
  predicate: PreparedSessionEntryPredicate,
  entry: SessionEntry | undefined,
  fullEntry?: SessionEntry,
): { entry: SessionEntry | undefined; known: boolean } {
  const projection = predicate.projection;
  if (!entry || projection === undefined) {
    return { entry, known: true };
  }
  const snapshots = projection === "full" || (projection !== "list" && projection.length > 0);
  const selected = snapshots ? fullEntry : entry;
  if (!selected) {
    return { entry: undefined, known: false };
  }
  const needsProjection =
    projection !== "full" &&
    sessionEntrySnapshotColumnsDefinition.some(
      ([field]) =>
        Object.hasOwn(selected, field) && (projection === "list" || !projection.includes(field)),
    );
  return {
    entry: needsProjection
      ? attachSessionEntrySnapshots({ ...selected }, {}, projection)
      : selected,
    known: true,
  };
}

export type CommittedSessionSharingFacts = {
  entry: SessionSharingEntry | undefined;
  placeholder?: SessionEntryPlaceholder;
  membership: ReadonlySet<string>;
  memberAccess?: Readonly<Record<string, NonNullable<SessionMember["access"]>>>;
};

export type SessionSharingAcquisition = {
  invalidated: boolean;
  entry?: SessionSharingEntry;
  sessionId?: string;
  membership: Map<string, boolean>;
  membershipPostimage?: ReadonlySet<string>;
  memberAccess?: Record<string, NonNullable<SessionMember["access"]>>;
  memberAccessPostimage?: CommittedSessionSharingFacts["memberAccess"];
};

export type PreparedSessionSharingRead = {
  followLifecycle?: boolean;
  followTranscript?: boolean;
  predicate?: PreparedSessionEntryPredicate;
  pending: Set<object>;
  facts: CommittedSessionSharingFacts | undefined;
  lastPublishedEntry?: SessionSharingEntry;
  pendingEntries?: Map<object, SessionSharingEntry>;
  acquisition?: SessionSharingAcquisition;
  generation?: {
    initiallyAbsent?: true;
    current:
      | Pick<
          SessionSharingEntry,
          "sessionId" | "lifecycleRevision" | "permissionMode" | "toolOverrides"
        >
      | null
      | undefined;
  };
};

export type SessionSharingRetentionRequest = {
  databaseIdentity: string;
  sessionKey: string;
  followLifecycle?: boolean;
  followTranscript?: boolean;
  predicate?: PreparedSessionEntryPredicate;
} & (
  | { acquiring: true }
  | (CommittedSessionSharingFacts & { generation?: PreparedSessionSharingRead["generation"] })
);

export function publishRetainedSessionEntryPredicate(
  read: PreparedSessionSharingRead,
  entry: SessionEntry | undefined,
  known: boolean,
  options?: { preserveMatchingEntry?: boolean; fullEntry?: SessionEntry },
): void {
  const predicate = read.predicate;
  if (!predicate) {
    return;
  }
  if (predicate.state === "changed") {
    return;
  }
  const postimage = projectSessionEntryPredicatePostimage(predicate, entry, options?.fullEntry);
  const postimageKnown = known && postimage.known;
  if (predicate.state === "acquiring" && predicate.revision === 0) {
    predicate.entry = postimage.entry;
    predicate.revision += 1;
    if (!postimageKnown) {
      predicate.state = "unknown";
    }
    return;
  }
  let matches: boolean | undefined;
  try {
    matches = postimageKnown ? predicate.matches(postimage.entry) : undefined;
  } catch {}
  if (matches === undefined) {
    predicate.revision += 1;
    predicate.state = "unknown";
  } else if (!matches) {
    predicate.revision += 1;
    predicate.state = "changed";
  } else if (!options?.preserveMatchingEntry) {
    predicate.entry = postimage.entry;
  }
}

export function revokePreparedSessionEntryPredicate(read: PreparedSessionSharingRead): void {
  if (read.predicate) {
    read.predicate.state = "changed";
    read.predicate.revision += 1;
  }
}

export function projectSessionEntryPredicateChange(
  predicate: Pick<PreparedSessionEntryPredicate, "entry">,
  change: SessionRowFacts,
): SessionEntry | undefined {
  const entry = predicate.entry;
  if (!entry) {
    return undefined;
  }
  switch (change.kind) {
    case "owner":
      return entry.sessionId === change.sessionId &&
        (entry.lifecycleRevision ?? null) === change.lifecycleRevision
        ? { ...entry, owner: change.owner }
        : undefined;
    case "participants":
      return change.projectionChanged === false
        ? entry
        : change.projection
          ? { ...entry, participants: undefined, participantCount: undefined, ...change.projection }
          : undefined;
    case "category":
      return entry.sessionId === change.sessionId
        ? { ...entry, category: change.category ?? undefined }
        : undefined;
    case "member":
      return entry.sessionId === change.sessionId ? entry : undefined;
    default:
      return undefined;
  }
}

export function publishRetainedSessionGeneration(
  read: PreparedSessionSharingRead,
  entry: SessionSharingEntry | undefined,
  known: boolean,
) {
  const generation = read.generation;
  if (generation?.initiallyAbsent) {
    if (generation.current === null) {
      generation.current = known ? (entry ?? null) : undefined;
    }
    return;
  }
  if (!generation?.current) {
    return;
  }
  if (!known) {
    generation.current = undefined;
  } else if (
    !entry ||
    generation.current.sessionId !== entry.sessionId ||
    generation.current.lifecycleRevision !== entry.lifecycleRevision
  ) {
    generation.current = null;
  } else if (
    generation.current.permissionMode !== entry.permissionMode ||
    !isDeepStrictEqual(generation.current.toolOverrides, entry.toolOverrides)
  ) {
    generation.current = entry;
  }
}

export function reconcileSessionSharingAcquisition(
  acquisition: SessionSharingAcquisition,
  snapshot: CommittedSessionSharingFacts,
): CommittedSessionSharingFacts {
  if (
    acquisition.invalidated ||
    (acquisition.sessionId !== undefined && acquisition.sessionId !== snapshot.entry?.sessionId) ||
    (acquisition.entry !== undefined &&
      acquisition.entry.lifecycleRevision !== snapshot.entry?.lifecycleRevision)
  ) {
    throw new Error("Session sharing acquisition is no longer current");
  }
  const membership = new Set(acquisition.membershipPostimage ?? snapshot.membership);
  const memberAccess = {
    ...(acquisition.membershipPostimage
      ? acquisition.memberAccessPostimage
      : snapshot.memberAccess),
  };
  for (const [identityId, present] of acquisition.membership) {
    delete memberAccess[identityId];
    if (present && acquisition.memberAccess?.[identityId]) {
      memberAccess[identityId] = acquisition.memberAccess[identityId];
    }
    if (present) {
      membership.add(identityId);
    } else {
      membership.delete(identityId);
    }
  }
  return { ...snapshot, entry: acquisition.entry ?? snapshot.entry, membership, memberAccess };
}

export function recordAcquiringSessionEntry(
  acquisition: SessionSharingAcquisition | undefined,
  entry: SessionSharingEntry | undefined,
  previous: Pick<SessionSharingEntry, "sessionId" | "lifecycleRevision"> | undefined,
): void {
  if (!acquisition) {
    return;
  }
  if (
    !entry ||
    !previous ||
    previous.sessionId !== entry.sessionId ||
    previous.lifecycleRevision !== entry.lifecycleRevision ||
    (acquisition.sessionId !== undefined && acquisition.sessionId !== entry.sessionId) ||
    (acquisition.entry !== undefined &&
      acquisition.entry.lifecycleRevision !== entry.lifecycleRevision)
  ) {
    acquisition.invalidated = true;
    return;
  }
  acquisition.entry = entry;
  acquisition.sessionId = entry.sessionId;
}

export function recordAcquiringSessionMember(
  acquisition: SessionSharingAcquisition,
  member: Extract<SessionRowFacts, { kind: "member" }>,
): void {
  if (acquisition.sessionId !== undefined && acquisition.sessionId !== member.sessionId) {
    acquisition.invalidated = true;
  }
  acquisition.sessionId = member.sessionId;
  acquisition.membership.set(member.identityId, member.present);
  acquisition.memberAccess ??= {};
  delete acquisition.memberAccess[member.identityId];
  if (member.present && member.access) {
    acquisition.memberAccess[member.identityId] = member.access;
  }
}

export function updateSessionSharingField(
  facts: CommittedSessionSharingFacts,
  change: Extract<SessionRowFacts, { kind: "member" | "owner" | "category" }>,
): CommittedSessionSharingFacts {
  if (facts.entry?.sessionId !== change.sessionId) {
    return facts;
  }
  if (change.kind === "owner") {
    return (facts.entry.lifecycleRevision ?? null) === change.lifecycleRevision
      ? { ...facts, entry: { ...facts.entry, owner: change.owner } }
      : facts;
  }
  if (change.kind === "category") {
    return { ...facts, entry: { ...facts.entry, category: change.category ?? undefined } };
  }
  const membership = new Set(facts.membership);
  if (change.present) {
    membership.add(change.identityId);
  } else {
    membership.delete(change.identityId);
  }
  const memberAccess = { ...facts.memberAccess };
  delete memberAccess[change.identityId];
  if (change.present && change.access) {
    memberAccess[change.identityId] = change.access;
  }
  return { ...facts, membership, memberAccess };
}
