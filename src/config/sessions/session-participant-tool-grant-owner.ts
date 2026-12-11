import { readResidentUserProfileId } from "../../state/user-profile-list.js";
import { patchSessionEntryCore } from "./session-accessor.js";
import type { SessionAccessScope } from "./session-accessor.sqlite-contract.js";
import { resolveSessionParticipantToolGrants } from "./session-participant-tool-grants.js";
import { sessionEntryCommitGuardOptions } from "./session-source-authority.js";
import type { SessionParticipantToolGrant, SessionParticipantToolGrants } from "./types.js";

const MAX_SESSION_PARTICIPANT_TOOL_GRANTS = 256;

export function participantToolGrantPerson(profileId: string): string {
  return readResidentUserProfileId(profileId) ?? profileId;
}

export function listSessionParticipantGrantedTools(
  entry: Parameters<typeof resolveSessionParticipantToolGrants>[0],
  profileId: string,
): string[] {
  const person = participantToolGrantPerson(profileId);
  return [
    ...new Set(
      resolveSessionParticipantToolGrants(entry)
        .filter((grant) => participantToolGrantPerson(grant.profileId) === person)
        .map((grant) => grant.tool),
    ),
  ];
}

export type SessionParticipantToolGrantChange =
  | { kind: "add"; grant: SessionParticipantToolGrant }
  | { kind: "remove"; person: string; tool?: string };

function applyGrantChange(
  grants: SessionParticipantToolGrant[],
  change: SessionParticipantToolGrantChange,
): SessionParticipantToolGrant[] | null {
  if (change.kind === "add") {
    const person = participantToolGrantPerson(change.grant.profileId);
    if (
      grants.some(
        (grant) =>
          grant.tool === change.grant.tool &&
          participantToolGrantPerson(grant.profileId) === person,
      )
    ) {
      return null;
    }
    if (grants.length >= MAX_SESSION_PARTICIPANT_TOOL_GRANTS) {
      throw new Error("This session already has the maximum number of participant tool grants.");
    }
    return [...grants, change.grant];
  }
  const remaining = grants.filter(
    (grant) =>
      participantToolGrantPerson(grant.profileId) !== change.person ||
      (change.tool !== undefined && grant.tool !== change.tool),
  );
  return remaining.length === grants.length ? null : remaining;
}

export async function updateSessionParticipantToolGrants(
  scope: SessionAccessScope,
  params: {
    expectedSessionId: string;
    change: SessionParticipantToolGrantChange;
    assertCurrent: () => void;
  },
): Promise<{ changed: boolean; removed: SessionParticipantToolGrant[] }> {
  let inspected = false;
  let changed = false;
  let removed: SessionParticipantToolGrant[] = [];
  await patchSessionEntryCore(
    scope,
    (entry) => {
      inspected = true;
      if (entry.sessionId !== params.expectedSessionId) {
        throw new Error("session changed before participant tool grant change");
      }
      if (entry.incognito === true) {
        if (params.change.kind === "add") {
          throw new Error("Incognito sessions do not keep participant tool grants.");
        }
        return null;
      }
      const current = resolveSessionParticipantToolGrants(entry);
      const next = applyGrantChange(current, params.change);
      if (!next) {
        return null;
      }
      changed = true;
      removed = current.filter((grant) => !next.includes(grant));
      const participantToolGrants: SessionParticipantToolGrants | undefined = next.length
        ? { sessionId: entry.sessionId, grants: next }
        : undefined;
      return { participantToolGrants };
    },
    sessionEntryCommitGuardOptions(params.assertCurrent),
  );
  if (!inspected) {
    throw new Error("session changed before participant tool grant change");
  }
  return { changed, removed };
}
