import { executeSqliteQuerySync } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { deferSqlitePostCommitPublication } from "../infra/sqlite-post-commit.js";
import { writeGitHubPreviewSecret } from "../secrets/store/secret-store-hidden-github.kernel.js";
import { mergeUserBackgroundImages } from "./user-background.store.js";
import { mergeUserGitHubConnection } from "./user-github-connections.kernel.js";
import { mergeUserModelAccounts } from "./user-model-accounts.js";
import { mergeUserPreferences } from "./user-preferences.store.js";
import { assertProfilesAreNotDelegated } from "./user-profile-delegation.worker.js";
import {
  publishUserProfileAliasChange,
  publishUserProfileAuthorityChange,
  publishUserProfileIdentityChange,
} from "./user-profile-events.js";
import { prepareUserProfileGitHubMerge } from "./user-profile-github-identity.js";
import { assertProfilesAreNotInvitePlaceholders } from "./user-profile-invite-placeholder.js";
import { stageUserProfileCatalogChange } from "./user-profile-list.js";
import type { UserProfileMutationContext } from "./user-profile-mutation.js";
import { openClawIdInvitePlaceholderProvider } from "./user-profile-openclaw-id.types.js";
import {
  requireResolvedUserProfileById,
  setUserProfileEmailBinding,
  userProfilesDb,
} from "./user-profiles-internal.js";

export function mergeUserProfiles(
  db: EngineConnection,
  sourceProfileId: string,
  targetProfileId: string,
  now: number,
  mutation?: UserProfileMutationContext,
): void {
  if (sourceProfileId === targetProfileId) {
    return;
  }
  const kysely = userProfilesDb(db);
  const sourceProfileIds = [
    sourceProfileId,
    ...executeSqliteQuerySync(
      db,
      kysely.selectFrom("user_profiles").select("id").where("merged_into", "=", sourceProfileId),
    ).rows.map((row) => row.id),
  ];
  mutation?.before(db, ...sourceProfileIds, targetProfileId);
  assertProfilesAreNotDelegated(db, [...sourceProfileIds, targetProfileId]);
  // A placeholder may be merged away (into the person it invited), never merged into.
  assertProfilesAreNotInvitePlaceholders(db, [targetProfileId]);
  prepareUserProfileGitHubMerge(db, sourceProfileIds, targetProfileId);
  const source = requireResolvedUserProfileById(db, sourceProfileId);
  if (source.avatar !== null) {
    // Explicit profile linking preserves the target portrait, or carries the source upload.
    executeSqliteQuerySync(
      db,
      kysely
        .updateTable("user_profiles")
        .set({
          avatar: source.avatar,
          avatar_mime: source.avatar_mime,
          avatar_sha256: source.avatar_sha256,
        })
        .where("id", "=", targetProfileId)
        .where("avatar", "is", null),
    );
  }
  mergeUserModelAccounts(db, sourceProfileId, targetProfileId);
  mergeUserGitHubConnection(
    db,
    sourceProfileId,
    targetProfileId,
    mutation?.publishGitHubConnections?.bind(mutation),
  );
  for (const mergedProfileId of sourceProfileIds) {
    writeGitHubPreviewSecret(db, mergedProfileId, null);
    mergeUserBackgroundImages(db, mergedProfileId, targetProfileId);
    mergeUserPreferences(db, mergedProfileId, targetProfileId);
  }
  const sourceEmails = executeSqliteQuerySync(
    db,
    kysely
      .selectFrom("user_profile_emails")
      .select("email")
      .where("profile_id", "in", sourceProfileIds),
  ).rows;
  for (const { email } of sourceEmails) {
    setUserProfileEmailBinding(db, email, targetProfileId, now);
  }
  // A merged placeholder has found its person; its invite mark must not follow it.
  executeSqliteQuerySync(
    db,
    kysely
      .deleteFrom("user_profile_identities")
      .where("provider", "=", openClawIdInvitePlaceholderProvider)
      .where("profile_id", "in", sourceProfileIds),
  );
  executeSqliteQuerySync(
    db,
    kysely
      .updateTable("user_profile_identities")
      .set({ profile_id: targetProfileId })
      .where("profile_id", "in", sourceProfileIds),
  );
  executeSqliteQuerySync(
    db,
    kysely
      .updateTable("user_profiles")
      .set({ merged_into: targetProfileId, updated_at: now })
      .where("id", "in", sourceProfileIds),
  );
  executeSqliteQuerySync(
    db,
    kysely.updateTable("user_profiles").set({ updated_at: now }).where("id", "=", targetProfileId),
  );
  stageUserProfileCatalogChange(db, sourceProfileIds);
  mutation?.publish(...sourceProfileIds, targetProfileId);
  mutation?.authority(...sourceProfileIds, targetProfileId);
  mutation?.identity(...sourceProfileIds);
  publishUserProfileAuthorityChange(db, ...sourceProfileIds, targetProfileId);
  publishUserProfileIdentityChange(db, ...sourceProfileIds);
  deferSqlitePostCommitPublication(db, publishUserProfileAliasChange);
}
