// Which local profile a new member invite binds to: none, an owner-selected existing
// person, or a placeholder the Gateway creates so the invitee can be mentioned before joining.
import type { InviteRecord } from "../../../packages/openclaw-id-protocol/src/index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { AuthorityAccepted, AuthorityRefusal } from "./authority-result.js";
import type { InviteReport, StoredClaw } from "./claw-store.js";
import type { OpenClawIdMemberProfiles } from "./member-profiles.js";

const log = createSubsystemLogger("gateway/openclaw-id");

/** An owner-signed InviteCap, its proof key, and the unsigned local profile choice. */
export type InviteRegistration = {
  cap: unknown;
  returning?: "invite_token";
  proofKey: Uint8Array;
  existingProfileId?: string;
  placeholder?: true;
};

/** A registered invite names its placeholder so the owner can mention it at once. */
export type InviteRegistrationResult =
  | (AuthorityAccepted & { registeredCap: InviteRecord["cap"]; profileId?: string })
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

// Placeholder profiles that an unconsumed invite still binds.
function heldPlaceholders(record: StoredClaw | undefined): Set<string> {
  return new Set(
    Object.entries(record?.authority?.invites ?? {}).flatMap(([id, invite]) => {
      const report = record?.invite_reports?.[id]?.existingProfile;
      return invite.status !== "consumed" && report?.placeholder ? [report.id] : [];
    }),
  );
}

/**
 * After a committed write, deletes placeholders whose last invite ended (denied, expired,
 * revoked or swept). Approval links its placeholder first, so the delete skips it. Their
 * session access and mentions stay keyed to an ID nobody can sign in as. A failed delete
 * leaves an inert, labelled placeholder, which is logged rather than retried.
 */
export async function deleteEndedInvitePlaceholders(
  previous: StoredClaw | undefined,
  next: StoredClaw,
  profiles: OpenClawIdMemberProfiles,
): Promise<void> {
  const held = heldPlaceholders(next);
  const ended = [...heldPlaceholders(previous)].filter((id) => !held.has(id));
  if (ended.length > 0) {
    await profiles.deleteInvitePlaceholders(ended).catch((error: unknown) => {
      log.warn(`invite placeholder cleanup failed: ${String(error)}`);
    });
  }
}
