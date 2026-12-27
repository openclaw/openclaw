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

export function sessionMemberProfileId(identityId: string): string {
  return readResidentUserProfileId(identityId) ?? identityId;
}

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
