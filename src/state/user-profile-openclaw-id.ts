import { executeExistingOpenClawStateRead } from "./openclaw-state-db-readonly.js";
import type { OpenClawStateDatabaseOptions } from "./openclaw-state-db.js";
import type { OpenClawIdUserProfiles } from "./user-profile-openclaw-id.types.js";

export {
  ensureCanonicalUserProfileForOpenClawIdIdentity,
  linkCanonicalOpenClawIdUserProfile,
  unlinkCanonicalOpenClawIdUserProfile,
} from "./user-profile-writes.js";

export async function readOpenClawIdInviteProfiles(
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> = {},
): Promise<Array<{ id: string; displayName: string | null }>> {
  const reply = await executeExistingOpenClawStateRead(
    options,
    { type: "userProfiles.openClawId.inviteCandidates", input: {} },
    { current: true },
  );
  return reply?.profiles ?? [];
}

export async function readOpenClawIdUserProfiles(
  accountIds: readonly string[],
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> = {},
): Promise<OpenClawIdUserProfiles> {
  if (!accountIds.length) {
    return {};
  }
  const reply = await executeExistingOpenClawStateRead(
    options,
    { type: "userProfiles.openClawId.read", input: { accountIds: [...accountIds] } },
    { current: true },
  );
  return reply?.profiles ?? {};
}

export async function readOpenClawIdLinkedProfile(
  accountId: string,
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> = {},
): Promise<{ profileId: string; updatedAt: number } | null> {
  const reply = await executeExistingOpenClawStateRead(
    options,
    { type: "userProfiles.openClawId.linkedProfile", input: { accountId } },
    { current: true },
  );
  return reply?.profile ?? null;
}

export async function readOpenClawIdLinksOfProfile(
  profileId: string,
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> = {},
): Promise<Array<{ accountId: string; email: string | null }>> {
  const reply = await executeExistingOpenClawStateRead(
    options,
    { type: "userProfiles.openClawId.linksOf", input: { profileId } },
    { current: true },
  );
  return reply?.links ?? [];
}
