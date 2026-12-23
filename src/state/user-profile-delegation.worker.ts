import { executeSqliteQuerySync, executeSqliteQueryTakeFirstSync } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import {
  delegatedProfileAuthority,
  delegatedProfileProvider,
  isDelegatedUserSubject,
  type DelegatedUserIdentity,
} from "./user-profile-delegation.js";
import { publishUserProfileAuthorityChange } from "./user-profile-events.js";
import { publishUserProfilesChange } from "./user-profile-list.js";
import {
  runUserProfileWriteTransaction,
  type UserProfileMutationOptions,
} from "./user-profile-mutation.js";
import {
  insertUserProfile,
  requireResolvedUserProfileMetadataById,
  toUserProfile,
  userProfilesDb,
} from "./user-profiles-internal.js";
import { ensureUserProfilesSchema, UserProfileMergeError } from "./user-profiles-schema.js";

export function assertProfilesAreNotDelegated(db: EngineConnection, profileIds: string[]): void {
  const binding = executeSqliteQueryTakeFirstSync(
    db,
    userProfilesDb(db)
      .selectFrom("user_profile_identities")
      .select("profile_id")
      .where("provider", "=", delegatedProfileProvider)
      .where("profile_id", "in", profileIds),
  );
  if (binding) {
    throw new UserProfileMergeError(
      "Delegated profiles cannot be linked or merged; link accounts in the identity authority.",
    );
  }
}

export function ensureDelegatedUserProfile(
  input: DelegatedUserIdentity & { defaultDisplayName?: string },
  options: UserProfileMutationOptions,
) {
  if (input.authority !== delegatedProfileAuthority || !isDelegatedUserSubject(input.subject)) {
    throw new Error("Invalid delegated user identity");
  }
  const generatedName = `OCE user ${input.subject.slice(-8)}`;
  const displayName = input.defaultDisplayName ?? generatedName;
  ensureUserProfilesSchema(options);
  return runUserProfileWriteTransaction(
    ({ db }) => {
      const kysely = userProfilesDb(db);
      const binding = executeSqliteQueryTakeFirstSync(
        db,
        kysely
          .selectFrom("user_profile_identities")
          .select("profile_id")
          .where("provider", "=", delegatedProfileProvider)
          .where("subject", "=", input.subject),
      );
      if (binding) {
        const profile = requireResolvedUserProfileMetadataById(db, binding.profile_id);
        if (profile.id !== binding.profile_id) {
          throw new Error("Delegated profile binding was merged");
        }
        if (profile.display_name === generatedName && displayName !== generatedName) {
          const update = { display_name: displayName, updated_at: Date.now() };
          options.mutation?.before(db, profile.id);
          executeSqliteQuerySync(
            db,
            kysely.updateTable("user_profiles").set(update).where("id", "=", profile.id),
          );
          options.mutation?.publish(profile.id);
          publishUserProfilesChange(db, profile.id);
          return toUserProfile({ ...profile, ...update });
        }
        return toUserProfile(profile);
      }
      const now = Date.now();
      const profile = insertUserProfile(db, displayName, now, options.mutation);
      executeSqliteQuerySync(
        db,
        kysely.insertInto("user_profile_identities").values({
          provider: delegatedProfileProvider,
          subject: input.subject,
          profile_id: profile.id,
          canonical_login: null,
          created_at: now,
        }),
      );
      options.mutation?.authority(profile.id);
      options.mutation?.publish(profile.id);
      publishUserProfileAuthorityChange(db, profile.id);
      publishUserProfilesChange(db, profile.id);
      return toUserProfile(profile);
    },
    options,
    { operationLabel: "user-profiles.delegated" },
  );
}
