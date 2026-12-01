import type { AuthenticatedUser } from "../../../app/user-profile.ts";
import { resolveDetailsSession } from "../chat-details-snapshot.ts";
import { projectSessionPeople } from "../chat-mobile-people.ts";
import type { ChatDetailsProps } from "./chat-details-types.ts";

/** A sharing result belongs to the session generation that completed the read. */
export function currentDetailsSharing(details: ChatDetailsProps | undefined) {
  const sharing = details?.sharing;
  return sharing?.result && sharing.sessionId !== details?.selectedSession?.sessionId
    ? undefined
    : sharing;
}

export function desktopDetailsPeopleState(
  details: ChatDetailsProps | undefined,
  viewer: AuthenticatedUser | null | undefined,
  session = resolveDetailsSession(details),
  projectedPeople?: ReturnType<typeof projectSessionPeople>,
) {
  const sharing = currentDetailsSharing(details);
  const people = projectedPeople ?? projectSessionPeople(session, sharing?.result);
  const creator = session?.createdActor;
  const owner = session?.owner?.actor;
  const listed = (session?.expandedParticipants ?? session?.participants ?? []).length;
  const partial = (session?.participantCount ?? 0) > listed;
  if (!(people.length || partial || creator?.label || creator?.id || owner)) {
    return "empty";
  }
  const only = people.length === 1 ? people[0]?.identity : undefined;
  // A matching scoped receipt is display evidence during reconnect, not live identity.
  // Explicitly profileless, another viewer, or any new/partial attribution wins.
  const self = viewer === undefined ? details?.userId : viewer?.identity?.id;
  return only?.type === "profile" &&
    only.id === self &&
    ((details?.sessionFactsReady && viewer?.identity && !(sharing?.loading && !sharing.result)) ||
      details?.cachedDetails?.selfOnlyPeople) &&
    !sharing?.result?.members.some((member) => member.identityId !== self) &&
    !partial &&
    (!owner || owner.identity) &&
    (!creator || creator.identity)
    ? "self-only"
    : "shown";
}

export function desktopPeopleSnapshotUpdate(
  chat: ChatDetailsProps | undefined,
  viewer: AuthenticatedUser | null | undefined,
  state: ReturnType<typeof desktopDetailsPeopleState>,
) {
  if (!chat?.sessionFactsReady || !chat.onDetailsSnapshot || viewer === undefined) {
    return undefined;
  }
  // Do not infer that a pending or unavailable membership read was empty.
  const sharing = currentDetailsSharing(chat);
  if (!sharing?.result && (sharing?.loading || state === "self-only")) {
    return undefined;
  }
  const selfOnlyPeople: true | undefined = state === "self-only" ? true : undefined;
  return selfOnlyPeople !== chat.cachedDetails?.selfOnlyPeople
    ? { selfOnlyPeople, write: chat.onDetailsSnapshot }
    : undefined;
}
