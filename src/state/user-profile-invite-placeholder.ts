import { executeSqliteQueryTakeFirstSync } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { openClawIdInvitePlaceholderProvider } from "./user-profile-openclaw-id.types.js";
import { userProfilesDb } from "./user-profiles-internal.js";
import { UserProfileMergeError } from "./user-profiles-schema.js";

/**
 * An invite placeholder holds its invitation's role. Only approval may attach a sign-in to it,
 * so manual email, channel or merge links cannot activate that role first.
 */
export function assertProfilesAreNotInvitePlaceholders(
  db: EngineConnection,
  profileIds: string[],
): void {
  const marked = executeSqliteQueryTakeFirstSync(
    db,
    userProfilesDb(db)
      .selectFrom("user_profile_identities")
      .select("profile_id")
      .where("provider", "=", openClawIdInvitePlaceholderProvider)
      .where("profile_id", "in", profileIds),
  );
  if (marked) {
    throw new UserProfileMergeError(
      "This person is invited and has not joined yet. Their profile links when you approve their invitation.",
    );
  }
}
