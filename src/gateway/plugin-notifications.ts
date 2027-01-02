import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { z } from "zod";
import type { MentionPluginPage } from "../../packages/gateway-protocol/src/schema/human-mentions.js";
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
import type {
  announcePluginVersion,
  PluginNotificationPublishResult,
  readPluginNotificationRows,
} from "./plugin-notifications-store.worker.js";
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

type StoredRows = ReturnType<typeof readPluginNotificationRows>;
type Row = {
  id: string;
  pluginId: string;
  key: string;
  kind: "action" | "info";
  title: string;
  body: string | null;
  audience: PluginNotificationAudience;
  audienceJson: string;
  page: MentionPluginPage;
  alertedAt: number;
  expiresAt: number | null;
};
type Rows = Omit<StoredRows, "notifications"> & {
  notifications: Row[];
  storedKeys: readonly { pluginId: string; key: string }[];
};
type Viewer = { client: GatewayClient; profileId: string };
type SessionReference = { sessionKey: string; agentId?: string };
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
  isSameSession: (audience: SessionReference, changed: SessionReference) => boolean;
  resolveAgentId: (session: SessionReference) => string | undefined;
  onAlert?: (alert: PluginNotificationAlert) => void;
  now?: () => number;
};

function audienceScopes(audience: PluginNotificationAudience): readonly OperatorScope[] {
  return "admins" in audience ? [ADMIN_SCOPE] : [READ_SCOPE, ...(audience.requiredScopes ?? [])];
}

function decodeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function decodeRow(stored: StoredRows["notifications"][number]): Row[] {
  const audience = pluginNotificationAudience.safeParse(decodeJson(stored.audience_json)).data;
  const page = mentionPluginPage.safeParse(decodeJson(stored.page_json)).data;
  if (!audience || !page) {
    return [];
  }
  const alertedAt = stored.alerted_at_ms;
  return [
    {
      id: sha256Hex(JSON.stringify([stored.plugin_id, stored.entry_key, alertedAt])),
      pluginId: stored.plugin_id,
      key: stored.entry_key,
      kind: stored.kind === "action" ? "action" : "info",
      title: stored.title,
      body: stored.body,
      audience,
      audienceJson: stored.audience_json,
      page,
      alertedAt,
      expiresAt: stored.expires_at_ms,
    },
  ];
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
  state: { env: NodeJS.ProcessEnv; databasePath: string; assertCurrent: () => void },
): Promise<void> {
  const context = captureOpenClawStateWorkerContext({ env: state.env, path: state.databasePath });
  for (const pluginId of pluginIds) {
    await runNotificationWrite<void>(
      context,
      (scope) => scope.execute({ type: "pluginNotifications.forget", input: { pluginId } }),
      state.assertCurrent,
    );
  }
}

export const PLUGIN_SETUP_NOTICE_KEY = "setup";

function prepareNotification(pluginId: string, input: PluginNotificationInput) {
  const parsed = pluginNotificationInput.parse(input);
  const page = mentionPluginPage.parse({ ...parsed.page, pluginId });
  return {
    parsed,
    page,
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
  };
}

