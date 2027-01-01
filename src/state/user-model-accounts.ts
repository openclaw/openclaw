import { randomUUID } from "node:crypto";
import { toUSVString } from "node:util";
import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { z } from "zod";
import { inlineAuthProfileCredentialSchema } from "../agents/auth-profiles/credential-schema.js";
import { readCredentialDisplayName } from "../agents/auth-profiles/identity.js";
import { coerceProfileUsageStats } from "../agents/auth-profiles/profile-usage-stats.js";
import type { AuthProfileCredential, UserModelAuthProfile } from "../agents/auth-profiles/types.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { SECRET_STORE_VALUE_MAX_BYTES } from "../secrets/store/secret-store-validation-error.js";
import {
  executeExistingOpenClawStateRead,
  withExistingOpenClawStateDatabaseReadOnly,
} from "./openclaw-state-db-readonly.js";
import { ensureSecretStoreSchema } from "./openclaw-state-db-schema-additive.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import type { DB } from "./openclaw-state-db.generated.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabaseOptions,
} from "./openclaw-state-db.js";
import { captureOpenClawStateReadWorkerContext } from "./openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";
import { personalCredentialPublication } from "./user-model-account-authority.js";
import { isUserModelAuthProfileId, parseUserModelAuthProfileId } from "./user-model-account-id.js";
import {
  invalidUserModelAccounts as invalidAccounts,
  readSelectedUserModelAccountRecords,
  readUserModelAccountLinksRecord,
  readUserModelAccountRecord as readRecord,
  userModelAccountRecordValue as accountRecordValue,
  type UserModelAccountRecordName as AccountRecordName,
} from "./user-model-account-records.kernel.js";
import {
  captureUserProfileModelAccountLinksAuthority,
  publishUserProfileModelAccountLinksChange,
} from "./user-profile-events.js";
import {
  selectResolvedUserProfile,
  selectResolvedUserProfileMetadataById,
  userProfilesDb,
} from "./user-profiles-internal.js";

const credentialSchema = inlineAuthProfileCredentialSchema.refine(
  (credential) => credential.copyToAgents !== true,
  "Personal model accounts cannot be copied to agent stores.",
);
const linksSchema = z.strictObject({
  version: z.literal(1),
  links: z.record(
    z.string(),
    z.strictObject({ authProfileId: z.string().min(1), updatedAt: z.number() }).nullable(),
  ),
});
const profileSchema = z.strictObject({
  version: z.literal(1),
  credential: credentialSchema,
  usageStats: z.unknown().transform(coerceProfileUsageStats).optional(),
  authorizationId: z.uuid().optional(),
});
type UserModelLinks = z.infer<typeof linksSchema>;

export type UserProfileAuthLink = { provider: string; authProfileId: string; updatedAt: number };
export type PersonalCatalogSelection = { profileId: string } | { requesterProfileId: string };
export type PersonalCatalogProfiles = {
  links: UserProfileAuthLink[];
  profiles: Record<string, UserModelAuthProfile>;
};
export type UserModelAccount = ReturnType<typeof accountSummary>;

const MODEL_ACCOUNTS_PAGE_SIZE = 50;

function parseRecord<T>(value: string, schema: z.ZodType<T>): T {
  if (Buffer.byteLength(value, "utf8") > SECRET_STORE_VALUE_MAX_BYTES) {
    throw invalidAccounts();
  }
  const result = schema.safeParse(safeParseJson(value));
  if (!result.success) {
    throw invalidAccounts();
  }
  return result.data;
}

function resolveOwner(db: EngineConnection, profileId: string): string | undefined {
  if (!tableExists(db, "user_profiles")) {
    return undefined;
  }
  const profile = selectResolvedUserProfile(
    db,
    profileId,
    userProfilesDb(db).selectFrom("user_profiles").select(["id", "merged_into"]),
  );
  return profile && !profile.merged_into ? profile.id : undefined;
}

function requireOwner(db: EngineConnection, profileId: string): string {
  const owner = resolveOwner(db, profileId);
  if (!owner) {
    throw new Error("Personal model account owner is unavailable; refresh Profile and try again.");
  }
  return owner;
}

