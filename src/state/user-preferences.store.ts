import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  normalizeBackgroundPreference,
  USER_BACKGROUND_PREFERENCE_KEY,
} from "../../packages/gateway-protocol/src/schema/background-preferences.js";
import {
  CRON_FAILURE_DISMISSALS_KEY,
  readCronFailureDismissals,
} from "../../packages/gateway-protocol/src/schema/cron-failure-dismissals.js";
import {
  normalizeGitCoauthorOrganizationIdentity,
  GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY,
} from "../../packages/gateway-protocol/src/schema/git-coauthor-identity.js";
import {
  parseSidebarSessionReference,
  UI_PERSONAL_SESSION_GROUPS_PREFERENCE_KEY,
  UI_RAIL_SHORTCUTS_PREFERENCE_KEY,
} from "../../packages/gateway-protocol/src/schema/ui-navigation-preferences.js";
import {
  GIT_COAUTHOR_PREFERENCE_KEY,
  USER_PREFS_PROFILE_KEY_LIMIT,
} from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import type { DB as OpenClawStateKyselyDatabase } from "./openclaw-state-db.generated.js";
import { createOpenClawStateSchemaEnsurer } from "./openclaw-state-feature-schema-ensure.js";
import { isOwnedBackgroundPreference } from "./user-background.store.js";
import {
  assertUserPreferenceWriteNotHeld,
  publishUserPreferencesChange,
} from "./user-preferences-publication.js";
import type {
  PreparedUserPreferenceUpdate,
  UserPreferenceError,
} from "./user-preferences.types.js";
import { publishUserProfileAuthorityChange } from "./user-profile-events.js";

type UserPreferencesDatabase = Pick<OpenClawStateKyselyDatabase, "user_preferences">;
const personalPinPreferenceKeys: readonly string[] = [
  UI_RAIL_SHORTCUTS_PREFERENCE_KEY,
  UI_PERSONAL_SESSION_GROUPS_PREFERENCE_KEY,
];
const NEW_SESSION_PREFERENCE_KEY_PREFIX = "new-session.v1:";
const NEW_SESSION_PALETTE_PREFERENCE_KEY = "new-session.palette.v1";

export const ensureUserPreferencesSchema = createOpenClawStateSchemaEnsurer({
  table: "user_preferences",
  operationLabel: "users.preferences.schema.ensure",
});

export function updatesGitCoauthorPreference(update: PreparedUserPreferenceUpdate): boolean {
  const keys = new Set([GIT_COAUTHOR_PREFERENCE_KEY, GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY]);
  return (
    update.serialized.some(({ prefKey }) => keys.has(prefKey)) ||
    update.deletionKeys.some((key) => keys.has(key))
  );
}

export function updatesPersonalSessionPins(update: PreparedUserPreferenceUpdate): boolean {
  return (
    update.serialized.some(({ prefKey }) => personalPinPreferenceKeys.includes(prefKey)) ||
    update.deletionKeys.some((key) => personalPinPreferenceKeys.includes(key))
  );
}

export function deleteUserPreference(
  database: EngineConnection,
  profileId: string,
  key: string,
): void {
  const db = getNodeSqliteKysely<UserPreferencesDatabase>(database);
  if (personalPinPreferenceKeys.includes(key)) {
    assertUserPreferenceWriteNotHeld(database);
  }
  if (!tableExists(database, "user_preferences")) {
    return;
  }
  executeSqliteQuerySync(
    database,
    db
      .deleteFrom("user_preferences")
      .where("profile_id", "=", profileId)
      .where("pref_key", "=", key),
  );
  publishUserPreferencesChange(database, { profileId, keys: [key] });
}

