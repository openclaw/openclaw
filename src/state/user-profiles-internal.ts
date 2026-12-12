import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { expressionBuilder, type Compilable, type SelectQueryBuilder } from "kysely";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { getPostgresPhysicalFacts } from "../infra/database-engine/physical-facts.js";
import {
  createSqliteQueryCache,
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  prepareSqliteQueryTakeFirstSync,
} from "../infra/kysely-sync.js";
import { generateSecureUuid } from "../infra/secure-random.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import { USER_PROFILE_AVATAR_MIME_TYPES } from "../shared/avatar-limits.js";
import { userProfileDisplayName } from "../shared/user-profile-display-name.js";
import { tableExists, tableHasColumn } from "./openclaw-state-db-schema-helpers.js";
import { stageUserProfileEmailBindingChange } from "./user-profile-events.js";
import type { UserProfileMutationContext } from "./user-profile-mutation.js";
import {
  openClawIdInvitePlaceholderProvider,
  openClawIdProfileProvider,
} from "./user-profile-openclaw-id.types.js";
import type {
  UserProfileAvatar,
  UserProfileAvatarInspection,
  UserProfileAvatarReadCommand,
  UserProfileAvatarRepresentation,
} from "./user-profiles-avatar.types.js";
import { UserProfileNotFoundError } from "./user-profiles-schema.js";
import type {
  PreparedUserProfileIdentity,
  ProfileDisplayRow,
  UserProfile,
  UserProfileDisplay,
  UserProfileAvatarMime,
  UserProfileEmailBinding,
  UserProfileIdentity,
  UserProfileEmailBindingIndex,
  UserProfilesDatabase,
} from "./user-profiles.types.js";

export type UserProfileRow = UserProfilesDatabase["user_profiles"];
export type UserProfileMetadataRow = Omit<UserProfileRow, "avatar">;

/** Presentation only: sign-in aliases are not necessarily email addresses. */
export function isUserProfileEmailAddress(alias: string): boolean {
  return /^[^\s@/:]+@[^\s@/:]+$/u.test(alias);
}

/** Older profiles inferred their name from an issuer-qualified proxy subject. */
export function userProfileEditableDisplayName(name: string | null | undefined): string | null {
  // A deliberately chosen name with this same opaque shape is also hidden; the
  // saved name and authentication binding remain intact and can be edited.
  return name && !/^https?:\/\/\S+#\S+$/iu.test(name.trim()) ? name : null;
}

export function insertUserProfile(
  db: EngineConnection,
  displayName: string | null,
  now: number,
  mutation?: UserProfileMutationContext,
): UserProfileRow {
  const row: UserProfileRow = {
    id: generateSecureUuid(),
    display_name: displayName,
    avatar: null,
    avatar_mime: null,
    avatar_sha256: null,
    merged_into: null,
    created_at: now,
    updated_at: now,
  };
  mutation?.before(db, row.id);
  executeSqliteQuerySync(db, userProfilesDb(db).insertInto("user_profiles").values(row));
  return row;
}

