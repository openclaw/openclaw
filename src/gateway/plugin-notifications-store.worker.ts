import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { writeConfigMachineStateInDatabase } from "../state/config-machine-state-write.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB } from "../state/openclaw-state-db.generated.js";
import { createOpenClawStateSchemaEnsurer } from "../state/openclaw-state-feature-schema-ensure.js";

type PluginNotificationDatabase = Pick<
  DB,
  "plugin_notifications" | "plugin_notification_dismissals" | "plugin_notification_mutes"
>;

const MAX_NOTIFICATIONS_PER_PLUGIN = 100;
const PLUGIN_INFO_RETENTION_MS = 14 * 24 * 60 * 60_000;

export const ensurePluginNotificationSchema = createOpenClawStateSchemaEnsurer({
  table: "plugin_notifications",
  additionalTables: ["plugin_notification_dismissals", "plugin_notification_mutes"],
  endMarker: "  PRIMARY KEY (profile_id, plugin_id)\n) STRICT;\n",
  operationLabel: "pluginNotifications.schema.ensure",
});

export type PluginNotificationWrite = {
  pluginId: string;
  key: string;
  kind: "action" | "info";
  audienceJson: string;
  title: string;
  body?: string;
  pageJson: string;
  alert: boolean;
};

export type PluginAnnouncement = {
  pluginId: string;
  version: string;
  previous?: string;
  notification?: PluginNotificationWrite;
};

const ANNOUNCED_VERSIONS_KEY = "plugins.announcedVersions";

/** Undefined when nothing was recorded yet, null when the record is unreadable. */
function readAnnouncedVersions(db: EngineConnection): Record<string, string> | null | undefined {
  const row = executeSqliteQueryTakeFirstSync(
    db,
    getNodeSqliteKysely<Pick<DB, "config_machine_state">>(db)
      .selectFrom("config_machine_state")
      .select("value_json")
      .where("state_key", "=", ANNOUNCED_VERSIONS_KEY),
  );
  if (!row) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(row.value_json);
    return isStringRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");
}

export function recordInstalledPlugins(
  db: EngineConnection,
  versions: Readonly<Record<string, string>>,
): void {
  if (!readAnnouncedVersions(db)) {
    writeConfigMachineStateInDatabase(db, ANNOUNCED_VERSIONS_KEY, versions);
  }
}

export function announcePluginVersion(
  db: EngineConnection,
  input: PluginAnnouncement,
  now: number,
): PluginNotificationPublishResult | { status: "recorded" } | { status: "stale" } {
  const announced = readAnnouncedVersions(db);
  const current =
    announced && Object.hasOwn(announced, input.pluginId) ? announced[input.pluginId] : undefined;
  if (!announced || current !== input.previous) {
    return { status: "stale" };
  }
  const result = input.notification && publishPluginNotification(db, input.notification, now);
  if (result?.status === "full") {
    return result;
  }
  writeConfigMachineStateInDatabase(db, ANNOUNCED_VERSIONS_KEY, {
    ...announced,
    [input.pluginId]: input.version,
  });
  return result ?? { status: "recorded" };
}

export function forgetPlugin(db: EngineConnection, pluginId: string): void {
  clearPluginNotifications(db, pluginId);
  const announced = readAnnouncedVersions(db);
  if (announced && Object.hasOwn(announced, pluginId)) {
    writeConfigMachineStateInDatabase(
      db,
      ANNOUNCED_VERSIONS_KEY,
      Object.fromEntries(Object.entries(announced).filter(([id]) => id !== pluginId)),
    );
  }
}

export type PluginNotificationPublishResult =
  | { status: "published"; alerted: boolean; alertedAt: number }
  | { status: "full"; limit: number };

const query = (db: EngineConnection) => getNodeSqliteKysely<PluginNotificationDatabase>(db);

export function readPluginNotificationRows(db: EngineConnection, now: number) {
  const announced = readAnnouncedVersions(db);
  if (!tableExists(db, "plugin_notifications")) {
    return { notifications: [], dismissals: [], mutes: [], announced };
  }
  return {
    announced,
    notifications: executeSqliteQuerySync(
      db,
      query(db)
        .selectFrom("plugin_notifications")
        .selectAll()
        .where((eb) => eb.or([eb("expires_at_ms", "is", null), eb("expires_at_ms", ">", now)])),
    ).rows,
    dismissals: executeSqliteQuerySync(
      db,
      query(db).selectFrom("plugin_notification_dismissals").selectAll(),
    ).rows,
    mutes: executeSqliteQuerySync(db, query(db).selectFrom("plugin_notification_mutes").selectAll())
      .rows,
  };
}