export function createPluginNotifications(options: PluginNotificationsOptions) {
  const clearedSetup = new Set<string>();
  const now = options.now ?? Date.now;
  const context = captureOpenClawStateWorkerContext();
  const views = new WeakMap<GatewayClient, string>();
  let rows: Rows | undefined;
  let revision = 0;
  let closed = false;
  let expiryTimer: NodeJS.Timeout | undefined;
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
    return reply
      ? {
          ...reply.rows,
          notifications: reply.rows.notifications.flatMap(decodeRow),
          storedKeys: reply.rows.notifications.map((row) => ({
            pluginId: row.plugin_id,
            key: row.entry_key,
          })),
        }
      : { notifications: [], dismissals: [], mutes: [], storedKeys: [], announced: undefined };
  }

  async function write<T>(
    command: (scope: StateWorkerScope) => Promise<T>,
    assertCurrent?: () => void,
  ): Promise<T> {
    const result = await runNotificationWrite(context, command, assertCurrent);
    rows = await load();
    return result;
  }

  function readViewer(client: GatewayClient | null | undefined): Viewer | undefined {
    const profileId = client?.authenticatedUserProfile?.profileId;
    return client && profileId
      ? { client, profileId: options.canonicalProfileId(profileId) }
      : undefined;
  }

  function project(row: Row, viewer: Viewer): PluginNotificationItem | undefined {
    const { audience, page } = row;
    const pluginName = options.readPluginName(row.pluginId);
    if (!pluginName) {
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
      id: row.id,
      pluginName,
      kind: row.kind,
      title: row.title,
      ...(row.body ? { body: row.body } : {}),
      page,
      ...("sessionKey" in audience
        ? {
            sessionKey: audience.sessionKey,
            ...(audience.agentId ? { agentId: audience.agentId } : {}),
          }
        : {}),
      alertedAt: row.alertedAt,
      ...(row.expiresAt === null ? {} : { expiresAt: row.expiresAt }),
    };
  }

  function mutedPluginIds(current: Rows, profileId: string): string[] {
    return [
      ...new Set(
        current.mutes
          .filter((entry) => options.canonicalProfileId(entry.profile_id) === profileId)
          .map((entry) => entry.plugin_id),
      ),
    ].toSorted();
  }

  function visible(current: Rows, viewer: Viewer) {
    const muted = new Set(mutedPluginIds(current, viewer.profileId));
    const dismissed = new Map<string, number>();
    for (const entry of current.dismissals) {
      if (options.canonicalProfileId(entry.profile_id) === viewer.profileId) {
        const key = JSON.stringify([entry.plugin_id, entry.entry_key]);
        dismissed.set(key, Math.max(dismissed.get(key) ?? 0, entry.dismissed_alert_at_ms));
      }
    }
    const time = now();
    return current.notifications
      .filter(
        (row) =>
          !muted.has(row.pluginId) &&
          (row.expiresAt === null || row.expiresAt > time) &&
          (dismissed.get(JSON.stringify([row.pluginId, row.key])) ?? -1) < row.alertedAt,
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

  function scheduleExpiry(): void {
    clearTimeout(expiryTimer);
    const time = now();
    const next = Math.min(
      ...(rows?.notifications ?? []).flatMap(({ expiresAt }) =>
        expiresAt !== null && expiresAt > time ? [expiresAt] : [],
      ),
    );
    if (Number.isFinite(next)) {
      expiryTimer = setTimeout(publishViews, Math.min(next - time, MAX_TIMER_TIMEOUT_MS));
      expiryTimer.unref();
    }
  }

  function publishViews(): void {
    if (!rows || closed) {
      return;
    }
    scheduleExpiry();
    const changed = new Set<string>();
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
      changed.add(client.connId);
    }
    if (changed.size > 0) {
      revision += 1;
      options.broadcastToConnIds(
        "pluginNotifications.changed",
        { gatewayInstanceId: options.gatewayInstanceId, revision },
        changed,
      );
    }
  }

  function refreshSessionViews(changed?: SessionReference): void {
    const affected = rows?.notifications.some(
      ({ audience }) =>
        "sessionKey" in audience &&
        (changed === undefined || options.isSameSession(audience, changed)),
    );
    if (affected) {
      publishViews();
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
    const prepared = prepareNotification(pluginId, input);
    return await enqueue(async () => {
      const result = await write<PluginNotificationPublishResult>(
        (scope) =>
          scope.execute({
            type: "pluginNotifications.publish",
            input: { now: now(), notification: prepared.notification },
          }),
        assertCurrent,
      );
      return settlePublished(pluginId, prepared, result);
    });
  }

  function settlePublished(
    pluginId: string,
    { parsed, page }: ReturnType<typeof prepareNotification>,
    result: PluginNotificationPublishResult,
  ): { alerted: boolean } {
    if (result.status === "full") {
      throw new Error(
        `This plugin already has ${result.limit} notifications. Clear one before adding another.`,
      );
    }
    publishViews();
    const pluginName = options.readPluginName(pluginId);
    if (result.alerted && parsed.kind === "action" && pluginName && options.onAlert) {
      const row = rows?.notifications.find(
        (entry) => entry.pluginId === pluginId && entry.key === parsed.key,
      );
      if (row) {
        const agentId =
          "sessionKey" in parsed.audience ? options.resolveAgentId(parsed.audience) : undefined;
        options.onAlert({
          requiredScopes: audienceScopes(parsed.audience),
          item: {
            id: row.id,
            pluginName,
            kind: "action",
            title: parsed.title,
            ...(parsed.body ? { body: parsed.body } : {}),
            page,
            ...("sessionKey" in parsed.audience
              ? {
                  sessionKey: parsed.audience.sessionKey,
                  ...(agentId ? { agentId } : {}),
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
              visible(rows, viewer).some(
                (entry) => entry.row.id === row.id && entry.row.audienceJson === row.audienceJson,
              ),
            );
          },
        });
      }
    }
    return { alerted: result.alerted };
  }

  async function readAnnounced() {
    return await enqueue(async () => (rows = await load()).announced);
  }

  async function recordInstalled(versions: Readonly<Record<string, string>>): Promise<void> {
    await enqueue(async () => {
      await write<void>((scope) =>
        scope.execute({ type: "pluginNotifications.recordInstalled", input: { versions } }),
      );
      clearedSetup.clear();
    });
  }

  async function announce(
    target: { pluginId: string; version: string; previous?: string },
    notice?: PluginNotificationInput,
  ): Promise<void> {
    const prepared = notice && prepareNotification(target.pluginId, notice);
    await enqueue(async () => {
      const due =
        target.previous === undefined && clearedSetup.has(target.pluginId) ? undefined : prepared;
      const result = await write<ReturnType<typeof announcePluginVersion>>((scope) =>
        scope.execute({
          type: "pluginNotifications.announce",
          input: { now: now(), announcement: { ...target, notification: due?.notification } },
        }),
      );
      if (result.status === "stale") {
        return;
      }
      if (result.status !== "full") {
        clearedSetup.delete(target.pluginId);
      }
      if (due && result.status !== "recorded") {
        settlePublished(target.pluginId, due, result);
      }
    });
  }

  async function clear(pluginId: string, key: string, assertCurrent?: () => void): Promise<void> {
    await enqueue(async () => {
      if (!rows || key === PLUGIN_SETUP_NOTICE_KEY) {
        rows = await load();
      }
      const stored = rows.storedKeys.some((row) => row.pluginId === pluginId && row.key === key);
      if (!stored) {
        if (key === PLUGIN_SETUP_NOTICE_KEY && !rows.announced?.[pluginId]) {
          clearedSetup.add(pluginId);
        }
        return;
      }
      await write<void>(
        (scope) =>
          scope.execute({
            type: "pluginNotifications.clear",
            input: { pluginId, key },
          }),
        assertCurrent,
      );
      publishViews();
    });
  }

  async function list(client: GatewayClient | null | undefined) {
    const viewer = requireViewer(client);
    const current = await enqueue(async () => (rows = await load()));
    scheduleExpiry();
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
        .map(({ row }) => ({ pluginId: row.pluginId, key: row.key }));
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
      const current = (rows ??= await load());
      const aliases = current.mutes
        .map((entry) => entry.profile_id)
        .filter((id) => options.canonicalProfileId(id) === viewer.profileId);
      const profileIds = [...new Set([viewer.profileId, ...aliases])];
      await write<void>((scope) =>
        scope.execute({
          type: "pluginNotifications.mute",
          input: { ...input, profileIds, now: now() },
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
    readAnnounced,
    recordInstalled,
    announce,
    refreshViews: publishViews,
    refreshSessionViews,
    async dispose() {
      closed = true;
      clearTimeout(expiryTimer);
      await tail;
    },
  };
}

export type PluginNotifications = ReturnType<typeof createPluginNotifications>;
