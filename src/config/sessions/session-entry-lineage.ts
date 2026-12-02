import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import type { TelegramPostingRestriction } from "../../channels/telegram-posting-restrictions.types.js";
import type { InternalSessionEntryCore, SessionEntry } from "./types.js";

/** Host-only lineage for the user entry copied when a tool call forks its requester. */
export type SessionEntryWithForkRequesterInput = InternalSessionEntryCore & {
  forkRequesterUserEntryId?: string;
};

/** True when this entry's transcript began as a copy of a parent (actual forkSource ancestry or the legacy/thread-settled marker). */
export function sessionEntryForkedFromParent(
  entry: Pick<SessionEntry, "forkedFromParent" | "forkSource"> | undefined,
): boolean {
  return entry?.forkSource !== undefined || entry?.forkedFromParent === true;
}

/** Direct operator forks and the channel /fork command; automatic thread inheritance is not a chat fork. */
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

/** Each inherited constraint still applies when a scheduled occurrence adds its own. */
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

/** A logical child retains its original constraints through reset and stale full-row writes. */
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

/**
 * Opaque position before a chat's first message. It derives from the chat's first transcript,
 * which same-key rotations retain in order, so a key deleted and created again names a new start.
 */
export function resolveSessionHistoryStart(
  entry: Pick<SessionEntry, "sessionId" | "usageFamilySessionIds">,
): string {
  const origin = entry.usageFamilySessionIds?.[0] ?? entry.sessionId;
  return `start:${createHash("sha256").update(origin).digest("base64url").slice(0, 32)}`;
}
