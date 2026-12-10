import { createSessionActorMemoryCollaborationState } from "./session-actor-memory-collaboration-state.js";
import {
  selectSessionActorMemoryWindow,
  type SessionActorMemoryState,
} from "./session-actor-memory-state.js";
import {
  hasValidSessionEntryIdentity,
  normalizeSessionEntryTimestamp,
} from "./session-entry-json.js";
import { preserveSessionDelegationConstraints } from "./session-entry-lineage.js";
import { preserveCreationStamp, preserveSessionAssigner } from "./session-entry-provenance.js";
import { resolveSessionWindowCreatedAt } from "./session-window-created-at.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

/** Apply logical-node preservation before selecting the actor's transcript window. */
export function installSessionActorMemoryEntry(
  state: SessionActorMemoryState,
  entry: SessionEntry,
  options: {
    providerReviewMutation?: boolean;
    consumePendingReset?: boolean;
    preserveVisibility?: boolean;
  } = {},
): SessionEntry {
  const previous = state.hot.entry;
  let next: SessionEntry = normalizeSessionEntryTimestamp({ ...entry, incognito: true });
  if (!hasValidSessionEntryIdentity(next)) {
    throw new Error("Refusing invalid memory session entry identity");
  }
  if (next.owner && previous?.owner) {
    next.owner = preserveSessionAssigner(next.owner, previous.owner);
  }
  next = preserveCreationStamp(next, previous);
  next = preserveSessionDelegationConstraints(next, previous);
  next.createdAt ??= previous?.updatedAt ?? Date.now();
  const sameWindow = previous?.sessionId === next.sessionId;
  const sameLifecycle = sameWindow && previous?.lifecycleRevision === next.lifecycleRevision;
  if (!options.providerReviewMutation) {
    next.providerReview = sameLifecycle ? previous?.providerReview : undefined;
  }
  if (next.providerReview?.sessionId !== next.sessionId) {
    delete next.providerReview;
  }
  if (!options.consumePendingReset && sameLifecycle && previous?.updatedAt === 0) {
    next.updatedAt = 0;
  }
  if (sameLifecycle && previous?.compactionQualityDegraded) {
    next.compactionQualityDegraded = true;
  }
  const involvement =
    previous?.profileInvolvement ??
    (entry.profileInvolvement?.key === state.hot.target.sessionKey
      ? entry.profileInvolvement
      : undefined);
  if (involvement) {
    next.profileInvolvement = { ...involvement, key: state.hot.target.sessionKey };
  } else {
    delete next.profileInvolvement;
  }
  // Authenticated sources follow this logical node like durable writes; a new node starts without.
  const operatorSources = Object.hasOwn(entry, "operatorSources")
    ? entry.operatorSources
    : previous?.operatorSources;
  if (operatorSources && previous) {
    next.operatorSources = operatorSources;
  } else {
    delete next.operatorSources;
  }
  // Publication never follows a copied transcript; only its lifecycle owner may select an audience.
  delete next.publicShare;
  delete next.pendingShellCalls;
  if (previous && !sameWindow) {
    if (options.preserveVisibility && previous.visibility !== undefined) {
      next.visibility = previous.visibility;
    } else {
      delete next.visibility;
    }
  }
  selectSessionActorMemoryWindow(state, next);
  state.sourceCreatedAt ??= resolveSessionWindowCreatedAt(next, next.updatedAt);
  if (previous && !sameWindow) {
    state.collaboration = createSessionActorMemoryCollaborationState();
    state.hot.members = [];
    state.hot.participants = [];
    delete state.hot.entry!.participants;
    delete state.hot.entry!.participantCount;
  }
  return state.hot.entry!;
}
