import type { EngineConnection } from "../infra/sql-connection.js";
import type {
  WorkerOperationHandlers,
  WorkerWriteOperationContext,
} from "../state/worker-operation-registry.js";
import {
  announcePluginVersion,
  clearPluginNotifications,
  forgetPlugin,
  recordInstalledPlugins,
  type PluginAnnouncement,
  dismissPluginNotification,
  ensurePluginNotificationSchema,
  publishPluginNotification,
  readPluginNotificationRows,
  setPluginNotificationMute,
  type PluginNotificationWrite,
} from "./plugin-notifications-store.worker.js";

export const pluginNotificationReadOperations = {
  "pluginNotifications.snapshot": (now: number, db) => ({
    type: "pluginNotifications.snapshot" as const,
    rows: readPluginNotificationRows(db, now),
  }),
} satisfies WorkerOperationHandlers<EngineConnection>;

function prepare(context: WorkerWriteOperationContext) {
  ensurePluginNotificationSchema({ ...context.stateOptions(), database: context.open() });
}

export const pluginNotificationWorkerOperations = {
  "pluginNotifications.publish": (
    input: { notification: PluginNotificationWrite; now: number },
    context: WorkerWriteOperationContext,
  ) => {
    prepare(context);
    return context.writeAdmitted(
      ({ db }) => publishPluginNotification(db, input.notification, input.now),
      { operationLabel: "pluginNotifications.publish" },
    );
  },
  "pluginNotifications.clear": (
    input: { pluginId: string; key: string },
    context: WorkerWriteOperationContext,
  ) =>
    context.writeAdmitted(({ db }) => clearPluginNotifications(db, input.pluginId, input.key), {
      operationLabel: "pluginNotifications.clear",
    }),
  "pluginNotifications.forget": (
    input: { pluginId: string },
    context: WorkerWriteOperationContext,
  ) =>
    context.writeAdmitted(({ db }) => forgetPlugin(db, input.pluginId), {
      operationLabel: "pluginNotifications.forget",
    }),
  "pluginNotifications.recordInstalled": (
    input: { versions: Readonly<Record<string, string>> },
    context: WorkerWriteOperationContext,
  ) =>
    context.writeAdmitted(({ db }) => recordInstalledPlugins(db, input.versions), {
      operationLabel: "pluginNotifications.recordInstalled",
    }),
  "pluginNotifications.announce": (
    input: { announcement: PluginAnnouncement; now: number },
    context: WorkerWriteOperationContext,
  ) => {
    if (input.announcement.notification) {
      prepare(context);
    }
    return context.writeAdmitted(
      ({ db }) => announcePluginVersion(db, input.announcement, input.now),
      { operationLabel: "pluginNotifications.announce" },
    );
  },
  "pluginNotifications.dismiss": (
    input: { profileId: string; entries: readonly { pluginId: string; key: string }[] },
    context: WorkerWriteOperationContext,
  ) => {
    prepare(context);
    return context.writeAdmitted(
      ({ db }) => {
        for (const entry of input.entries) {
          dismissPluginNotification(db, { ...entry, profileId: input.profileId });
        }
      },
      { operationLabel: "pluginNotifications.dismiss" },
    );
  },
  "pluginNotifications.mute": (
    input: { pluginId: string; profileIds: readonly string[]; muted: boolean; now: number },
    context: WorkerWriteOperationContext,
  ) => {
    prepare(context);
    return context.writeAdmitted(({ db }) => setPluginNotificationMute(db, input, input.now), {
      operationLabel: "pluginNotifications.mute",
    });
  },
};
