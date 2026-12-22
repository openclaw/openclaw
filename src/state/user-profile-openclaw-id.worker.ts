import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import { executeSqliteQuerySync, executeSqliteQueryTakeFirstSync } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { openClawIdEmailDisplayName } from "../shared/openclaw-id-email-display-name.js";
import {
  publishUserProfileAuthorityChange,
  publishUserProfileIdentityChange,
} from "./user-profile-events.js";
import { publishUserProfilesChange } from "./user-profile-list.js";
import {
  runUserProfileWriteTransaction,
  type UserProfileMutationOptions,
} from "./user-profile-mutation.js";
import { readOpenClawIdDisplayEmail } from "./user-profile-openclaw-id.read.js";
import {
  openClawIdInvitePlaceholderProvider,
  openClawIdProfileProvider,
  type OpenClawIdProfileDisplayMetadata,
  type OpenClawIdUserProfileInput,
} from "./user-profile-openclaw-id.types.js";
import {
  insertUserProfile,
  requireResolvedUserProfileMetadataById,
  selectResolvedUserProfileMetadataById,
  toUserProfile,
  userProfilesDb,
} from "./user-profiles-internal.js";
import { mergeUserProfiles } from "./user-profiles-merge.js";
import { ensureUserProfileRoleSchema, ensureUserProfilesSchema } from "./user-profiles-schema.js";
import { normalizeInitialDisplayName } from "./user-profiles.js";
import { MAX_USER_PROFILE_DISPLAY_NAME_LENGTH, type UserProfile } from "./user-profiles.types.js";

function displayMetadata(email: string | null): string {
  const metadata: OpenClawIdProfileDisplayMetadata = { kind: "openclaw-id-display", email };
  return JSON.stringify(metadata);
}

export function ensureOpenClawIdUserProfile(
  input: OpenClawIdUserProfileInput,
  options: UserProfileMutationOptions,
): UserProfile {
  const reportedName = normalizeInitialDisplayName(input.name);
  const email = input.email?.trim();
  const metadata =
    input.email === undefined
      ? undefined
      : displayMetadata(
          email ? truncateUtf16Safe(email, MAX_USER_PROFILE_DISPLAY_NAME_LENGTH) : null,
        );
  ensureUserProfilesSchema(options);
  return runUserProfileWriteTransaction(
    ({ db }) => {
      const kysely = userProfilesDb(db);
      const identity = executeSqliteQueryTakeFirstSync(
        db,
        kysely
          .selectFrom("user_profile_identities")
          .select(["profile_id", "verified_email_json"])
          .where("provider", "=", openClawIdProfileProvider)
          .where("subject", "=", input.accountId),
      );
      const name =
        reportedName ??
        normalizeInitialDisplayName(
          openClawIdEmailDisplayName(
            input.email === undefined
              ? readOpenClawIdDisplayEmail(identity?.verified_email_json ?? null)
              : email,
          ),
        );
      const now = Date.now();
      const profile = identity
        ? requireResolvedUserProfileMetadataById(db, identity.profile_id)
        : insertUserProfile(db, name, now, options.mutation);
      const adoptsName = Boolean(name && !profile.display_name?.trim());
      const changesEmail = metadata !== undefined && metadata !== identity?.verified_email_json;
      if (identity && !adoptsName && !changesEmail) {
        return toUserProfile(profile);
      }
      options.mutation?.before(db, profile.id);
      if (!identity) {
        executeSqliteQuerySync(
          db,
          kysely.insertInto("user_profile_identities").values({
            provider: openClawIdProfileProvider,
            subject: input.accountId,
            profile_id: profile.id,
            canonical_login: null,
            verified_email_json: metadata ?? null,
            created_at: now,
          }),
        );
        options.mutation?.authority(profile.id);
        options.mutation?.identity(profile.id);
        publishUserProfileAuthorityChange(db, profile.id);
        publishUserProfileIdentityChange(db, profile.id);
      } else if (changesEmail) {
        executeSqliteQuerySync(
          db,
          kysely
            .updateTable("user_profile_identities")
            .set({ verified_email_json: metadata })
            .where("provider", "=", openClawIdProfileProvider)
            .where("subject", "=", input.accountId),
        );
      }
      const displayName = adoptsName ? name : profile.display_name;
      if (identity) {
        executeSqliteQuerySync(
          db,
          kysely
            .updateTable("user_profiles")
            .set({ display_name: displayName, updated_at: now })
            .where("id", "=", profile.id),
        );
      }
      options.mutation?.publish(profile.id);
      publishUserProfilesChange(db, profile.id);
      return toUserProfile({ ...profile, display_name: displayName, updated_at: now });
    },
    options,
    { operationLabel: "user-profiles.openclaw-id" },
  );
}

