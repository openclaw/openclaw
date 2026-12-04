import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-operator-authority.types.js";
import { sessionCreatorProfileId } from "../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";

export type PersonalCronSource = {
  operatorAuthority?: AdmittedRunOperatorAuthority;
  sessionEntry?: Pick<SessionEntry, "owner" | "createdActor">;
};

/** A shared chat, a selected participant, and the bot account are not personal ownership. */
export function resolvePersonalCronProfileId({
  operatorAuthority,
  sessionEntry,
}: PersonalCronSource) {
  const id = operatorAuthority?.canonicalIdentity?.profileId;
  if (
    !id ||
    operatorAuthority?.grant.automations === "none" ||
    operatorAuthority?.participationCeiling
  ) {
    return undefined;
  }
  const owner = sessionEntry?.owner?.actor;
  return (owner?.type === "human" && owner.id === id) ||
    sessionCreatorProfileId(sessionEntry?.createdActor) === id
    ? id
    : undefined;
}
