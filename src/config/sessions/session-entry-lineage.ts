import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { resolveForkConversationScope } from "../../sessions/session-conversation-scope.js";
import type { InternalSessionEntry, InternalSessionForkSource, SessionEntry } from "./types.js";

/** True when this entry's transcript began as a copy of a parent (actual forkSource ancestry or the legacy/thread-settled marker). */
export function sessionEntryForkedFromParent(
  entry: Pick<SessionEntry, "forkedFromParent" | "forkSource"> | undefined,
): boolean {
  return entry?.forkSource !== undefined || entry?.forkedFromParent === true;
}

/**
 * The one builder for a new fork's source. It records the room the fork belongs to: the room the
 * parent key names, else the parent's own recorded room.
 */
export function buildSessionForkSource(
  parent: { sessionKey: string; entry: Pick<InternalSessionEntry, "sessionId" | "forkSource"> },
  entryId?: string,
): InternalSessionForkSource {
  const conversationScope = resolveForkConversationScope(
    parent.sessionKey,
    parent.entry.forkSource?.conversationScope,
  );
  return {
    sessionKey: parent.sessionKey,
    sessionId: parent.entry.sessionId,
    ...(entryId ? { entryId } : {}),
    ...(conversationScope ? { conversationScope } : {}),
  };
}

type SessionParentLink = Pick<
  SessionEntry,
  | "parentSessionKey"
  | "parentSessionId"
  | "parentSessionLifecycleRevision"
  | "spawnedBySenderIsOwner"
  | "spawnedBySessionId"
>;

type SpawnAuthorityReceipt = Pick<
  SessionEntry,
  "spawnedBySessionId" | "parentSessionLifecycleRevision" | "spawnedBySenderIsOwner"
>;

type InheritedSessionToolPolicy = Pick<
  SessionEntry,
  | "inheritedToolPolicyVersion"
  | "inheritedToolPolicySource"
  | "inheritedToolAllow"
  | "inheritedToolDeny"
  | "delegatedToolPolicy"
>;

/** Keep the frozen requester policy and its provenance together across session generations. */
export function preserveSessionInheritedToolPolicy(
  entry: InheritedSessionToolPolicy | undefined,
): InheritedSessionToolPolicy {
  return {
    ...(entry?.delegatedToolPolicy
      ? { delegatedToolPolicy: structuredClone(entry.delegatedToolPolicy) }
      : {}),
    ...(entry?.inheritedToolPolicyVersion
      ? { inheritedToolPolicyVersion: entry.inheritedToolPolicyVersion }
      : {}),
    ...(entry?.inheritedToolPolicySource
      ? { inheritedToolPolicySource: entry.inheritedToolPolicySource }
      : {}),
    ...(entry?.inheritedToolAllow ? { inheritedToolAllow: [...entry.inheritedToolAllow] } : {}),
    ...(entry?.inheritedToolDeny ? { inheritedToolDeny: [...entry.inheritedToolDeny] } : {}),
  };
}

/**
 * Builds a spawned child's authority receipt: the exact parent incarnation and the trusted
 * owner bit of the spawning invocation. A rowless parent records no incarnation and never
 * an owner grant. Explicit undefined values clear a reused child key's previous receipt.
 */
export function buildSpawnAuthorityReceipt(
  parent: Pick<SessionEntry, "sessionId" | "lifecycleRevision"> | undefined,
  requesterSenderIsOwner: boolean | undefined,
): SpawnAuthorityReceipt {
  return {
    spawnedBySessionId: parent?.sessionId,
    parentSessionLifecycleRevision: parent?.lifecycleRevision,
    spawnedBySenderIsOwner: Boolean(parent && requesterSenderIsOwner === true),
  };
}

/** Builds the stored parent link and spawn-time parent authority receipt for a new session. */
export function buildSessionParentLink(params: {
  parentSessionKey?: string;
  parent?: Pick<SessionEntry, "sessionId" | "lifecycleRevision">;
  captureSpawnAuthority: boolean;
  requesterSenderIsOwner?: boolean;
}): Partial<SessionParentLink> {
  return {
    ...(params.parentSessionKey ? { parentSessionKey: params.parentSessionKey } : {}),
    ...(params.parent?.sessionId
      ? {
          parentSessionId: params.parent.sessionId,
          ...(params.captureSpawnAuthority
            ? buildSpawnAuthorityReceipt(params.parent, params.requesterSenderIsOwner)
            : {}),
        }
      : {}),
  };
}

/** Selects parent and spawn lineage that survives an in-place session reset. */
export function preserveSessionLineage(
  entry: SessionEntry | undefined,
): Partial<
  Pick<
    SessionEntry,
    | "spawnedBy"
    | "spawnedBySenderIsOwner"
    | "spawnedBySessionId"
    | "parentSessionKey"
    | "parentSessionId"
    | "parentSessionLifecycleRevision"
    | "forkSource"
    | "forkedFromParent"
    | "spawnDepth"
    | "subagentRole"
    | "subagentControlScope"
    | "blindPrompt"
  >
> &
  InheritedSessionToolPolicy {
  return {
    ...preserveSessionInheritedToolPolicy(entry),
    spawnedBy: entry?.spawnedBy,
    spawnedBySenderIsOwner: entry?.spawnedBySenderIsOwner,
    spawnedBySessionId: entry?.spawnedBySessionId,
    parentSessionKey: entry?.parentSessionKey,
    parentSessionId: entry?.parentSessionId,
    parentSessionLifecycleRevision: entry?.parentSessionLifecycleRevision,
    forkSource: entry?.forkSource,
    forkedFromParent: sessionEntryForkedFromParent(entry) ? true : undefined,
    spawnDepth: entry?.spawnDepth,
    subagentRole: entry?.subagentRole,
    subagentControlScope: entry?.subagentControlScope,
    blindPrompt: entry?.blindPrompt,
  };
}

export function preserveSqliteSameKeySessionRolloverLineage(params: {
  next: SessionEntry;
  previous: SessionEntry;
  sessionKey: string;
}): SessionEntry {
  const previousSessionId = params.previous.sessionId.trim();
  const nextSessionId = params.next.sessionId.trim();
  if (!previousSessionId || !nextSessionId || previousSessionId === nextSessionId) {
    return params.next;
  }
  return {
    ...params.next,
    previousSessionId,
    usageFamilyKey:
      params.next.usageFamilyKey ?? params.previous.usageFamilyKey ?? params.sessionKey,
    usageFamilySessionIds: uniqueStrings([
      ...(params.previous.usageFamilySessionIds ?? []),
      previousSessionId,
      ...(params.next.usageFamilySessionIds ?? []),
      nextSessionId,
    ]),
  };
}
