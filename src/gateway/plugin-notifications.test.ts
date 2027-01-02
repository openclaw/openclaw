import { expect, it, vi } from "vitest";
import type { PluginNotificationInput } from "../plugins/runtime/notification.types.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  clearRemovedPluginNotifications,
  createPluginNotifications,
  type PluginNotificationsOptions,
} from "./plugin-notifications.js";
import type { GatewayClient } from "./server-methods/client-types.js";

const person = (profileId: string, scopes: string[]) =>
  ({
    connId: `conn-${profileId}`,
    connect: { role: "operator", scopes },
    authenticatedUserProfile: {
      profileId,
      displayName: profileId,
      hasAvatar: false,
      updatedAt: 0,
    },
  }) as unknown as GatewayClient;

const josh = person("josh", ["operator.read", "operator.admin"]);
const reader = person("reader", ["operator.read"]);
const outsider = person("outsider", ["operator.read", "operator.admin"]);

const decision = (overrides: Partial<PluginNotificationInput> = {}): PluginNotificationInput => ({
  key: "decision:D-1",
  kind: "action",
  audience: { sessionKey: "agent:main:main", requiredScopes: ["operator.admin"] },
  title: "Pick a color",
  page: { id: "decide", params: { decision: "D-1" } },
  ...overrides,
});

const withNotifications = (
  run: (f: {
    notifications: ReturnType<typeof createPluginNotifications>;
    broadcast: ReturnType<typeof vi.fn>;
    onAlert: ReturnType<typeof vi.fn>;
    installed: Set<string>;
    create: () => ReturnType<typeof createPluginNotifications>;
  }) => Promise<void>,
) =>
  withOpenClawTestState({ layout: "state-only" }, async () => {
    const broadcast = vi.fn();
    const onAlert = vi.fn();
    const installed = new Set(["decide"]);
    const options: PluginNotificationsOptions = {
      gatewayInstanceId: "gateway",
      getClients: () => [josh, reader, outsider],
      broadcastToConnIds: broadcast,
      readPluginName: (id) => (installed.has(id) ? "Decide" : undefined),
      hasScopes: (client, scopes) =>
        scopes.every((scope) => client.connect.scopes?.includes(scope) === true),
      canSeeSession: () => true,
      isInvolved: (profileId) => profileId !== "outsider",
      canonicalProfileId: (id) => (id === "josh-old" ? "josh" : id),
      onAlert,
    };
    const opened: Array<ReturnType<typeof createPluginNotifications>> = [];
    const create = () => {
      const created = createPluginNotifications(options);
      opened.push(created);
      return created;
    };
    try {
      await run({ notifications: create(), broadcast, onAlert, installed, create });
    } finally {
      await Promise.all(opened.map((entry) => entry.dispose()));
    }
  });

const titles = async (
  notifications: ReturnType<typeof createPluginNotifications>,
  client: GatewayClient,
) => (await notifications.list(client)).items.map((item) => item.title);

it("shows a session notification only to involved people with the required access", () =>
  withNotifications(async ({ notifications, broadcast }) => {
    await notifications.publish("decide", decision());
    expect(await titles(notifications, josh)).toEqual(["Pick a color"]);
    expect(await titles(notifications, reader)).toEqual([]);
    expect(await titles(notifications, outsider)).toEqual([]);
    expect(broadcast.mock.calls.map((call) => [...call[2]])).toEqual([["conn-josh"]]);
  }));

it("alerts once per new item and again only when the plugin asks", () =>
  withNotifications(async ({ notifications, onAlert }) => {
    await notifications.publish("decide", decision());
    await notifications.publish("decide", decision({ title: "Pick a shade" }));
    expect(onAlert).toHaveBeenCalledOnce();
    await notifications.publish("decide", decision({ alert: true }));
    expect(onAlert).toHaveBeenCalledTimes(2);
    await notifications.publish("decide", decision({ key: "news", kind: "info" }));
    expect(onAlert).toHaveBeenCalledTimes(2);
  }));

it("keeps a dismissal through quiet updates, restarts and merged profiles", () =>
  withNotifications(async ({ notifications, create }) => {
    await notifications.publish("decide", decision());
    const [item] = (await notifications.list(josh)).items;
    await notifications.dismiss(person("josh-old", josh.connect.scopes!), [item!.id]);
    await notifications.publish("decide", decision({ title: "Pick a shade" }));
    const restarted = create();
    expect(await titles(restarted, josh)).toEqual([]);
    await restarted.publish("decide", decision({ alert: true }));
    expect(await titles(restarted, josh)).toEqual(["Pick a color"]);
  }));

it("hides muted and unavailable plugins without deleting their items", () =>
  withNotifications(async ({ notifications, installed }) => {
    await notifications.publish("decide", decision());
    await notifications.mute(josh, { pluginId: "decide", muted: true });
    expect(await notifications.list(josh)).toMatchObject({
      items: [],
      mutedPlugins: [{ id: "decide", name: "Decide" }],
    });
    await notifications.mute(josh, { pluginId: "decide", muted: false });
    installed.clear();
    expect(await titles(notifications, josh)).toEqual([]);
    installed.add("decide");
    expect(await titles(notifications, josh)).toEqual(["Pick a color"]);
  }));

it("does not bring back a removed plugin's items when it is installed again", () =>
  withNotifications(async ({ notifications }) => {
    await notifications.publish("decide", decision());
    await clearRemovedPluginNotifications(["decide"], () => undefined);
    expect(await titles(notifications, josh)).toEqual([]);
  }));

it("alerts only people who can still see the item", () =>
  withNotifications(async ({ notifications, onAlert }) => {
    await notifications.publish("decide", decision());
    const alert = onAlert.mock.calls[0]![0];
    expect([josh, reader, outsider].map(alert.canReceive)).toEqual([true, false, false]);
    await notifications.mute(josh, { pluginId: "decide", muted: true });
    expect(alert.canReceive(josh)).toBe(false);
    await notifications.mute(josh, { pluginId: "decide", muted: false });
    expect(alert.canReceive(josh)).toBe(true);
    await notifications.clear("decide", "decision:D-1");
    expect(alert.canReceive(josh)).toBe(false);
    expect(await titles(notifications, josh)).toEqual([]);
  }));
