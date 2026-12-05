import type { InternalSessionEntry } from "../config/sessions/types.js";
import { resolveSessionSystemTurnProfileId } from "./session-sharing-authorization-async.js";

/**
 * Whether anyone other than the session principal has taken part: another person, a
 * channel sender, or a retained identity beyond the projected list. Agents do not count.
 */
export function sessionHasNonPrincipalParticipants(
  entry: Pick<InternalSessionEntry, "owner" | "createdActor" | "participants" | "participantCount">,
): boolean {
  const participants = entry.participants ?? [];
  if ((entry.participantCount ?? participants.length) > participants.length) {
    return true;
  }
  let principal: string | undefined;
  try {
    principal = resolveSessionSystemTurnProfileId(entry);
  } catch {
    principal = undefined;
  }
  return participants.some(
    ({ identity }) =>
      identity.type !== "agent" && !(identity.type === "profile" && identity.id === principal),
  );
}