function writeRecord(
  db: EngineConnection,
  owner: string,
  name: AccountRecordName,
  value: string,
): void {
  if (Buffer.byteLength(value, "utf8") > SECRET_STORE_VALUE_MAX_BYTES) {
    throw new Error("Personal model account entry exceeds the 64 KiB secret-store limit.");
  }
  ensureSecretStoreSchema(db);
  const now = Date.now();
  const mutable = {
    value,
    kind: "secret",
    allowed_hosts: null,
    deleted_at_ms: null,
    updated_at_ms: now,
    updated_by: null,
  };
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<Pick<DB, "secret_store_entries">>(db)
      .insertInto("secret_store_entries")
      .values({
        scope_kind: "identity",
        scope_id: owner,
        name,
        created_at_ms: now,
        ...mutable,
      })
      .onConflict((conflict) =>
        conflict.columns(["scope_kind", "scope_id", "name"]).doUpdateSet(mutable),
      ),
  );
}

function readLinks(db: EngineConnection, owner: string): UserModelLinks {
  const raw = readRecord(db, owner, "model-accounts");
  return raw === undefined ? { version: 1, links: {} } : parseRecord(raw, linksSchema);
}

function writeLinks(
  db: EngineConnection,
  owner: string,
  links: UserModelLinks,
  changed = true,
): void {
  writeRecord(db, owner, "model-accounts", JSON.stringify(linksSchema.parse(links)));
  if (changed) {
    publishUserProfileModelAccountLinksChange(db, owner);
  }
}

function readProfile(
  db: EngineConnection,
  owner: string,
  authProfileId: string,
): z.infer<typeof profileSchema> | undefined {
  if (!isUserModelAuthProfileId(authProfileId)) {
    return undefined;
  }
  const raw = readRecord(db, owner, `model-account:${authProfileId}`);
  if (raw === undefined) {
    return undefined;
  }
  const record = parseRecord(raw, profileSchema);
  registerUserModelAuthProfileSecrets(record.credential);
  return record;
}

function parseProfileRecord(raw: string | undefined): UserModelAuthProfile | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const { credential, usageStats } = parseRecord(raw, profileSchema);
  registerUserModelAuthProfileSecrets(credential);
  return { credential, usageStats };
}

export function registerUserModelAuthProfileSecrets(credential: AuthProfileCredential): void {
  if (credential.type === "oauth") {
    registerSecretValueForRedaction(credential.access);
    registerSecretValueForRedaction(credential.refresh);
    if (credential.idToken) {
      registerSecretValueForRedaction(credential.idToken);
    }
  } else if (credential.type === "token") {
    if (credential.token !== undefined) {
      registerSecretValueForRedaction(credential.token);
    }
  } else if (credential.key !== undefined) {
    registerSecretValueForRedaction(credential.key);
  }
}

export function encodeUserModelAuthProfile(profile: UserModelAuthProfile): string {
  return JSON.stringify(profileSchema.parse({ version: 1, ...profile }));
}

export function normalizeUserModelAuthProfile(profile: UserModelAuthProfile): UserModelAuthProfile {
  const { credential, usageStats } = parseRecord(
    encodeUserModelAuthProfile(profile),
    profileSchema,
  );
  return { credential, usageStats };
}

function writeProfile(
  db: EngineConnection,
  owner: string,
  authProfileId: string,
  profile: UserModelAuthProfile,
  authorizationId: string | undefined,
  replacement = false,
): UserModelAuthProfile {
  const record = profileSchema.parse({ version: 1, ...profile, authorizationId });
  writeRecord(db, owner, `model-account:${authProfileId}`, JSON.stringify(record));
  personalCredentialPublication.stagePostimages(db, [
    { id: authProfileId, credential: record.credential, authorizationId, replacement },
  ]);
  return { credential: record.credential, usageStats: record.usageStats };
}

function accountLinks(record: UserModelLinks): UserProfileAuthLink[] {
  return Object.entries(record.links)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .flatMap(([provider, link]) => (link ? [{ provider, ...link }] : []));
}

function credentialOwner(db: EngineConnection, authProfileId: string): string | undefined {
  const locator = parseUserModelAuthProfileId(authProfileId);
  return locator ? resolveOwner(db, locator.ownerProfileId) : undefined;
}

function accountSummary(authProfileId: string, value: string, links: UserModelLinks) {
  const { credential } = parseRecord(value, profileSchema);
  const identity = [credential.email?.trim(), readCredentialDisplayName(credential)].filter(
    Boolean,
  );
  return {
    authProfileId,
    provider: credential.provider,
    label: truncateUtf16Safe(
      toUSVString([...new Set(identity)].join(" · ") || credential.provider),
      256,
    ),
    authType: credential.type,
    selected: links.links[credential.provider]?.authProfileId === authProfileId,
  };
}