export function publishPluginNotification(
  db: EngineConnection,
  input: PluginNotificationWrite,
  now: number,
): PluginNotificationPublishResult {
  executeSqliteQuerySync(
    db,
    query(db)
      .deleteFrom("plugin_notifications")
      .where("plugin_id", "=", input.pluginId)
      .where("expires_at_ms", "<=", now),
  );
  const existing = executeSqliteQueryTakeFirstSync(
    db,
    query(db)
      .selectFrom("plugin_notifications")
      .select("alerted_at_ms")
      .where("plugin_id", "=", input.pluginId)
      .where("entry_key", "=", input.key),
  );
  if (!existing) {
    const stored = executeSqliteQueryTakeFirstSync(
      db,
      query(db)
        .selectFrom("plugin_notifications")
        .select((eb) => eb.fn.countAll<number>().as("count"))
        .where("plugin_id", "=", input.pluginId),
    );
    if ((stored?.count ?? 0) >= MAX_NOTIFICATIONS_PER_PLUGIN) {
      return { status: "full", limit: MAX_NOTIFICATIONS_PER_PLUGIN };
    }
  }
  const alerted = !existing || input.alert;
  const alertedAt = existing
    ? alerted
      ? Math.max(now, existing.alerted_at_ms + 1)
      : existing.alerted_at_ms
    : now;
  const values = {
    kind: input.kind,
    audience_json: input.audienceJson,
    title: input.title,
    body: input.body ?? null,
    page_json: input.pageJson,
    alerted_at_ms: alertedAt,
    updated_at_ms: now,
    expires_at_ms: input.kind === "info" ? alertedAt + PLUGIN_INFO_RETENTION_MS : null,
  };
  executeSqliteQuerySync(
    db,
    query(db)
      .insertInto("plugin_notifications")
      .values({ plugin_id: input.pluginId, entry_key: input.key, ...values })
      .onConflict((conflict) => conflict.columns(["plugin_id", "entry_key"]).doUpdateSet(values)),
  );
  return { status: "published", alerted, alertedAt };
}

export function clearPluginNotifications(
  db: EngineConnection,
  pluginId: string,
  key?: string,
): void {
  if (!tableExists(db, "plugin_notifications")) {
    return;
  }
  const deletion = query(db).deleteFrom("plugin_notifications").where("plugin_id", "=", pluginId);
  executeSqliteQuerySync(db, key === undefined ? deletion : deletion.where("entry_key", "=", key));
}

export function dismissPluginNotification(
  db: EngineConnection,
  input: { pluginId: string; key: string; profileId: string },
): void {
  const existing = executeSqliteQueryTakeFirstSync(
    db,
    query(db)
      .selectFrom("plugin_notifications")
      .select("alerted_at_ms")
      .where("plugin_id", "=", input.pluginId)
      .where("entry_key", "=", input.key),
  );
  if (!existing) {
    return;
  }
  executeSqliteQuerySync(
    db,
    query(db)
      .insertInto("plugin_notification_dismissals")
      .values({
        plugin_id: input.pluginId,
        entry_key: input.key,
        profile_id: input.profileId,
        dismissed_alert_at_ms: existing.alerted_at_ms,
      })
      .onConflict((conflict) =>
        conflict
          .columns(["plugin_id", "entry_key", "profile_id"])
          .doUpdateSet({ dismissed_alert_at_ms: existing.alerted_at_ms }),
      ),
  );
}

export function setPluginNotificationMute(
  db: EngineConnection,
  input: { pluginId: string; profileIds: readonly string[]; muted: boolean },
  now: number,
): void {
  if (!input.muted) {
    executeSqliteQuerySync(
      db,
      query(db)
        .deleteFrom("plugin_notification_mutes")
        .where("plugin_id", "=", input.pluginId)
        .where("profile_id", "in", input.profileIds),
    );
    return;
  }
  const [profileId] = input.profileIds;
  if (!profileId) {
    return;
  }
  executeSqliteQuerySync(
    db,
    query(db)
      .insertInto("plugin_notification_mutes")
      .values({ plugin_id: input.pluginId, profile_id: profileId, muted_at_ms: now })
      .onConflict((conflict) => conflict.columns(["profile_id", "plugin_id"]).doNothing()),
  );
}