export type OpenClawIdLinkResult =
  | { ok: true }
  | {
      ok: false;
      code: "owner_profile" | "profile_changed" | "linked_elsewhere" | "profile_linked";
    };

export function linkOpenClawIdUserProfile(
  input: { profileId: string; accountId: string; email: string | null },
  options: UserProfileMutationOptions,
): OpenClawIdLinkResult {
  ensureUserProfilesSchema(options);
  return runUserProfileWriteTransaction(
    ({ db }) => {
      const kysely = userProfilesDb(db);
      const target = selectResolvedUserProfileMetadataById(db, input.profileId);
      if (!target) {
        return { ok: false, code: "profile_changed" };
      }
      if (target.id === GATEWAY_OWNER_PROFILE_ID) {
        return { ok: false, code: "owner_profile" };
      }
      if (target.id !== input.profileId) {
        return { ok: false, code: "profile_changed" };
      }
      const holder = executeSqliteQueryTakeFirstSync(
        db,
        kysely
          .selectFrom("user_profile_identities")
          .select("profile_id")
          .where("provider", "=", openClawIdProfileProvider)
          .where("subject", "=", input.accountId),
      );
      if (holder) {
        const holderId = requireResolvedUserProfileMetadataById(db, holder.profile_id).id;
        if (holderId === target.id) {
          return { ok: true };
        }
        if (!isOpenClawIdInvitePlaceholder(db, target.id)) {
          return { ok: false, code: "linked_elsewhere" };
        }
        mergeUserProfiles(db, target.id, holderId, Date.now(), options.mutation);
        publishUserProfilesChange(db, holderId);
        return { ok: true };
      }
      const held = executeSqliteQueryTakeFirstSync(
        db,
        kysely
          .selectFrom("user_profile_identities")
          .select("subject")
          .where("provider", "=", openClawIdProfileProvider)
          .where("profile_id", "=", target.id),
      );
      if (held) {
        return { ok: false, code: "profile_linked" };
      }
      options.mutation?.before(db, target.id);
      executeSqliteQuerySync(
        db,
        kysely
          .deleteFrom("user_profile_identities")
          .where("provider", "=", openClawIdInvitePlaceholderProvider)
          .where("profile_id", "=", target.id),
      );
      executeSqliteQuerySync(
        db,
        kysely.insertInto("user_profile_identities").values({
          provider: openClawIdProfileProvider,
          subject: input.accountId,
          profile_id: target.id,
          canonical_login: null,
          verified_email_json: displayMetadata(
            input.email
              ? truncateUtf16Safe(input.email, MAX_USER_PROFILE_DISPLAY_NAME_LENGTH)
              : null,
          ),
          created_at: Date.now(),
        }),
      );
      options.mutation?.authority(target.id);
      options.mutation?.identity(target.id);
      publishUserProfileAuthorityChange(db, target.id);
      publishUserProfileIdentityChange(db, target.id);
      options.mutation?.publish(target.id);
      publishUserProfilesChange(db, target.id);
      return { ok: true };
    },
    options,
    { operationLabel: "user-profiles.openclaw-id.link" },
  );
}

export function unlinkOpenClawIdUserProfile(
  input: { profileId: string },
  options: UserProfileMutationOptions,
): { unlinked: boolean } {
  ensureUserProfilesSchema(options);
  return runUserProfileWriteTransaction(
    ({ db }) => {
      const kysely = userProfilesDb(db);
      const target = requireResolvedUserProfileMetadataById(db, input.profileId);
      const linked = executeSqliteQueryTakeFirstSync(
        db,
        kysely
          .selectFrom("user_profile_identities")
          .select("subject")
          .where("provider", "=", openClawIdProfileProvider)
          .where("profile_id", "=", target.id),
      );
      if (!linked) {
        return { unlinked: false };
      }
      options.mutation?.before(db, target.id);
      executeSqliteQuerySync(
        db,
        kysely
          .deleteFrom("user_profile_identities")
          .where("provider", "=", openClawIdProfileProvider)
          .where("profile_id", "=", target.id),
      );
      options.mutation?.authority(target.id);
      options.mutation?.identity(target.id);
      publishUserProfileAuthorityChange(db, target.id);
      publishUserProfileIdentityChange(db, target.id);
      options.mutation?.publish(target.id);
      publishUserProfilesChange(db, target.id);
      return { unlinked: true };
    },
    options,
    { operationLabel: "user-profiles.openclaw-id.unlink" },
  );
}