export function toUserProfile(row: Omit<UserProfileMetadataRow, "avatar_sha256">): UserProfile {
  return {
    id: row.id,
    displayName: userProfileEditableDisplayName(row.display_name),
    avatarMime: normalizeUserProfileAvatarMime(row.avatar_mime),
    mergedInto: row.merged_into,
    ...(row.role ? { role: row.role } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function projectUserProfileSnapshot(
  rows: ReadonlyMap<string, ProfileDisplayRow>,
  bindings: UserProfileEmailBindingIndex,
  githubAccountIds?: readonly number[],
) {
  const ordered = [...rows.values()].toSorted(
    (left, right) =>
      left.created_at - right.created_at ||
      Buffer.compare(Buffer.from(left.id), Buffer.from(right.id)),
  );
  return {
    profiles: ordered.map((row) => projectUserProfileListItem(row, bindings)),
    ...(githubAccountIds
      ? {
          githubProfiles: ordered.flatMap((row) =>
            (row.githubAccountIds ?? []).flatMap((accountId) =>
              !row.merged_into && githubAccountIds.includes(accountId)
                ? [{ accountId, profileId: row.id }]
                : [],
            ),
          ),
        }
      : {}),
  };
}

export function projectUserProfileListItem(
  row: ProfileDisplayRow,
  bindings: UserProfileEmailBindingIndex,
) {
  return {
    ...toUserProfile(row),
    emails: [...(bindings.emailsByProfile.get(row.id) ?? [])]
      .filter(isUserProfileEmailAddress)
      .toSorted((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right))),
    githubIdentity: row.githubIdentity ? { ...row.githubIdentity } : null,
    hasAvatar: row.has_avatar === 1,
    ...(row.invitePlaceholder ? { invitePending: true as const } : {}),
  };
}

// Selection metadata is immutable and carries no database handle or profile state.
export const userProfileAvatarPresence = expressionBuilder<UserProfilesDatabase, "user_profiles">()(
  "avatar",
  "is not",
  null,
).as("has_avatar");

export function userProfilesDb(db: EngineConnection) {
  return getNodeSqliteKysely<UserProfilesDatabase>(db);
}

export function selectUserProfileEmailAlias(db: EngineConnection, email: string) {
  return executeSqliteQueryTakeFirstSync(
    db,
    userProfilesDb(db)
      .selectFrom("user_profile_emails")
      .select("profile_id")
      .where("email", "=", email),
  );
}

export function selectUserProfileEmails(db: EngineConnection, profileId: string): string[] {
  return executeSqliteQuerySync(
    db,
    userProfilesDb(db)
      .selectFrom("user_profile_emails")
      .select("email")
      .where("profile_id", "=", profileId)
      .orderBy("email", "asc"),
  ).rows.map(({ email }) => email);
}

/** Keep each exact binding and its profile's email projection in the same committed update. */
export function applyUserProfileEmailBinding(
  bindings: UserProfileEmailBindingIndex,
  email: string,
  binding: UserProfileEmailBinding | null,
): string | undefined {
  const previous = bindings.byEmail.get(email);
  if (previous) {
    if (previous.bindingId) {
      bindings.byId.delete(previous.bindingId);
    }
    const emails = bindings.emailsByProfile.get(previous.profileId);
    emails?.delete(email);
    if (emails?.size === 0) {
      bindings.emailsByProfile.delete(previous.profileId);
    }
  }
  if (binding) {
    bindings.byEmail.set(email, binding);
    if (binding.bindingId) {
      bindings.byId.set(binding.bindingId, binding.profileId);
    }
    const emails = bindings.emailsByProfile.get(binding.profileId) ?? new Set<string>();
    emails.add(email);
    bindings.emailsByProfile.set(binding.profileId, emails);
  } else {
    bindings.byEmail.delete(email);
  }
  return previous?.profileId;
}

/** A binding survives same-owner refreshes; an actual transfer starts a new lifetime. */
export function setUserProfileEmailBinding(
  db: EngineConnection,
  email: string,
  profileId: string,
  now: number,
): void {
  const bindingId = generateSecureUuid();
  const result = executeSqliteQuerySync(
    db,
    userProfilesDb(db)
      .insertInto("user_profile_emails")
      .values({ email, profile_id: profileId, binding_id: bindingId, created_at: now })
      .onConflict((conflict) =>
        conflict
          .column("email")
          .doUpdateSet({ profile_id: profileId, binding_id: bindingId })
          .where("user_profile_emails.profile_id", "!=", profileId),
      ),
  );
  if (result.numAffectedRows === 1n) {
    stageUserProfileEmailBindingChange(db, email, { email, profileId, bindingId });
  }
}

export const userProfileDisplaySelection = [
  "id",
  "display_name",
  "avatar_mime",
  "avatar_sha256",
  "merged_into",
  "updated_at",
  userProfileAvatarPresence,
] as const;

export function selectProfileDisplayEntries(db: EngineConnection, ids?: string[]) {
  const query = userProfilesDb(db)
    .selectFrom("user_profiles")
    .select([
      ...userProfileDisplaySelection,
      "created_at",
      ...(tableHasColumn(db, "user_profiles", "role") ? (["role"] as const) : []),
    ])
    .select((eb) =>
      tableExists(db, "user_profile_identities")
        ? eb
            .selectFrom("user_profile_identities")
            .select("user_profiles.created_at")
            .where("provider", "=", "gateway.local")
            .where("subject", "=", "owner")
            .whereRef("profile_id", "=", "user_profiles.id")
            .where("user_profiles.id", "=", GATEWAY_OWNER_PROFILE_ID)
            .$asScalar()
            .as("gateway_owner_created_at")
        : eb.val<number | null>(null).as("gateway_owner_created_at"),
    )
    .select((eb) =>
      tableExists(db, "user_profile_identities")
        ? eb
            .exists(
              eb
                .selectFrom("user_profile_identities")
                .select("profile_id")
                .where("provider", "=", openClawIdProfileProvider)
                .whereRef("profile_id", "=", "user_profiles.id"),
            )
            .as("has_openclaw_id_identity")
        : eb.val(0).as("has_openclaw_id_identity"),
    )
    .select((eb) =>
      tableExists(db, "user_profile_identities")
        ? eb
            .exists(
              eb
                .selectFrom("user_profile_identities")
                .select("profile_id")
                .where("provider", "=", openClawIdInvitePlaceholderProvider)
                .whereRef("profile_id", "=", "user_profiles.id"),
            )
            .as("invite_placeholder")
        : eb.val(0).as("invite_placeholder"),
    );
  const rows = executeSqliteQuerySync(db, ids ? query.where("id", "in", ids) : query).rows;
  // Worker transfer removes SQLite rows' null prototype; compare plain descriptors on both sides.
  return rows.map(
    ({
      gateway_owner_created_at,
      has_openclaw_id_identity,
      invite_placeholder,
      ...row
    }): [string, ProfileDisplayRow] => [
      row.id,
      {
        ...row,
        ...(has_openclaw_id_identity ? { hasOpenClawIdIdentity: true } : {}),
        ...(invite_placeholder ? { invitePlaceholder: true } : {}),
        ...(gateway_owner_created_at == null
          ? {}
          : { gatewayOwnerCreatedAt: gateway_owner_created_at }),
      },
    ],
  );
}

function normalizeUserProfileAvatarMime(value: string | null): UserProfileAvatarMime | null {
  return USER_PROFILE_AVATAR_MIME_TYPES.find((candidate) => candidate === value) ?? null;
}

export function selectResolvedUserProfile<T extends Pick<UserProfileRow, "merged_into">>(
  db: EngineConnection,
  profileId: string,
  query:
    | SelectQueryBuilder<UserProfilesDatabase, "user_profiles", T>
    | ((profileId: string) => Compilable<T>),
): T | undefined {
  return readResolvedUserProfile(profileId, (id) =>
    executeSqliteQueryTakeFirstSync(
      db,
      typeof query === "function" ? query(id) : query.where("id", "=", id),
    ),
  );
}

function readResolvedUserProfile<T extends Pick<UserProfileRow, "merged_into">>(
  profileId: string,
  read: (profileId: string) => T | undefined,
): T | undefined {
  const profile = read(profileId);
  if (!profile?.merged_into) {
    return profile;
  }
  // Merge writers repoint aliases and existing tombstones, so durable profile
  // references need exactly one hop to reach the canonical row.
  return read(profile.merged_into) ?? profile;
}

export function selectResolvedUserProfileById(
  db: EngineConnection,
  profileId: string,
): UserProfileRow | undefined {
  return selectResolvedUserProfile(
    db,
    profileId,
    userProfilesDb(db).selectFrom("user_profiles").selectAll(),
  );
}

// Reuse compilation only; every authority check binds and reads current rows.
const metadataReader = createSqliteQueryCache((db: EngineConnection) =>
  prepareSqliteQueryTakeFirstSync<string, UserProfileMetadataRow>(db, (parameter) =>
    userProfilesDb(db)
      .selectFrom("user_profiles")
      .select((eb) => [
        "id",
        "display_name",
        // PostgreSQL enforces bytea; SQLite must preserve conversion errors for damaged rows.
        isPostgresSqlConnection(db)
          ? eb.val(null).as("avatar")
          : eb
              .case()
              .when(eb.fn<string>("typeof", ["avatar"]), "=", "blob")
              .then(null)
              .else(eb.ref("avatar"))
              .end()
              .as("avatar"),
        "avatar_mime",
        "avatar_sha256",
        "merged_into",
        "role",
        "created_at",
        "updated_at",
      ])
      .where(
        "id",
        "=",
        parameter((id) => id),
      ),
  ),
);

/** Keep native row validation while omitting avatar payloads from metadata reads. */
export function selectResolvedUserProfileMetadataById(
  db: EngineConnection,
  profileId: string,
): UserProfileMetadataRow | undefined {
  if (!tableHasColumn(db, "user_profiles", "role")) {
    return selectResolvedUserProfileById(db, profileId);
  }
  return readResolvedUserProfile(profileId, metadataReader(db));
}

export function requireResolvedUserProfileMetadataById(
  db: EngineConnection,
  profileId: string,
): UserProfileMetadataRow {
  const profile = selectResolvedUserProfileMetadataById(db, profileId);
  if (!profile) {
    throw new UserProfileNotFoundError(profileId);
  }
  return profile;
}

export function requireResolvedUserProfileById(
  db: EngineConnection,
  profileId: string,
): UserProfileRow {
  const profile = selectResolvedUserProfileById(db, profileId);
  if (!profile) {
    throw new UserProfileNotFoundError(profileId);
  }
  return profile;
}

export function formatUserProfileAvatarEtag(sha256: string, mime: UserProfileAvatarMime): string {
  return `"${sha256}-${mime.slice("image/".length)}"`;
}

function selectProfileAvatarMetadata(db: EngineConnection, profileId: string) {
  const schema = isPostgresSqlConnection(db)
    ? getPostgresPhysicalFacts(db)
    : getAdmittedSqliteSchemaFacts(db);
  if (!schema) {
    throw new Error("Profile avatar reads require admitted schema facts");
  }
  if (!tableExists(db, "user_profiles")) {
    return undefined;
  }
  return selectResolvedUserProfile(
    db,
    profileId,
    userProfilesDb(db)
      .selectFrom("user_profiles")
      .select([...userProfileDisplaySelection, "created_at"])
      .select((eb) => [
        tableHasColumn(db, "user_profiles", "role")
          ? "role"
          : eb.val<string | null>(null).as("role"),
        eb.fn<number | null>("length", ["avatar"]).as("avatar_byte_length"),
      ]),
  );
}

export function inspectProfileAvatarInDatabase(
  db: EngineConnection,
  profileId: string,
): UserProfileAvatarInspection {
  return runSqliteReadSnapshotSync(db, () => {
    const profile = selectProfileAvatarMetadata(db, profileId);
    const mime = normalizeUserProfileAvatarMime(profile?.avatar_mime ?? null);
    const avatar =
      profile?.has_avatar && mime && profile.avatar_sha256
        ? {
            mime,
            sha256: profile.avatar_sha256,
            updatedAt: profile.updated_at,
            byteLength: profile.avatar_byte_length ?? 0,
          }
        : undefined;
    return {
      profile: profile && toUserProfile(profile),
      hasAvatar: profile?.has_avatar === 1,
      avatar,
      emails: profile && !avatar ? selectUserProfileEmails(db, profile.id) : [],
    };
  });
}

function readProfileAvatarInDatabase(
  db: EngineConnection,
  profileId: string,
  expected: UserProfileAvatarRepresentation,
): UserProfileAvatar | undefined {
  return runSqliteReadSnapshotSync(db, () => {
    const profile = selectProfileAvatarMetadata(db, profileId);
    const mime = normalizeUserProfileAvatarMime(profile?.avatar_mime ?? null);
    if (
      !profile?.has_avatar ||
      !mime ||
      !profile.avatar_sha256 ||
      profile.id !== expected.canonicalProfileId ||
      profile.avatar_sha256 !== expected.sha256 ||
      mime !== expected.mime
    ) {
      return undefined;
    }
    const bytes = executeSqliteQueryTakeFirstSync(
      db,
      userProfilesDb(db).selectFrom("user_profiles").select("avatar").where("id", "=", profile.id),
    )?.avatar;
    return bytes
      ? { bytes, mime, sha256: profile.avatar_sha256, updatedAt: profile.updated_at }
      : undefined;
  });
}

export function readUserProfileAvatarCommand(
  db: EngineConnection,
  command: UserProfileAvatarReadCommand,
) {
  return command.type === "userProfiles.avatar.inspect"
    ? { type: command.type, inspection: inspectProfileAvatarInDatabase(db, command.profileId) }
    : {
        type: command.type,
        avatar: readProfileAvatarInDatabase(db, command.profileId, command.expected),
      };
}

export function projectUserProfileDisplay(
  profile: Omit<ProfileDisplayRow, "role" | "created_at">,
): UserProfileDisplay {
  const avatarMime = normalizeUserProfileAvatarMime(profile.avatar_mime);
  return {
    id: profile.id,
    displayName:
      userProfileDisplayName(
        profile.id,
        userProfileEditableDisplayName(profile.display_name),
        profile.githubIdentity?.login ?? profile.githubLogin,
      ) ?? null,
    avatarRevision:
      profile.avatar_sha256 && avatarMime
        ? `${profile.avatar_sha256}-${avatarMime.slice("image/".length)}`
        : String(profile.updated_at),
    hasAvatar: profile.has_avatar === 1,
    ...(profile.invitePlaceholder ? { invitePending: true as const } : {}),
  };
}

/** Prefix references navigate display rows; they never select an authentication identity. */
export function matchUserProfileReference(
  reference: string,
  exact: string | undefined,
  readMatches: (prefix: string) => string[],
): Result<string | undefined, "ambiguous"> {
  if (exact !== undefined || !/^[0-9a-f]{8,32}$/.test(reference)) {
    return ok<string | undefined, "ambiguous">(exact);
  }
  const prefix = [0, 8, 12, 16, 20]
    .map((start, index, offsets) => reference.slice(start, offsets[index + 1]))
    .filter(Boolean)
    .join("-");
  const matches = new Set(readMatches(prefix));
  return matches.size > 1
    ? err<string | undefined, "ambiguous">("ambiguous")
    : ok<string | undefined, "ambiguous">(matches.values().next().value);
}

export function resolveCatalogProfile(rows: Map<string, ProfileDisplayRow>, id: string) {
  const raw = rows.get(id);
  return rows.get(raw?.merged_into ?? id) ?? raw;
}

/** Project exact identity facts from the catalogue owner's current rows. */
export function projectCatalogUserProfileIdentity(
  resident: Map<string, ProfileDisplayRow>,
  profileId: string,
): UserProfileIdentity | undefined {
  const profile = resolveCatalogProfile(resident, profileId);
  return (
    profile && {
      profileId: profile.id,
      ...(profile.openclawIdAccountIds
        ? { openclawIdAccountIds: profile.openclawIdAccountIds }
        : {}),
      role: profile.role ?? null,
      githubLogin: profile.githubLogin ?? null,
      aliases: new Set(
        [...resident.values()]
          .filter((row) => row.id === profile.id || row.merged_into === profile.id)
          .map((row) => row.id),
      ),
    }
  );
}

/** Verified GitHub identity facts of one catalog row; a row without them exposes neither field. */
export function projectUserProfileGitHubFacts(
  row: Pick<ProfileDisplayRow, "githubAccountIds" | "enterpriseGitHubAccounts"> | undefined,
) {
  return {
    ...(row?.githubAccountIds ? { githubAccountIds: [...row.githubAccountIds] } : {}),
    ...(row?.enterpriseGitHubAccounts
      ? {
          enterpriseGitHubAccounts: row.enterpriseGitHubAccounts.map((account) => ({ ...account })),
        }
      : {}),
  };
}

/** Bind a canonical account and its original email lifetimes to the retained catalog owner. */
export function bindPreparedUserProfileIdentity(
  profileId: string,
  catalog: {
    rows: Map<string, ProfileDisplayRow>;
    bindings: UserProfileEmailBindingIndex;
    assertCurrent: (profileId: string) => void;
    release: () => void;
  },
  emailTargets?: readonly string[],
): PreparedUserProfileIdentity {
  const { rows, bindings } = catalog;
  const initial =
    emailTargets === undefined
      ? [...bindings.byEmail.values()].filter((binding) => binding.profileId === profileId)
      : [...new Set(emailTargets)].map((email) => bindings.byEmail.get(email));
  const ids = Object.freeze(
    initial.flatMap((binding) => (binding?.bindingId ? [binding.bindingId] : [])).toSorted(),
  );
  const assertCurrent = (
    requiredEmailBindingIds: readonly string[] = [],
    requiredGithubAccountIds?: readonly number[],
  ) => {
    catalog.assertCurrent(profileId);
    const profile = resolveCatalogProfile(rows, profileId);
    if (
      profile?.id !== profileId ||
      requiredEmailBindingIds.some((id) => bindings.byId.get(id) !== profileId)
    ) {
      throw new UserProfileNotFoundError(profileId);
    }
    if (requiredGithubAccountIds?.length) {
      const accounts = new Set(profile.githubAccountIds);
      if (requiredGithubAccountIds.some((accountId) => !accounts.has(accountId))) {
        throw new UserProfileNotFoundError(profileId);
      }
    }
    return profile;
  };
  function readCurrentProfile(
    this: void,
    requiredEmailBindingIds?: readonly string[],
    requiredGithubAccountIds?: readonly number[],
  ) {
    const profile = assertCurrent(requiredEmailBindingIds, requiredGithubAccountIds);
    return {
      profileId,
      ...(profile.openclawIdAccountIds
        ? { openclawIdAccountIds: profile.openclawIdAccountIds }
        : {}),
      assignedRole: profile.role || null,
      githubLogin: profile.githubLogin ?? null,
    };
  }
  return {
    readCurrentProfile,
    readCurrentRevision: assertCurrent,
    get emailBindingIds() {
      assertCurrent();
      if (
        initial.some(
          (binding) => !binding || binding.profileId !== profileId || binding.bindingId === null,
        )
      ) {
        throw new UserProfileNotFoundError(profileId);
      }
      return ids;
    },
    readCurrentFacts(this: void, requiredEmailBindingIds) {
      const profile = readCurrentProfile(requiredEmailBindingIds);
      const aliases = new Set([profileId]);
      for (const row of rows.values()) {
        if (row.merged_into === profileId) {
          aliases.add(row.id);
        }
      }
      return {
        profile: {
          profileId: profile.profileId,
          ...(profile.openclawIdAccountIds
            ? { openclawIdAccountIds: profile.openclawIdAccountIds }
            : {}),
          emails: [...(bindings.emailsByProfile.get(profileId) ?? [])].toSorted(),
          ...projectUserProfileGitHubFacts(rows.get(profileId)),
          ...(rows.get(profileId)?.hasOpenClawIdIdentity ? { hasOpenClawIdIdentity: true } : {}),
          assignedRole: profile.assignedRole,
          githubLogin: profile.githubLogin,
        },
        aliases,
      };
    },
    release: catalog.release,
  };
}
