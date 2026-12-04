import type {
  SessionMember,
  SessionMemberPermissionLevel,
} from "../../packages/gateway-protocol/src/schema/sessions-sharing.js";
import {
  readResidentUserProfileAliases,
  readResidentUserProfileId,
} from "../state/user-profile-list.js";

export type SessionMemberProfile = {
  present: boolean;
  access?: SessionMemberPermissionLevel;
};

type MemberAccess = (identityId: string) => SessionMemberPermissionLevel | undefined;

const levels = ["read", "suggest", "send"] as const;
const notMember: SessionMemberProfile = Object.freeze({ present: false });

export function higherSessionMemberAccess(
  current: SessionMemberPermissionLevel | undefined,
  next: SessionMemberPermissionLevel | undefined,
) {
  return next && (!current || levels.indexOf(next) > levels.indexOf(current)) ? next : current;
}

/** The person a stored member row grants: its merge head, or the raw ID for non-profile members. */
export function sessionMemberProfileId(identityId: string): string {
  return readResidentUserProfileId(identityId) ?? identityId;
}

/**
 * Session member rows keep their raw profile IDs. A person holds a membership through any row
 * whose profile was merged into theirs, and the highest stored access among those rows wins.
 * Rows of other identities resolve through the resident profile catalog only when present.
 */
export function readSessionMemberProfile(
  profileId: string | undefined,
  memberIds: Iterable<string> | undefined,
  access?: MemberAccess,
): SessionMemberProfile {
  if (!profileId || !memberIds) {
    return notMember;
  }
  let present = false;
  let level: SessionMemberPermissionLevel | undefined;
  for (const identityId of memberIds) {
    if (identityId === profileId || sessionMemberProfileId(identityId) === profileId) {
      present = true;
      level = higherSessionMemberAccess(level, access?.(identityId));
    }
  }
  return present ? (level ? { present, access: level } : { present }) : notMember;
}

/**
 * One row per person, keyed by merge head: the earliest grant's evidence with the highest access.
 * Rows are listed in their stored order.
 */
export function projectSessionMemberProfiles(members: readonly SessionMember[]): SessionMember[] {
  const people = new Map<string, SessionMember>();
  for (const member of members) {
    const identityId = sessionMemberProfileId(member.identityId);
    const previous = people.get(identityId);
    const first = previous && previous.addedAt <= member.addedAt ? previous : member;
    const access = higherSessionMemberAccess(previous?.access, member.access);
    people.set(identityId, {
      identityId,
      addedBy: first.addedBy,
      addedAt: first.addedAt,
      ...(access ? { access } : {}),
    });
  }
  return [...people.values()];
}

/** Fact snapshots keyed by raw member IDs; see {@link readSessionMemberProfile}. */
export function readSessionMemberFacts(
  profileId: string | undefined,
  facts:
    | {
        membership?: ReadonlySet<string> | readonly string[];
        memberAccess?: Readonly<Record<string, SessionMemberPermissionLevel>>;
      }
    | undefined,
): SessionMemberProfile {
  const memberAccess = facts?.memberAccess;
  return readSessionMemberProfile(
    profileId,
    facts?.membership,
    memberAccess && ((identityId) => memberAccess[identityId]),
  );
}

/**
 * Membership lookups that cannot enumerate rows probe each of the person's profile aliases.
 * One read-only synchronous fan-out only; prepare again after awaits or profile changes.
 */
export function prepareSessionMemberProfile(
  profileId: string | undefined,
  aliases?: ReadonlySet<string>,
): (isMember: (identityId: string) => boolean, access?: MemberAccess) => SessionMemberProfile {
  let callerAliases = aliases;
  return (isMember, access) => {
    if (!profileId) {
      return notMember;
    }
    callerAliases ??= readResidentUserProfileAliases(profileId);
    let present = false;
    let level: SessionMemberPermissionLevel | undefined;
    for (const identityId of callerAliases.has(profileId)
      ? callerAliases
      : [profileId, ...callerAliases]) {
      if (isMember(identityId)) {
        present = true;
        level = higherSessionMemberAccess(level, access?.(identityId));
      }
    }
    return present ? (level ? { present, access: level } : { present }) : notMember;
  };
}