export function listUserModelAccounts(
  params: { profileId: string; cursor?: string },
  options: OpenClawStateDatabaseOptions = {},
): { accounts: UserModelAccount[]; nextCursor?: string } {
  return (
    withExistingOpenClawStateDatabaseReadOnly(({ db }) => {
      const owner = requireOwner(db, params.profileId);
      if (!tableExists(db, "secret_store_entries")) {
        return { accounts: [] };
      }
      const links = readLinks(db, owner);
      let query = getNodeSqliteKysely<Pick<DB, "secret_store_entries">>(db)
        .selectFrom("secret_store_entries")
        .select(["name", "value", "kind", "allowed_hosts"])
        .where("scope_kind", "=", "identity")
        .where("scope_id", "=", owner)
        .where("name", "like", "model-account:%")
        .where("deleted_at_ms", "is", null)
        .orderBy("name")
        .limit(MODEL_ACCOUNTS_PAGE_SIZE + 1);
      if (params.cursor) {
        query = query.where("name", ">", `model-account:${params.cursor}`);
      }
      const rows = executeSqliteQuerySync(db, query).rows;
      const accounts = rows.slice(0, MODEL_ACCOUNTS_PAGE_SIZE).map((row) => {
        if (row.kind !== "secret" || row.allowed_hosts !== null) {
          throw invalidAccounts();
        }
        return accountSummary(row.name.slice("model-account:".length), row.value, links);
      });
      const last = accounts.at(-1);
      return {
        accounts,
        ...(rows.length > MODEL_ACCOUNTS_PAGE_SIZE && last
          ? { nextCursor: last.authProfileId }
          : {}),
      };
    }, options) ?? { accounts: [] }
  );
}

export function readUserModelAccountSummary(
  params: { profileId: string; authProfileId: string },
  options: OpenClawStateDatabaseOptions = {},
): UserModelAccount | undefined {
  return withExistingOpenClawStateDatabaseReadOnly(
    ({ db }) => readUserModelAccountSummaryInDatabase(db, params),
    options,
  );
}

export function readUserModelAccountSummaryInDatabase(
  db: EngineConnection,
  params: { profileId: string; authProfileId: string },
): UserModelAccount | undefined {
  const owner = resolveOwner(db, params.profileId);
  if (!owner || credentialOwner(db, params.authProfileId) !== owner) {
    return undefined;
  }
  const value = readRecord(db, owner, `model-account:${params.authProfileId}`);
  return value === undefined
    ? undefined
    : accountSummary(params.authProfileId, value, readLinks(db, owner));
}

export function readUserModelAccountSelectionInDatabase(
  db: EngineConnection,
  params: { profileId?: string; authProfileId: string },
) {
  const locator = parseUserModelAuthProfileId(params.authProfileId);
  const requester =
    params.profileId && params.profileId !== locator?.ownerProfileId
      ? resolveOwner(db, params.profileId)
      : undefined;
  const owner =
    locator && tableExists(db, "user_profiles")
      ? selectResolvedUserProfileMetadataById(db, locator.ownerProfileId)
      : undefined;
  const ownsAccount =
    owner &&
    !owner.merged_into &&
    (params.profileId === locator?.ownerProfileId || requester === owner.id);
  const value = ownsAccount
    ? readRecord(db, owner.id, `model-account:${params.authProfileId}`)
    : undefined;
  return {
    personal:
      value !== undefined && owner
        ? accountSummary(params.authProfileId, value, readLinks(db, owner.id))
        : undefined,
    owner: owner ? { profileId: owner.id, displayName: owner.display_name } : undefined,
  };
}

export function readUserModelAuthProfile(
  authProfileId: string,
  options: OpenClawStateDatabaseOptions = {},
): UserModelAuthProfile | undefined {
  return withExistingOpenClawStateDatabaseReadOnly(
    ({ db }) =>
      readPersonalCatalogProfilesInDatabase(db, { profileId: authProfileId }).profiles[
        authProfileId
      ],
    options,
  );
}

