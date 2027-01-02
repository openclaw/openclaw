import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { z } from "zod";
import type {
  PluginNotificationItem,
  PluginNotificationsListResult,
} from "../../packages/gateway-protocol/src/schema/plugin-notifications.js";
import {
  PLUGIN_NOTIFICATION_BODY_MAX_LENGTH,
  PLUGIN_NOTIFICATION_LIST_MAX_ITEMS,
  PLUGIN_NOTIFICATION_TITLE_MAX_LENGTH,
} from "../../packages/gateway-protocol/src/schema/plugin-notifications.js";
import { createSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import type {
  PluginNotificationAudience,
  PluginNotificationInput,
} from "../plugins/runtime/notification.types.js";
import { executeExistingOpenClawStateRead } from "../state/openclaw-state-db-readonly.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { runOpenClawStateWorkerOperation } from "../state/openclaw-state-worker-store.js";
import { mentionPluginPage } from "./mention-inbox-store.js";
import { ADMIN_SCOPE, isOperatorScope, READ_SCOPE, type OperatorScope } from "./operator-scopes.js";
import {
  MAX_NOTIFICATIONS_PER_PLUGIN,
  type PluginNotificationPublishResult,
  type readPluginNotificationRows,
} from "./plugin-notifications-store.js";
import type { GatewayBroadcastToConnIdsFn } from "./server-broadcast-types.js";
import type { GatewayClient } from "./server-methods/client-types.js";

const requiredScopes = z
  .array(z.custom<OperatorScope>((value) => typeof value === "string" && isOperatorScope(value)))
  .max(8)
  .optional();
const pluginNotificationAudience = z.union([
  z.strictObject({
    sessionKey: z.string().min(1).max(512),
    agentId: z.string().min(1).max(256).optional(),
    requiredScopes,
  }),
  z.strictObject({ profileId: z.string().min(1).max(256), requiredScopes }),
  z.strictObject({ admins: z.literal(true) }),
]);

const line = (max: number) =>
  z
    .string()
    .transform((value) =>
      value
        .replace(/[\p{Cc}\p{Cf}]/gu, " ")
        .replace(/\s+/gu, " ")
        .trim(),
    )
    .pipe(z.string().min(1).max(max));
const pluginNotificationInput = z.strictObject({
  key: z.string().min(1).max(128),
  kind: z.enum(["action", "info"]),
  audience: pluginNotificationAudience,
  title: line(PLUGIN_NOTIFICATION_TITLE_MAX_LENGTH),
  body: line(PLUGIN_NOTIFICATION_BODY_MAX_LENGTH).optional(),
  page: z.strictObject({
    id: z.string(),
    params: z.record(z.string(), z.string()).optional(),
  }),
  alert: z.boolean().optional(),
});

type Rows = ReturnType<typeof readPluginNotificationRows>;
type Row = Rows["notifications"][number];
type Viewer = { client: GatewayClient; profileId: string };
export type PluginNotificationAlert = {
  item: PluginNotificationItem;
  requiredScopes: readonly OperatorScope[];
  canReceive: (client: GatewayClient) => boolean;
};

export type PluginNotificationsOptions = {
  gatewayInstanceId: string;
  getClients: () => Iterable<GatewayClient>;
  broadcastToConnIds: GatewayBroadcastToConnIdsFn;
  readPluginName: (pluginId: string) => string | undefined;
  hasScopes: (client: GatewayClient, scopes: readonly OperatorScope[]) => boolean;
  canSeeSession: (client: GatewayClient, sessionKey: string, agentId?: string) => boolean;
  isInvolved: (profileId: string, sessionKey: string, agentId?: string) => boolean;
  canonicalProfileId: (profileId: string) => string;
  onAlert?: (alert: PluginNotificationAlert) => void;
  now?: () => number;
};

function audienceScopes(audience: PluginNotificationAudience): readonly OperatorScope[] {
  return "admins" in audience ? [ADMIN_SCOPE] : [READ_SCOPE, ...(audience.requiredScopes ?? [])];
}

function itemId(row: Row): string {
  return sha256Hex(JSON.stringify([row.plugin_id, row.entry_key, Number(row.alerted_at_ms)]));
}

type StateWorkerContext = ReturnType<typeof captureOpenClawStateWorkerContext>;
type StateWorkerScope = Parameters<Parameters<typeof runOpenClawStateWorkerOperation>[1]>[0];

async function runNotificationWrite<T>(
  context: StateWorkerContext,
  command: (scope: StateWorkerScope) => Promise<T>,
  assertCurrent?: () => void,
): Promise<T> {
  return await runOpenClawStateWorkerOperation(context, command, {
    assertCurrent,
    createAdmission: () => ({
      admission: createSqliteWorkerOperationAdmission((_request, grant) => {
        context.admission.assertCurrent();
        assertCurrent?.();
        grant();
      }),
      nativeLocations: [context.admission.databasePath],
    }),
  });
}

export async function clearRemovedPluginNotifications(
  pluginIds: readonly string[],
  assertCurrent: () => void,
): Promise<void> {
  const context = captureOpenClawStateWorkerContext();
  for (const pluginId of pluginIds) {
    await runNotificationWrite<void>(
      context,
      (scope) => scope.execute({ type: "pluginNotifications.clear", input: { pluginId } }),
      assertCurrent,
    );
  }
}

export function createPluginNotifications(options: PluginNotificationsOptions) {
  const now = options.now ?? Date.now;
  const context = captureOpenClawStateWorkerContext();
  const views = new WeakMap<GatewayClient, string>();
  let rows: Rows | undefined;
  let revision = 0;
  let closed = false;
  let tail: Promise<unknown> = Promise.resolve();

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (closed) {
      return Promise.reject(new Error("Plugin notifications are closed."));
    }
    const pending = tail.then(operation);
    tail = pending.catch(() => undefined);
    return pending;
  }

  async function load(): Promise<Rows> {
    const reply = await executeExistingOpenClawStateRead(
      { path: context.admission.databasePath, env: context.environment },
      { type: "pluginNotifications.snapshot", input: now() },
      { context, current: true },
    );
    context.admission.assertCurrent();
    return reply?.rows ?? { notifications: [], dismissals: [], mutes: [] };
  }

  async function write<T>(
    command: (scope: StateWorkerScope) => Promise<T>,
    assertCurrent?: () => void,
  ): Promise<T> {
    const result = await runNotificationWrite(context, command, assertCurrent);
    rows = await load();
    revision += 1;
    return result;
  }

  function readViewer(client: GatewayClient | null | undefined): Viewer | undefined {
    const profileId = client?.authenticatedUserProfile?.profileId;
    return client && profileId
      ? { client, profileId: options.canonicalProfileId(profileId) }
      : undefined;
  }

  function project(row: Row, viewer: Viewer): PluginNotificationItem | undefined {
    const pluginName = options.readPluginName(row.plugin_id);
    const audience = pluginNotificationAudience.safeParse(JSON.parse(row.audience_json)).data;
    const page = mentionPluginPage.safeParse(JSON.parse(row.page_json)).data;
    if (!pluginName || !audience || !page) {
      return undefined;
    }
    if (!options.hasScopes(viewer.client, audienceScopes(audience))) {
      return undefined;
    }
    if (
      "profileId" in audience &&
      options.canonicalProfileId(audience.profileId) !== viewer.profileId
    ) {
      return undefined;
    }
    if (
      "sessionKey" in audience &&
      !(
        options.canSeeSession(viewer.client, audience.sessionKey, audience.agentId) &&
        options.isInvolved(viewer.profileId, audience.sessionKey, audience.agentId)
      )
    ) {
      return undefined;
    }
    return {
      id: itemId(row),
      pluginName,
      kind: row.kind === "action" ? "action" : "info",
      title: row.title,
      ...(row.body ? { body: row.body } : {}),
      page,
      ...("sessionKey" in audience
        ? {
            sessionKey: audience.sessionKey,
            ...(audience.agentId ? { agentId: audience.agentId } : {}),
          }
        : {}),
      alertedAt: Number(row.alerted_at_ms),
      ...(row.expires_at_ms === null ? {} : { expiresAt: Number(row.expires_at_ms) }),
    };
  }

  function mutedPluginIds(current: Rows, profileId: string): string[] {
    return [
      ...new Set(
        current.mutes
          .filter((mute) => options.canonicalProfileId(mute.profile_id) === profileId)
          .map((mute) => mute.plugin_id),
      ),
    ].toSorted();
  }

  function visible(current: Rows, viewer: Viewer) {
    const muted = new Set(mutedPluginIds(current, viewer.profileId));
    const dismissed = new Map<string, number>();
    for (const entry of current.dismissals) {
      if (options.canonicalProfileId(entry.profile_id) === viewer.profileId) {
        const key = JSON.stringify([entry.plugin_id, entry.entry_key]);
        dismissed.set(key, Math.max(dismissed.get(key) ?? 0, Number(entry.dismissed_alert_at_ms)));
      }
    }
    const time = now();
    return current.notifications
      .filter(
        (row) =>
          !muted.has(row.plugin_id) &&
          (row.expires_at_ms === null || Number(row.expires_at_ms) > time) &&
          (dismissed.get(JSON.stringify([row.plugin_id, row.entry_key])) ?? -1) <
            Number(row.alerted_at_ms),
      )
      .flatMap((row) => {
        const item = project(row, viewer);
        return item ? [{ row, item }] : [];
      })
      .toSorted(
        (left, right) =>
          right.item.alertedAt - left.item.alertedAt || left.item.id.localeCompare(right.item.id),
      )
      .slice(0, PLUGIN_NOTIFICATION_LIST_MAX_ITEMS);
  }

  function view(current: Rows, viewer: Viewer): PluginNotificationsListResult {
    return {
      gatewayInstanceId: options.gatewayInstanceId,
      revision,
      items: visible(current, viewer).map(({ item }) => item),
      mutedPlugins: mutedPluginIds(current, viewer.profileId).map((id) => ({
        id,
        name: options.readPluginName(id) ?? id,
      })),
    };
  }

  function signature(result: PluginNotificationsListResult): string {
    return sha256Hex(JSON.stringify([result.items, result.mutedPlugins]));
  }

  function publishViews(): void {
    if (!rows || closed) {
      return;
    }
    for (const client of options.getClients()) {
      const viewer = readViewer(client);
      if (!viewer || !client.connId) {
        continue;
      }
      const result = view(rows, viewer);
      const next = signature(result);
      const previous = views.get(client);
      if (previous === next || (previous === undefined && result.items.length === 0)) {
        continue;
      }
      views.set(client, next);
      options.broadcastToConnIds(
        "pluginNotifications.changed",
        { gatewayInstanceId: options.gatewayInstanceId, revision },
        new Set([client.connId]),
      );
    }
  }

  function requireViewer(client: GatewayClient | null | undefined): Viewer {
    const viewer = readViewer(client);
    if (!viewer) {
      throw new Error("Sign in to see plugin notifications.");
    }
    return viewer;
  }

  async function publish(
    pluginId: string,
    input: PluginNotificationInput,
    assertCurrent?: () => void,
  ): Promise<{ alerted: boolean }> {
    const parsed = pluginNotificationInput.parse(input);
    const page = mentionPluginPage.parse({ ...parsed.page, pluginId });
    return await enqueue(async () => {
      const result = await write<PluginNotificationPublishResult>(
        (scope) =>
          scope.execute({
            type: "pluginNotifications.publish",
            input: {
              now: now(),
              notification: {
                pluginId,
                key: parsed.key,
                kind: parsed.kind,
                audienceJson: JSON.stringify(parsed.audience),
                title: parsed.title,
                body: parsed.body,
                pageJson: JSON.stringify(page),
                alert: parsed.alert === true,
              },
            },
          }),
        assertCurrent,
      );
      if (result.status === "full") {
        throw new Error(
          `This plugin already has ${MAX_NOTIFICATIONS_PER_PLUGIN} notifications. Clear one before adding another.`,
        );
      }
      publishViews();
      const pluginName = options.readPluginName(pluginId);
      if (result.alerted && parsed.kind === "action" && pluginName && options.onAlert) {
        const row = rows?.notifications.find(
          (entry) => entry.plugin_id === pluginId && entry.entry_key === parsed.key,
        );
        if (row) {
          const id = itemId(row);
          options.onAlert({
            requiredScopes: audienceScopes(parsed.audience),
            item: {
              id,
              pluginName,
              kind: "action",
              title: parsed.title,
              ...(parsed.body ? { body: parsed.body } : {}),
              page,
              ...("sessionKey" in parsed.audience
                ? {
                    sessionKey: parsed.audience.sessionKey,
                    ...(parsed.audience.agentId ? { agentId: parsed.audience.agentId } : {}),
                  }
                : {}),
              alertedAt: result.alertedAt,
            },
            canReceive: (client) => {
              const viewer = readViewer(client);
              return Boolean(
                !closed &&
                rows &&
                viewer &&
                visible(rows, viewer).some((entry) => entry.item.id === id),
              );
            },
          });
        }
      }
      return { alerted: result.alerted };
    });
  }

  async function clear(pluginId: string, key?: string, assertCurrent?: () => void): Promise<void> {
    await enqueue(async () => {
      rows ??= await load();
      const stored = rows.notifications.some(
        (row) => row.plugin_id === pluginId && (key === undefined || row.entry_key === key),
      );
      if (!stored) {
        return;
      }
      await write<void>(
        (scope) =>
          scope.execute({
            type: "pluginNotifications.clear",
            input: key === undefined ? { pluginId } : { pluginId, key },
          }),
        assertCurrent,
      );
      publishViews();
    });
  }

  async function list(client: GatewayClient | null | undefined) {
    const viewer = requireViewer(client);
    const current = await enqueue(async () => (rows = await load()));
    const result = view(current, viewer);
    views.set(viewer.client, signature(result));
    return result;
  }

  async function dismiss(client: GatewayClient | null | undefined, ids: readonly string[]) {
    const viewer = requireViewer(client);
    await enqueue(async () => {
      rows ??= await load();
      const requested = new Set(ids);
      const entries = visible(rows, viewer)
        .filter(({ item }) => requested.has(item.id))
        .map(({ row }) => ({ pluginId: row.plugin_id, key: row.entry_key }));
      if (entries.length > 0) {
        await write<void>((scope) =>
          scope.execute({
            type: "pluginNotifications.dismiss",
            input: { profileId: viewer.profileId, entries },
          }),
        );
        publishViews();
      }
    });
    return await list(client);
  }

  async function mute(
    client: GatewayClient | null | undefined,
    input: { pluginId: string; muted: boolean },
  ) {
    const viewer = requireViewer(client);
    await enqueue(async () => {
      await write<void>((scope) =>
        scope.execute({
          type: "pluginNotifications.mute",
          input: { ...input, profileId: viewer.profileId, now: now() },
        }),
      );
      publishViews();
    });
    return await list(client);
  }

  return {
    publish,
    clear,
    list,
    dismiss,
    mute,
    refreshViews: publishViews,
    async dispose() {
      closed = true;
      await tail;
    },
  };
}

export type PluginNotifications = ReturnType<typeof createPluginNotifications>;
