import {
  sessionCreatorProfileId,
  type SessionActor,
} from "../config/sessions/session-entry-provenance.js";
import { readResidentUserProfileAliases } from "../state/user-profile-list.js";

export function isSessionCreatorProfile(
  actor: (SessionActor & { source?: unknown }) | undefined,
  profileId: string | undefined,
): boolean {
  return prepareSessionCreatorProfile(profileId)(actor);
}

export function prepareSessionCreatorProfile(
  profileId: string | undefined,
  aliases?: ReadonlySet<string>,
): (actor: Parameters<typeof isSessionCreatorProfile>[0]) => boolean {
  let callerAliases = aliases;
  return (actor) => {
    const creatorId = sessionCreatorProfileId(actor);
    return Boolean(
      creatorId &&
      profileId &&
      (creatorId === profileId ||
        (callerAliases ??= readResidentUserProfileAliases(profileId)).has(creatorId)),
    );
  };
}