export function readPersonalCatalogProfilesInDatabase(
  db: EngineConnection,
  selection: PersonalCatalogSelection,
): PersonalCatalogProfiles {
  const links =
    "requesterProfileId" in selection
      ? listUserProfileAuthLinksInDatabase(db, selection.requesterProfileId)
      : [];
  const profileIds =
    "profileId" in selection ? [selection.profileId] : links.map((link) => link.authProfileId);
  const profiles: PersonalCatalogProfiles["profiles"] = {};
  for (const { id, ...record } of readSelectedUserModelAccountRecords(db, profileIds)) {
    const profile = parseProfileRecord(accountRecordValue(record));
    if (profile) {
      profiles[id] = profile;
    }
  }
  return { links, profiles };
}

export function updateUserModelAuthProfile(
  authProfileId: string,
  update: (profile: UserModelAuthProfile) => boolean,
  options: OpenClawStateDatabaseOptions = {},
  admit?: (
    operation: { stage: "transaction" } | { stage: "commit"; profile: UserModelAuthProfile },
  ) => void,
): boolean {
  admit?.({ stage: "transaction" });
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      const owner = credentialOwner(db, authProfileId);
      const record = owner ? readProfile(db, owner, authProfileId) : undefined;
      if (!owner || !record) {
        return false;
      }
      const current = { credential: record.credential, usageStats: record.usageStats };
      const provider = current.credential.provider;
      if (!update(current)) {
        return false;
      }
      if (current.credential.provider !== provider) {
        throw new Error("A personal model account refresh cannot change its provider.");
      }
      const profile = writeProfile(db, owner, authProfileId, current, record.authorizationId);
      admit?.({ stage: "commit", profile });
      return true;
    },
    options,
    { operationLabel: "users.model-accounts.update" },
  );
}

export function readPersonalAuthProfileAuthorizationInDatabase(
  db: EngineConnection,
  authProfileId: string,
): { ownerProfileId: string; authorizationId?: string } | undefined {
  const ownerProfileId = credentialOwner(db, authProfileId);
  const raw = ownerProfileId && readRecord(db, ownerProfileId, `model-account:${authProfileId}`);
  if (!ownerProfileId || raw === undefined) {
    return undefined;
  }
  return { ownerProfileId, authorizationId: parseRecord(raw, profileSchema).authorizationId };
}

export function enrollPersonalAuthProfileAuthorizationInDatabase(
  db: EngineConnection,
  params: { profileId: string; authProfileId: string },
): { ownerProfileId: string; authorizationId: string } | undefined {
  const owner = credentialOwner(db, params.authProfileId);
  if (!owner || resolveOwner(db, params.profileId) !== owner) {
    return undefined;
  }
  const record = readProfile(db, owner, params.authProfileId);
  if (!record) {
    return undefined;
  }
  const authorizationId = record.authorizationId ?? randomUUID();
  if (!record.authorizationId) {
    writeProfile(db, owner, params.authProfileId, record, authorizationId);
  }
  return { ownerProfileId: owner, authorizationId };
}

export function connectUserModelAccount(
  params: {
    ownerProfileId: string;
    credential: AuthProfileCredential;
    assertCurrent: (stage: "transaction" | "commit") => void;
    replacement?: { id: string; credential: AuthProfileCredential };
  },
  options: OpenClawStateDatabaseOptions = {},
): { authProfileId: string; links: UserProfileAuthLink[] } {
  const credential = credentialSchema.parse(params.credential);
  const replacement = params.replacement;
  params.assertCurrent("transaction");
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      const owner = requireOwner(db, params.ownerProfileId);
      if (owner !== params.ownerProfileId) {
        throw new Error("Personal model account owner changed; refresh Profile and try again.");
      }
      const record = readLinks(db, owner);
      const canReplace =
        replacement &&
        record.links[credential.provider]?.authProfileId === replacement.id &&
        JSON.stringify(readProfile(db, owner, replacement.id)?.credential) ===
          JSON.stringify(replacement.credential);
      const authProfileId = canReplace ? replacement.id : `personal:${owner}:${randomUUID()}`;
      record.links[credential.provider] = { authProfileId, updatedAt: Date.now() };
      writeProfile(db, owner, authProfileId, { credential }, randomUUID(), true);
      writeLinks(db, owner, record);
      params.assertCurrent("commit");
      return { authProfileId, links: accountLinks(record) };
    },
    options,
    { operationLabel: "users.model-accounts.connect" },
  );
}