export function selectUserPreferenceValues(
  database: EngineConnection,
  profileIds: readonly string[],
  key: string,
): Map<string, unknown> {
  if (profileIds.length === 0 || !tableExists(database, "user_preferences")) {
    return new Map();
  }
  const rows = executeSqliteQuerySync(
    database,
    getNodeSqliteKysely<UserPreferencesDatabase>(database)
      .selectFrom("user_preferences")
      .select(["profile_id", "value_json"])
      .where("profile_id", "in", [...profileIds])
      .where("pref_key", "=", key),
  ).rows;
  return new Map(
    rows.map((row) => [row.profile_id, JSON.parse(row.value_json) as unknown] as const),
  );
}

/** Worker-side union keeps another profile's reference protective when one person unpins. */
export function selectPersonalPinnedSessionKeys(database: EngineConnection): string[] {
  if (!tableExists(database, "user_preferences")) {
    return [];
  }
  const keys = new Set<string>();
  const db = getNodeSqliteKysely<UserPreferencesDatabase>(database);
  for (const row of iterateSqliteQuerySync(
    database,
    db
      .selectFrom("user_preferences")
      .select(["pref_key", "value_json"])
      .where("pref_key", "in", personalPinPreferenceKeys),
  )) {
    const entries: unknown = JSON.parse(row.value_json);
    if (!Array.isArray(entries)) {
      continue;
    }
    if (row.pref_key === UI_PERSONAL_SESSION_GROUPS_PREFERENCE_KEY) {
      for (const group of entries) {
        if (!isRecord(group) || !Array.isArray(group.sessionKeys)) {
          continue;
        }
        // Group membership stores raw session keys, unlike sidebar shortcut references.
        for (const value of group.sessionKeys) {
          const key = normalizeOptionalString(value);
          if (key) {
            keys.add(key);
          }
        }
      }
      continue;
    }
    for (const entry of entries) {
      const key = parseSidebarSessionReference(entry);
      if (key) {
        keys.add(key);
      }
    }
  }
  return [...keys].toSorted();
}

function readPreferenceKeys(database: EngineConnection, profileId: string): Set<string> {
  const db = getNodeSqliteKysely<UserPreferencesDatabase>(database);
  return new Set(
    executeSqliteQuerySync(
      database,
      db.selectFrom("user_preferences").select("pref_key").where("profile_id", "=", profileId),
    ).rows.map((row) => row.pref_key),
  );
}

function userPreferenceKeyCount(keys: ReadonlySet<string>): number {
  // Gateway-owned profile records do not consume the generic preference allowance.
  return (
    keys.size -
    Number(keys.has(GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY)) -
    Number(keys.has(CRON_FAILURE_DISMISSALS_KEY))
  );
}

/** Moves one retired profile's preferences without overwriting the merge target's choices. */
export function mergeUserPreferences(
  database: EngineConnection,
  sourceProfileId: string,
  targetProfileId: string,
): void {
  if (sourceProfileId === targetProfileId || !tableExists(database, "user_preferences")) {
    return;
  }
  const db = getNodeSqliteKysely<UserPreferencesDatabase>(database);
  assertUserPreferenceWriteNotHeld(database);
  const targetKeys = readPreferenceKeys(database, targetProfileId);
  const rows = executeSqliteQuerySync(
    database,
    db
      .selectFrom("user_preferences")
      .selectAll()
      .where("profile_id", "=", sourceProfileId)
      .orderBy("pref_key", "asc"),
  ).rows;
  for (const row of rows) {
    if (row.pref_key === CRON_FAILURE_DISMISSALS_KEY) {
      const receipts = readCronFailureDismissals(JSON.parse(row.value_json));
      for (const [id, at] of readProfileCronFailureDismissals(database, targetProfileId)) {
        receipts.set(id, Math.max(receipts.get(id) ?? 0, at));
      }
      saveProfileCronFailureDismissals(database, targetProfileId, receipts);
      continue;
    }
    if (targetKeys.has(row.pref_key)) {
      continue;
    }
    if (
      row.pref_key !== GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY &&
      userPreferenceKeyCount(targetKeys) >= USER_PREFS_PROFILE_KEY_LIMIT
    ) {
      continue;
    }
    // A discarded source upload must not leave its custom selection dangling on the target.
    const background =
      row.pref_key === USER_BACKGROUND_PREFERENCE_KEY
        ? normalizeBackgroundPreference(JSON.parse(row.value_json))
        : undefined;
    const valueJson =
      background && !isOwnedBackgroundPreference(database, targetProfileId, background)
        ? JSON.stringify({ ...background, source: { kind: "none" } })
        : row.value_json;
    executeSqliteQuerySync(
      database,
      db
        .insertInto("user_preferences")
        .values({ ...row, value_json: valueJson, profile_id: targetProfileId })
        .onConflict((conflict) => conflict.columns(["profile_id", "pref_key"]).doNothing()),
    );
    targetKeys.add(row.pref_key);
  }
  executeSqliteQuerySync(
    database,
    db.deleteFrom("user_preferences").where("profile_id", "=", sourceProfileId),
  );
  publishUserPreferencesChange(database);
}

