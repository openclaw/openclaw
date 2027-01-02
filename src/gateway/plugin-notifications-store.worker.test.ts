import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import { getOpenClawStateFeatureSchemaSql } from "../state/openclaw-state-feature-schema.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "../state/openclaw-state-schema.js";
import {
  clearPluginNotifications,
  dismissPluginNotification,
  publishPluginNotification,
  readPluginNotificationRows,
  type PluginNotificationWrite,
} from "./plugin-notifications-store.worker.js";

let db: DatabaseSync;

const entry = (overrides: Partial<PluginNotificationWrite> = {}): PluginNotificationWrite => ({
  pluginId: "decide",
  key: "decision:D-1",
  kind: "action",
  audienceJson: '{"admins":true}',
  title: "Pick a color",
  pageJson: '{"pluginId":"decide","id":"decide"}',
  alert: false,
  ...overrides,
});

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, "config_machine_state"));
  for (const table of [
    "plugin_notifications",
    "plugin_notification_dismissals",
    "plugin_notification_mutes",
  ]) {
    db.exec(getOpenClawStateFeatureSchemaSql(table));
  }
});

afterEach(() => db.close());

it("updates a repeated key quietly and alerts again only when asked", () => {
  expect(publishPluginNotification(db, entry(), 100)).toMatchObject({ alerted: true });
  dismissPluginNotification(db, { pluginId: "decide", key: "decision:D-1", profileId: "josh" });

  expect(publishPluginNotification(db, entry({ title: "Pick a shade" }), 200)).toEqual({
    status: "published",
    alerted: false,
    alertedAt: 100,
  });
  const quiet = readPluginNotificationRows(db, 200);
  expect(quiet.notifications).toMatchObject([{ title: "Pick a shade", alerted_at_ms: 100 }]);
  expect(quiet.dismissals).toMatchObject([{ profile_id: "josh", dismissed_alert_at_ms: 100 }]);

  expect(publishPluginNotification(db, entry({ alert: true }), 100)).toEqual({
    status: "published",
    alerted: true,
    alertedAt: 101,
  });
});

it("clears a notification together with its dismissals", () => {
  publishPluginNotification(db, entry(), 100);
  dismissPluginNotification(db, { pluginId: "decide", key: "decision:D-1", profileId: "josh" });
  clearPluginNotifications(db, "decide", "decision:D-1");
  expect(readPluginNotificationRows(db, 100)).toEqual({
    notifications: [],
    dismissals: [],
    mutes: [],
  });
});

it("refuses a new key at the plugin's limit without affecting other plugins", () => {
  for (let index = 0; index < 100; index++) {
    publishPluginNotification(db, entry({ key: `k${index}` }), 100);
  }
  expect(publishPluginNotification(db, entry({ key: "extra" }), 100)).toMatchObject({
    status: "full",
  });
  expect(publishPluginNotification(db, entry({ key: "k0" }), 100).status).toBe("published");
  expect(publishPluginNotification(db, entry({ pluginId: "notes" }), 100).status).toBe("published");
});

it("expires updates but keeps items that need action", () => {
  publishPluginNotification(db, entry(), 100);
  publishPluginNotification(db, entry({ key: "news", kind: "info" }), 100);
  const later = 100 + 14 * 24 * 60 * 60_000;
  expect(readPluginNotificationRows(db, later).notifications).toMatchObject([
    { entry_key: "decision:D-1" },
  ]);
});