export function readSelectedUserModelAccount(
  profileId: string,
  provider: string,
  options: OpenClawStateDatabaseOptions = {},
): { id: string; credential: AuthProfileCredential } | undefined {
  return withExistingOpenClawStateDatabaseReadOnly(({ db }) => {
    const owner = requireOwner(db, profileId);
    const id = readLinks(db, owner).links[provider]?.authProfileId;
    const profile =
      id && credentialOwner(db, id) === owner ? readProfile(db, owner, id) : undefined;
    return id && profile?.credential.provider === provider
      ? { id, credential: profile.credential }
      : undefined;
  }, options);
}

export function listUserProfileAuthLinks(
  profileId: string,
  options: OpenClawStateDatabaseOptions = {},
): UserProfileAuthLink[] {
  return (
    withExistingOpenClawStateDatabaseReadOnly(
      ({ db }) => listUserProfileAuthLinksInDatabase(db, profileId),
      options,
    ) ?? []
  );
}

export function listUserProfileAuthLinksInDatabase(
  db: EngineConnection,
  profileId: string,
): UserProfileAuthLink[] {
  const raw = readUserModelAccountLinksRecord(db, profileId);
  return raw === undefined ? [] : accountLinks(parseRecord(raw, linksSchema));
}

type AuthLinkRead = {
  links: UserProfileAuthLink[];
  authority: ReturnType<typeof captureUserProfileModelAccountLinksAuthority>;
};
type AuthLinkReadOptions = Pick<OpenClawStateDatabaseOptions, "path" | "env"> & {
  context?: OpenClawStateWorkerContext;
};
const userProfileAuthLinks = new Map<string, AuthLinkRead>();

function copyAuthLinkRead({ links, authority }: AuthLinkRead) {
  return { links: links.map((link) => ({ ...link })), isCurrent: authority.selectionCurrent };
}

export async function readUserProfileAuthLinksAsync(
  profileId: string,
  options: AuthLinkReadOptions = {},
): Promise<{ links: UserProfileAuthLink[]; isCurrent: () => boolean }> {
  const context = options.context ?? captureOpenClawStateReadWorkerContext(options);
  const key = JSON.stringify([context.admission.databasePath, profileId]);
  const cached = userProfileAuthLinks.get(key);
  if (cached?.authority()) {
    return copyAuthLinkRead(cached);
  }
  const authority = captureUserProfileModelAccountLinksAuthority(context.admission, profileId);
  const reply = await executeExistingOpenClawStateRead(
    { path: context.admission.databasePath, env: context.environment },
    { type: "userModelAccounts.links", profileId },
    { context, current: true, preferIndependentWarmRead: true },
  );
  context.admission.assertCurrent();
  const entry = { links: reply?.links ?? [], authority };
  userProfileAuthLinks.set(key, entry);
  pruneMapToMaxSize(userProfileAuthLinks, 512);
  return copyAuthLinkRead(entry);
}

export async function listUserProfileAuthLinksAsync(
  profileId: string,
  options: AuthLinkReadOptions = {},
): Promise<UserProfileAuthLink[]> {
  return (await readUserProfileAuthLinksAsync(profileId, options)).links;
}

export function renameUserProfileAuthLinks(
  profileIdMap: ReadonlyMap<string, string>,
  options: OpenClawStateDatabaseOptions = {},
): number {
  if (profileIdMap.size === 0) {
    return 0;
  }
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      if (!tableExists(db, "secret_store_entries")) {
        return 0;
      }
      const query = getNodeSqliteKysely<Pick<DB, "secret_store_entries">>(db);
      const rows = executeSqliteQuerySync(
        db,
        query
          .selectFrom("secret_store_entries")
          .select("scope_id")
          .where("scope_kind", "=", "identity")
          .where("name", "=", "model-accounts")
          .where("deleted_at_ms", "is", null),
      ).rows;
      const replacements: Array<{ owner: string; value: string }> = [];
      for (const row of rows) {
        if (resolveOwner(db, row.scope_id) !== row.scope_id) {
          continue;
        }
        const record = readLinks(db, row.scope_id);
        let changed = false;
        for (const link of Object.values(record.links)) {
          if (!link) {
            continue;
          }
          const renamed = profileIdMap.get(link.authProfileId);
          if (renamed !== undefined && renamed !== link.authProfileId) {
            link.authProfileId = renamed;
            changed = true;
          }
        }
        if (changed) {
          const value = JSON.stringify(record);
          parseRecord(value, linksSchema);
          replacements.push({ owner: row.scope_id, value });
        }
      }
      for (const { owner, value } of replacements) {
        executeSqliteQuerySync(
          db,
          query
            .updateTable("secret_store_entries")
            .set({ value })
            .where("scope_kind", "=", "identity")
            .where("scope_id", "=", owner)
            .where("name", "=", "model-accounts")
            .where("deleted_at_ms", "is", null),
        );
      }
      for (const { owner } of replacements) {
        publishUserProfileModelAccountLinksChange(db, owner);
      }
      return replacements.length;
    },
    options,
    { operationLabel: "users.model-accounts.rename-auth-profiles" },
  );
}