export function readUserPreferences(
  sqlite: EngineConnection,
  profileId: string,
  keys?: readonly string[],
): Record<string, unknown> {
  if (keys?.length === 0) {
    return {};
  }
  const kysely = getNodeSqliteKysely<UserPreferencesDatabase>(sqlite);
  let query = kysely
    .selectFrom("user_preferences")
    .select(["pref_key", "value_json"])
    .where("profile_id", "=", profileId)
    .orderBy("pref_key", "asc");
  if (keys) {
    query = query.where("pref_key", "in", [...keys]);
  }
  return Object.fromEntries(
    executeSqliteQuerySync(sqlite, query).rows.map((row) => [
      row.pref_key,
      JSON.parse(row.value_json) as unknown,
    ]),
  );
}

function readProfileCronFailureDismissals(db: EngineConnection, profileId: string) {
  const entries = readUserPreferences(db, profileId, [CRON_FAILURE_DISMISSALS_KEY]);
  return readCronFailureDismissals(entries[CRON_FAILURE_DISMISSALS_KEY]);
}

function upsertUserPreferenceValues(
  sqlite: EngineConnection,
  profileId: string,
  entries: PreparedUserPreferenceUpdate["serialized"],
) {
  const updatedAtMs = Date.now();
  executeSqliteQuerySync(
    sqlite,
    getNodeSqliteKysely<UserPreferencesDatabase>(sqlite)
      .insertInto("user_preferences")
      .values(
        entries.map(({ prefKey, valueJson }) => ({
          profile_id: profileId,
          pref_key: prefKey,
          value_json: valueJson,
          updated_at_ms: updatedAtMs,
        })),
      )
      .onConflict((conflict) =>
        conflict.columns(["profile_id", "pref_key"]).doUpdateSet({
          value_json: (eb) => eb.ref("excluded.value_json"),
          updated_at_ms: (eb) => eb.ref("excluded.updated_at_ms"),
        }),
      ),
  );
}

function saveProfileCronFailureDismissals(
  db: EngineConnection,
  profileId: string,
  receipts: ReadonlyMap<string, number>,
) {
  upsertUserPreferenceValues(db, profileId, [
    {
      prefKey: CRON_FAILURE_DISMISSALS_KEY,
      valueJson: JSON.stringify(Object.fromEntries(receipts)),
    },
  ]);
  publishUserPreferencesChange(db, { profileId, keys: [CRON_FAILURE_DISMISSALS_KEY] });
}

/** Called inside the profile worker transaction. A late browser import never replaces a reviewed run. */
export function acknowledgeProfileCronFailure(
  db: EngineConnection,
  profileId: string,
  failure: NonNullable<PreparedUserPreferenceUpdate["cronFailure"]>,
): number {
  const receipts = readProfileCronFailureDismissals(db, profileId);
  const previous = receipts.get(failure.jobId);
  if (previous !== undefined && (failure.adopt || previous >= failure.failedAtMs)) {
    return previous;
  }
  receipts.set(failure.jobId, failure.failedAtMs);
  saveProfileCronFailureDismissals(db, profileId, receipts);
  return failure.failedAtMs;
}

