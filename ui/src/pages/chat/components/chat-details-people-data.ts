import type { AuthenticatedUser } from "../../../app/user-profile.ts";
import { projectSessionPeople } from "../chat-mobile-people.ts";
import type { ChatDetailsProps } from "./chat-details-types.ts";

export function resolveDetailsSession(details: ChatDetailsProps | undefined) {
  const selected = details?.selectedSession;
  const cached = !details?.sessionFactsReady && details?.cachedDetails?.session;
  return selected && cached
    ? {
        ...selected,
        createdActor: selected.createdActor ?? cached.createdActor,
        participantCount: selected.participantCount ?? cached.participantCount,
      }
    : selected;
}

export function desktopDetailsPeopleState(
  details: ChatDetailsProps | undefined,
  viewer: AuthenticatedUser | null | undefined,
  session = resolveDetailsSession(details),
  people = projectSessionPeople(session, details?.sharing),
) {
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
    ((details?.sessionFactsReady && viewer?.identity && !details.sharingPending) ||
      details?.cachedDetails?.selfOnlyPeople) &&
    !details?.sharing?.members.some((member) => member.identityId !== self) &&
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
  if (chat.sharingPending || (state === "self-only" && !chat.sharing)) {
    return undefined;
  }
  const selfOnlyPeople: true | undefined = state === "self-only" ? true : undefined;
  return selfOnlyPeople !== chat.cachedDetails?.selfOnlyPeople
    ? { selfOnlyPeople, write: chat.onDetailsSnapshot }
    : undefined;
}