export function setUserProfileAuthLink(
  params: {
    profileId: string;
    provider: string;
    authProfileId: string;
    assertCurrent?: (stage: "transaction" | "commit") => void;
  },
  options: OpenClawStateDatabaseOptions = {},
): UserProfileAuthLink[] {
  params.assertCurrent?.("transaction");
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      const owner = requireOwner(db, params.profileId);
      const record = readLinks(db, owner);
      if (
        isUserModelAuthProfileId(params.authProfileId) &&
        (credentialOwner(db, params.authProfileId) !== owner ||
          readProfile(db, owner, params.authProfileId)?.credential.provider !== params.provider)
      ) {
        throw new Error("Personal model account does not belong to this profile and provider.");
      }
      record.links[params.provider] = {
        authProfileId: params.authProfileId,
        updatedAt: Date.now(),
      };
      writeLinks(db, owner, record);
      params.assertCurrent?.("commit");
      return accountLinks(record);
    },
    options,
    { operationLabel: "users.model-accounts.link" },
  );
}

export function clearUserProfileAuthLink(
  params: Omit<Parameters<typeof setUserProfileAuthLink>[0], "authProfileId">,
  options: OpenClawStateDatabaseOptions = {},
): UserProfileAuthLink[] {
  params.assertCurrent?.("transaction");
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      const owner = requireOwner(db, params.profileId);
      const record = readLinks(db, owner);
      record.links[params.provider] = null;
      writeLinks(db, owner, record);
      params.assertCurrent?.("commit");
      return accountLinks(record);
    },
    options,
    { operationLabel: "users.model-accounts.unlink" },
  );
}

export function mergeUserModelAccounts(
  db: EngineConnection,
  source: string,
  target: string,
): boolean {
  if (!tableExists(db, "secret_store_entries")) {
    return false;
  }
  if (requireOwner(db, source) !== source || requireOwner(db, target) !== target) {
    throw new Error("Personal model account merge requires current profile owners.");
  }
  const sourceRecord = readLinks(db, source);
  const targetRecord = readLinks(db, target);
  const added = Object.keys(sourceRecord.links).filter(
    (provider) => !Object.hasOwn(targetRecord.links, provider),
  );
  const changed = added.some((provider) => sourceRecord.links[provider] !== null);
  if (added.length) {
    writeLinks(
      db,
      target,
      {
        version: 1,
        links: { ...sourceRecord.links, ...targetRecord.links },
      },
      changed,
    );
  }
  const query = getNodeSqliteKysely<Pick<DB, "secret_store_entries">>(db);
  executeSqliteQuerySync(
    db,
    query
      .insertInto("secret_store_entries")
      .columns([
        "scope_kind",
        "scope_id",
        "name",
        "value",
        "kind",
        "allowed_hosts",
        "created_at_ms",
        "updated_at_ms",
        "updated_by",
        "deleted_at_ms",
      ])
      .expression(
        query
          .selectFrom("secret_store_entries")
          .select((eb) => [
            "scope_kind",
            eb.val(target).as("scope_id"),
            "name",
            "value",
            "kind",
            "allowed_hosts",
            "created_at_ms",
            "updated_at_ms",
            "updated_by",
            "deleted_at_ms",
          ])
          .where("scope_kind", "=", "identity")
          .where("scope_id", "=", source)
          .where("name", "like", "model-account:%"),
      )
      .onConflict((conflict) => conflict.columns(["scope_kind", "scope_id", "name"]).doNothing()),
  );
  executeSqliteQuerySync(
    db,
    query
      .deleteFrom("secret_store_entries")
      .where("scope_kind", "=", "identity")
      .where("scope_id", "=", source)
      .where((eb) =>
        eb.or([eb("name", "=", "model-accounts"), eb("name", "like", "model-account:%")]),
      ),
  );
  publishUserProfileModelAccountLinksChange(db, source);
  return changed;
}