export function writeUserPreferences(
  sqlite: EngineConnection,
  profileId: string,
  update: PreparedUserPreferenceUpdate,
): Result<void, UserPreferenceError> {
  const { expected } = update;
  let { serialized, deletionKeys } = update;
  if (updatesPersonalSessionPins(update)) {
    assertUserPreferenceWriteNotHeld(sqlite);
  }
  const background = serialized.find((entry) => entry.prefKey === USER_BACKGROUND_PREFERENCE_KEY);
  if (background || deletionKeys.includes(USER_BACKGROUND_PREFERENCE_KEY)) {
    if (!expected.some((entry) => entry.prefKey === USER_BACKGROUND_PREFERENCE_KEY)) {
      return err({ code: "conflict" });
    }
    if (
      background &&
      !isOwnedBackgroundPreference(sqlite, profileId, JSON.parse(background.valueJson))
    ) {
      return err({ code: "invalid-value", key: USER_BACKGROUND_PREFERENCE_KEY });
    }
  }
  if (expected.length > 0) {
    const current = readUserPreferences(
      sqlite,
      profileId,
      expected.map(({ prefKey }) => prefKey),
    );
    if (update.organizationPolicy !== undefined) {
      const organization = normalizeGitCoauthorOrganizationIdentity(
        current[GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY],
      );
      if (!organization || organization.policy !== update.organizationPolicy) {
        // Match the policy-filtered read. Enabling GitHub fallback must not revive dormant credit.
        delete current[GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY];
        if (
          serialized.some(
            ({ prefKey, valueJson }) =>
              prefKey === GIT_COAUTHOR_PREFERENCE_KEY && valueJson === "true",
          )
        ) {
          deletionKeys = [...deletionKeys, GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY];
        }
      }
    }
    for (const { prefKey, valueJson } of expected) {
      if (
        valueJson === null
          ? Object.hasOwn(current, prefKey)
          : !Object.hasOwn(current, prefKey) ||
            !isDeepStrictEqual(current[prefKey], JSON.parse(valueJson))
      ) {
        return err({ code: "conflict" });
      }
    }
  }
  const suppliedCredit = serialized.find(
    ({ prefKey }) => prefKey === GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY,
  );
  const choosesConsent =
    serialized.some(({ prefKey }) => prefKey === GIT_COAUTHOR_PREFERENCE_KEY) ||
    deletionKeys.includes(GIT_COAUTHOR_PREFERENCE_KEY);
  if (suppliedCredit && !choosesConsent) {
    const previous = readUserPreferences(sqlite, profileId, [
      GIT_COAUTHOR_PREFERENCE_KEY,
      GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY,
    ]);
    if (
      previous[GIT_COAUTHOR_PREFERENCE_KEY] === true &&
      normalizeGitCoauthorOrganizationIdentity(previous[GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY])
        ?.policy !==
        normalizeGitCoauthorOrganizationIdentity(JSON.parse(suppliedCredit.valueJson))?.policy
    ) {
      // An old or absent proxy mapping cannot authorize disclosure under a replacement policy.
      serialized = [...serialized, { prefKey: GIT_COAUTHOR_PREFERENCE_KEY, valueJson: "false" }];
    }
  }
  const db = getNodeSqliteKysely<UserPreferencesDatabase>(sqlite);
  if (serialized.length > 0) {
    const currentKeys = readPreferenceKeys(sqlite, profileId);
    const nextKeys = new Set(currentKeys);
    deletionKeys.forEach((key) => nextKeys.delete(key));
    serialized.forEach((entry) => nextKeys.add(entry.prefKey));
    if (userPreferenceKeyCount(nextKeys) > USER_PREFS_PROFILE_KEY_LIMIT) {
      return err({
        code: "profile-key-limit",
        limit: USER_PREFS_PROFILE_KEY_LIMIT,
        currentCount: userPreferenceKeyCount(currentKeys),
      });
    }
  }
  if (deletionKeys.length > 0) {
    executeSqliteQuerySync(
      sqlite,
      db
        .deleteFrom("user_preferences")
        .where("profile_id", "=", profileId)
        .where("pref_key", "in", deletionKeys),
    );
  }
  if (serialized.length > 0) {
    upsertUserPreferenceValues(sqlite, profileId, serialized);
  }
  if (updatesGitCoauthorPreference(update)) {
    publishUserProfileAuthorityChange(sqlite, profileId);
  }
  publishUserPreferencesChange(sqlite, {
    profileId,
    keys: [...deletionKeys, ...serialized.map((row) => row.prefKey)],
  });
  return ok(undefined);
}

