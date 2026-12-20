import { isDeepStrictEqual } from "node:util";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import type { TelegramPostingRestriction } from "../../channels/telegram-posting-restrictions.types.js";
import { resolveForkConversationScope } from "../../sessions/session-conversation-scope.js";
import { isSameSessionOccurrence } from "./session-archive-undo.js";
import type {
  InternalSessionEntry,
  InternalSessionEntryCore,
  InternalSessionForkSource,
  SessionEntry,
} from "./types.js";

export type SessionEntryWithForkRequesterInput = InternalSessionEntryCore & {
  forkRequesterUserEntryId?: string;
};

export function resolveBackgroundContinuation(
  parent: Pick<InternalSessionEntry, "sessionId" | "$backgroundTurn"> | undefined,
  key: string,
  entry: Pick<InternalSessionEntry, "sessionId" | "lifecycleRevision" | "forkSource">,
) {
  const turn = parent?.$backgroundTurn;
  return parent &&
    turn &&
    entry.forkSource &&
    turn.key === key &&
    isSameSessionOccurrence({ sessionId: parent.sessionId }, entry.forkSource) &&
    isSameSessionOccurrence({ sessionId: turn.sourceId }, entry.forkSource) &&
    isSameSessionOccurrence(turn, entry)
    ? turn
    : undefined;
}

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

export function isExplicitChatFork(
  key: string,
  via: SessionEntry["createdVia"],
  spawnDepth: number | undefined,
): boolean {
  return (
    !spawnDepth && (via === "operator" || (via === "channel" && /^agent:[^:]+:fork:/u.test(key)))
  );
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
  | "inheritedTelegramPostingRestrictions"
  | "inheritedToolPolicyVersion"
  | "inheritedToolPolicySource"
  | "delegatedOperatorSource"
  | "inheritedToolAllow"
  | "inheritedToolDeny"
  | "delegatedToolPolicy"
>;

export function inheritTelegramPostingLimits(
  parent: Pick<SessionEntry, "inheritedTelegramPostingRestrictions"> | undefined,
  occurrence?: { telegramPostingRestrictions?: readonly TelegramPostingRestriction[] },
) {
  const inherited = parent?.inheritedTelegramPostingRestrictions;
  const scheduled = occurrence?.telegramPostingRestrictions;
  if (!inherited?.length || !scheduled?.length) {
    return inherited?.length ? inherited : scheduled;
  }
  return [
    ...inherited,
    ...scheduled.filter((rule) => !inherited.some((prior) => isDeepStrictEqual(rule, prior))),
  ];
}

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
    ...(entry?.delegatedOperatorSource
      ? { delegatedOperatorSource: structuredClone(entry.delegatedOperatorSource) }
      : {}),
    ...(entry?.inheritedTelegramPostingRestrictions
      ? { inheritedTelegramPostingRestrictions: entry.inheritedTelegramPostingRestrictions }
      : {}),
    ...(entry?.inheritedToolAllow ? { inheritedToolAllow: [...entry.inheritedToolAllow] } : {}),
    ...(entry?.inheritedToolDeny ? { inheritedToolDeny: [...entry.inheritedToolDeny] } : {}),
  };
}

export function preserveSessionDelegationConstraints<T extends SessionEntry>(
  next: T,
  previous: SessionEntry | undefined,
): T {
  if (!previous?.delegatedOperatorSource && !previous?.inheritedTelegramPostingRestrictions) {
    return next;
  }
  return {
    ...next,
    ...(previous.delegatedOperatorSource && {
      delegatedOperatorSource: previous.delegatedOperatorSource,
    }),
    ...(previous.inheritedTelegramPostingRestrictions && {
      inheritedTelegramPostingRestrictions: previous.inheritedTelegramPostingRestrictions,
    }),
  };
}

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
