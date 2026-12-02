// Which local profile a new member invite binds to: none, an owner-selected existing
// person, or a placeholder the Gateway creates so the invitee can be mentioned before joining.
import type { InviteRecord } from "../../../packages/openclaw-id-protocol/src/index.js";
import type { AuthorityAccepted, AuthorityRefusal } from "./authority-result.js";
import type { InviteReport, StoredClaw } from "./claw-store.js";
import type { OpenClawIdMemberProfiles } from "./member-profiles.js";

/** An owner-signed InviteCap, its proof key, and the unsigned local profile choice. */
export type InviteRegistration = {
  cap: unknown;
  proofKey: Uint8Array;
  existingProfileId?: string;
  placeholder?: true;
};

/** A registered invite names its placeholder so the owner can mention it at once. */
export type InviteRegistrationResult =
  | (AuthorityAccepted & { profileId?: string })
  | AuthorityRefusal;

export async function selectInviteProfile(
  input: InviteRegistration,
  current: StoredClaw & { authority: NonNullable<StoredClaw["authority"]> },
  invite: InviteRecord,
  profiles: OpenClawIdMemberProfiles,
): Promise<InviteReport["existingProfile"] | AuthorityRefusal> {
  if (input.existingProfileId !== undefined) {
    return (
      (await profiles.inviteProfiles()).find(({ id }) => id === input.existingProfileId) ?? {
        ok: false,
        code: "profile_unavailable",
        detail:
          "Choose a personal profile that is not linked to OpenClaw ID, or invite without an existing profile.",
      }
    );
  }
  if (!input.placeholder) {
    return undefined;
  }
  const { audience, role } = invite.cap;
  if (audience.kind !== "email") {
    return {
      ok: false,
      code: "malformed",
      detail: "a placeholder invite must be addressed to an email",
    };
  }
  // Another unconsumed invite to this email already holds a placeholder; mentions follow it.
  const reuseProfileIds = Object.entries(current.authority.invites).flatMap(([id, other]) => {
    const report = current.invite_reports?.[id]?.existingProfile;
    return other.status !== "consumed" &&
      other.cap.audience.kind === "email" &&
      other.cap.audience.value === audience.value &&
      report?.placeholder
      ? [report.id]
      : [];
  });
  const profile = await profiles.ensureInvitePlaceholder({
    name: audience.value,
    role,
    reuseProfileIds,
  });
  return { id: profile.id, displayName: profile.displayName, placeholder: true };
}