function clearRemovedDeviceFromWhere(
  value: unknown,
  removedDeviceIds: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  if (!isRecord(value) || !isRecord(value.where) || value.where.kind !== "device") {
    return undefined;
  }
  const deviceId = normalizeOptionalString(value.where.id);
  if (!deviceId || !removedDeviceIds.has(deviceId)) {
    return undefined;
  }
  return { ...value, where: { kind: "local" } };
}

/** Reset saved new-session device placements pointing at deleted/unpaired devices. */
export function clearDeletedDeviceFromNewSessionPreferences(
  database: EngineConnection,
  removedDeviceIds: readonly string[],
): Array<{ profileId: string; keys: string[] }> {
  const removedIds = new Set(removedDeviceIds.map((id) => id.trim()).filter(Boolean));
  if (removedIds.size === 0 || !tableExists(database, "user_preferences")) {
    return [];
  }
  const db = getNodeSqliteKysely<UserPreferencesDatabase>(database);
  const rows = executeSqliteQuerySync(
    database,
    db
      .selectFrom("user_preferences")
      .select(["profile_id", "pref_key", "value_json"])
      .where((eb) =>
        eb.or([
          eb("pref_key", "like", `${NEW_SESSION_PREFERENCE_KEY_PREFIX}%`),
          eb("pref_key", "=", NEW_SESSION_PALETTE_PREFERENCE_KEY),
        ]),
      )
      .orderBy("profile_id", "asc")
      .orderBy("pref_key", "asc"),
  ).rows;
  if (rows.length === 0) {
    return [];
  }
  const updatedAtMs = Date.now();
  const changedByProfile = new Map<string, string[]>();
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.value_json);
    } catch {
      continue;
    }
    let nextValue: Record<string, unknown> | undefined;
    if (row.pref_key.startsWith(NEW_SESSION_PREFERENCE_KEY_PREFIX)) {
      nextValue = clearRemovedDeviceFromWhere(parsed, removedIds);
    } else if (row.pref_key === NEW_SESSION_PALETTE_PREFERENCE_KEY && isRecord(parsed)) {
      const nextSelection = clearRemovedDeviceFromWhere(parsed.selection, removedIds);
      if (nextSelection) {
        nextValue = { ...parsed, selection: nextSelection };
      }
    }
    if (!nextValue) {
      continue;
    }
    executeSqliteQuerySync(
      database,
      db
        .updateTable("user_preferences")
        .set({ value_json: JSON.stringify(nextValue), updated_at_ms: updatedAtMs })
        .where("profile_id", "=", row.profile_id)
        .where("pref_key", "=", row.pref_key),
    );
    const keys = changedByProfile.get(row.profile_id);
    if (keys) {
      keys.push(row.pref_key);
    } else {
      changedByProfile.set(row.profile_id, [row.pref_key]);
    }
  }
  for (const [profileId, keys] of changedByProfile) {
    publishUserPreferencesChange(database, { profileId, keys });
  }
  return Array.from(changedByProfile, ([profileId, keys]) => ({ profileId, keys }));
}