function isOpenClawIdInvitePlaceholder(db: EngineConnection, profileId: string): boolean {
  const kysely = userProfilesDb(db);
  const marked = executeSqliteQueryTakeFirstSync(
    db,
    kysely
      .selectFrom("user_profile_identities")
      .innerJoin("user_profiles", "user_profiles.id", "user_profile_identities.profile_id")
      .select("user_profiles.id")
      .where("user_profile_identities.provider", "=", openClawIdInvitePlaceholderProvider)
      .where("user_profile_identities.profile_id", "=", profileId)
      .where("user_profiles.merged_into", "is", null),
  );
  if (!marked) {
    return false;
  }
  return !executeSqliteQueryTakeFirstSync(
    db,
    kysely
      .selectFrom("user_profile_identities")
      .select("subject")
      .where("provider", "=", openClawIdProfileProvider)
      .where("profile_id", "=", profileId),
  );
}

export function ensureOpenClawIdInvitePlaceholder(
  input: { name: string; role: string; reuseProfileIds: readonly string[] },
  options: UserProfileMutationOptions,
): UserProfile {
  ensureUserProfilesSchema(options);
  ensureUserProfileRoleSchema(options);
  return runUserProfileWriteTransaction(
    ({ db }) => {
      const kysely = userProfilesDb(db);
      const now = Date.now();
      const reused = input.reuseProfileIds.find((id) => isOpenClawIdInvitePlaceholder(db, id));
      const profile = reused
        ? requireResolvedUserProfileMetadataById(db, reused)
        : insertUserProfile(db, normalizeInitialDisplayName(input.name), now, options.mutation);
      options.mutation?.before(db, profile.id);
      if (!reused) {
        executeSqliteQuerySync(
          db,
          kysely.insertInto("user_profile_identities").values({
            provider: openClawIdInvitePlaceholderProvider,
            subject: profile.id,
            profile_id: profile.id,
            canonical_login: null,
            verified_email_json: null,
            created_at: now,
          }),
        );
        options.mutation?.identity(profile.id);
        publishUserProfileIdentityChange(db, profile.id);
      }
      executeSqliteQuerySync(
        db,
        kysely
          .updateTable("user_profiles")
          .set({ role: input.role, updated_at: now })
          .where("id", "=", profile.id),
      );
      options.mutation?.authority(profile.id);
      publishUserProfileAuthorityChange(db, profile.id);
      options.mutation?.publish(profile.id);
      publishUserProfilesChange(db, profile.id);
      return toUserProfile({ ...profile, role: input.role, updated_at: now });
    },
    options,
    { operationLabel: "user-profiles.openclaw-id.invite-placeholder" },
  );
}

export function deleteOpenClawIdInvitePlaceholders(
  input: { profileIds: readonly string[] },
  options: UserProfileMutationOptions,
): string[] {
  ensureUserProfilesSchema(options);
  return runUserProfileWriteTransaction(
    ({ db }) => {
      const deleted = input.profileIds.filter((id) => isOpenClawIdInvitePlaceholder(db, id));
      if (deleted.length === 0) {
        return [];
      }
      const kysely = userProfilesDb(db);
      options.mutation?.before(db, ...deleted);
      executeSqliteQuerySync(
        db,
        kysely.deleteFrom("user_profile_identities").where("profile_id", "in", deleted),
      );
      executeSqliteQuerySync(db, kysely.deleteFrom("user_profiles").where("id", "in", deleted));
      options.mutation?.authority(...deleted);
      options.mutation?.identity(...deleted);
      publishUserProfileAuthorityChange(db, ...deleted);
      publishUserProfileIdentityChange(db, ...deleted);
      options.mutation?.publish(...deleted);
      publishUserProfilesChange(db, ...deleted);
      return deleted;
    },
    options,
    { operationLabel: "user-profiles.openclaw-id.delete-invite-placeholders" },
  );
}
