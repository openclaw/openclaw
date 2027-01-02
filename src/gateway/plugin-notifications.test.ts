import { expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import type { PluginNotificationInput } from "../plugins/runtime/notification.types.js";
import { executeExistingOpenClawStateRead } from "../state/openclaw-state-db-readonly.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { runOpenClawStateWorkerOperation } from "../state/openclaw-state-worker-store.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { isSameNotificationSession } from "./notification-authority.js";
import { pluginNotificationIntent } from "./notification-intent.js";
import {
  clearRemovedPluginNotifications,
  createPluginNotifications,
  type PluginNotificationsOptions,
} from "./plugin-notifications.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import { resolveSessionEventAgentScope } from "./session-request-agent.js";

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

const multiAgentConfig: OpenClawConfig = {
  agents: { ownership: "explicit", entries: { ops: {}, research: {} } },
};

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
    clock: { time: number };
    involved: Set<string>;
    create: (
      canonicalProfileId?: PluginNotificationsOptions["canonicalProfileId"],
    ) => ReturnType<typeof createPluginNotifications>;
  }) => Promise<void>,
) =>
  withOpenClawTestState({ layout: "state-only" }, async () => {
    const broadcast = vi.fn();
    const onAlert = vi.fn();
    const installed = new Set(["decide"]);
    const clock = { time: 1_000 };
    const involved = new Set(["josh", "reader"]);
    const options: PluginNotificationsOptions = {
      gatewayInstanceId: "gateway",
      getClients: () => [josh, reader, outsider],
      broadcastToConnIds: broadcast,
      readPluginName: (id) => (installed.has(id) ? "Decide" : undefined),
      hasScopes: (client, scopes) =>
        scopes.every((scope) => client.connect.scopes?.includes(scope) === true),
      canSeeSession: () => true,
      isInvolved: (profileId) => involved.has(profileId),
      resolveAgentId: ({ sessionKey, agentId }) =>
        resolveSessionEventAgentScope(multiAgentConfig, sessionKey, agentId)?.[1],
      now: () => clock.time,
      isSameSession: (audience, changed) =>
        isSameNotificationSession(multiAgentConfig, audience, changed),
      canonicalProfileId: (id) => (id === "josh-old" ? "josh" : id),
      onAlert,
    };
    const opened: Array<ReturnType<typeof createPluginNotifications>> = [];
    const create = (canonicalProfileId = options.canonicalProfileId) => {
      const created = createPluginNotifications({ ...options, canonicalProfileId });
      opened.push(created);
      return created;
    };
    try {
      await run({
        notifications: create(),
        broadcast,
        onAlert,
        installed,
        clock,
        involved,
        create,
      });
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

it("alerts people who follow only the agent that owns the session", () =>
  withNotifications(async ({ notifications, onAlert }) => {
    await notifications.publish("decide", decision({ audience: { sessionKey: "agent:ops:main" } }));
    expect(pluginNotificationIntent(onAlert.mock.calls[0]![0]).agentId).toBe("ops");
  }));

it("removes an expired update from panels that are already open", () =>
  withNotifications(async ({ notifications, broadcast, clock, create }) => {
    await notifications.publish("decide", decision({ kind: "info" }));
    const restarted = create();
    clock.time += 14 * 24 * 60 * 60_000 - 20;
    expect(await titles(restarted, josh)).toEqual(["Pick a color"]);
    broadcast.mockClear();
    clock.time += 20;
    await vi.waitFor(() => expect(broadcast).toHaveBeenCalledOnce());
    expect(await titles(restarted, josh)).toEqual([]);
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

it("tells connected people when a session change gives or removes access", () =>
  withNotifications(async ({ notifications, broadcast, involved }) => {
    await notifications.publish("decide", decision({ audience: { sessionKey: "agent:ops:main" } }));
    const { revision } = await notifications.list(josh);
    broadcast.mockClear();
    involved.delete("josh");
    notifications.refreshSessionViews({ sessionKey: "agent:ops:other" });
    expect(broadcast).not.toHaveBeenCalled();
    notifications.refreshSessionViews({ sessionKey: "agent:ops:main" });
    const [event, payload, connections] = broadcast.mock.calls[0]!;
    expect(event).toBe("pluginNotifications.changed");
    expect(payload.revision).toBeGreaterThan(revision);
    expect([...connections]).toEqual(["conn-josh"]);
    expect(await titles(notifications, josh)).toEqual([]);
  }));

it("matches a short session key through its agent and survives one it can't resolve", () =>
  withNotifications(async ({ notifications, broadcast, involved }) => {
    const audience = { sessionKey: "main", agentId: "ops" };
    await notifications.publish("decide", decision({ audience }));
    await notifications.list(josh);
    broadcast.mockClear();
    involved.delete("josh");
    notifications.refreshSessionViews({ sessionKey: "agent:research:main", agentId: "research" });
    expect(broadcast).not.toHaveBeenCalled();
    notifications.refreshSessionViews({ sessionKey: "agent:ops:main", agentId: "ops" });
    expect(broadcast).toHaveBeenCalledOnce();
    await notifications.publish("decide", decision({ audience: { sessionKey: "main" } }));
    expect(() =>
      notifications.refreshSessionViews({ sessionKey: "agent:research:other" }),
    ).not.toThrow();
  }));

it("does not send a queued alert to people added to the item afterwards", () =>
  withNotifications(async ({ notifications, onAlert }) => {
    await notifications.publish("decide", decision({ audience: { profileId: "josh" } }));
    const alert = onAlert.mock.calls[0]![0];
    await notifications.publish(
      "decide",
      decision({ title: "For someone else", audience: { profileId: "reader" } }),
    );
    expect(await titles(notifications, reader)).toEqual(["For someone else"]);
    expect([josh, reader].map(alert.canReceive)).toEqual([false, false]);
  }));

it("lets a person undo a mute made with a profile that was merged into theirs", () =>
  withNotifications(async ({ notifications, create }) => {
    await notifications.publish("decide", decision());
    await notifications.mute(josh, { pluginId: "decide", muted: true });
    const merged = create((id) => (id === "josh" ? "josh-new" : id));
    const joshNew = person("josh-new", josh.connect.scopes!);
    expect((await merged.list(joshNew)).mutedPlugins).toHaveLength(1);
    await merged.mute(joshNew, { pluginId: "decide", muted: false });
    expect((await merged.list(joshNew)).mutedPlugins).toEqual([]);
  }));

it("skips an unreadable stored item without hiding the others", () =>
  withNotifications(async ({ notifications }) => {
    await notifications.publish("decide", decision());
    const context = captureOpenClawStateWorkerContext();
    await runOpenClawStateWorkerOperation(
      context,
      (scope) =>
        scope.execute({
          type: "pluginNotifications.publish",
          input: {
            now: 1,
            notification: {
              pluginId: "decide",
              key: "broken",
              kind: "action",
              audienceJson: "{",
              title: "Broken",
              pageJson: "{",
              alert: false,
            },
          },
        }),
      {
        createAdmission: () => ({
          admission: createSqliteWorkerOperationAdmission((_request, grant) => grant()),
          nativeLocations: [context.admission.databasePath],
        }),
      },
    );
    expect(await titles(notifications, josh)).toEqual(["Pick a color"]);
    await notifications.clear("decide", "broken");
    const reply = await executeExistingOpenClawStateRead(
      { path: context.admission.databasePath, env: context.environment },
      { type: "pluginNotifications.snapshot", input: 1 },
      { context, current: true },
    );
    expect(reply?.rows.notifications.map((row) => row.entry_key)).toEqual(["decision:D-1"]);
  }));

it("hides muted and unavailable plugins without deleting their items", () =>
  withNotifications(async ({ notifications, installed, broadcast }) => {
    await notifications.publish("decide", decision());
    await notifications.mute(josh, { pluginId: "decide", muted: true });
    expect(await notifications.list(josh)).toMatchObject({
      items: [],
      mutedPlugins: [{ id: "decide", name: "Decide" }],
    });
    await notifications.mute(josh, { pluginId: "decide", muted: false });
    await notifications.list(josh);
    broadcast.mockClear();
    installed.clear();
    notifications.refreshViews();
    expect(broadcast).toHaveBeenCalledOnce();
    expect(await titles(notifications, josh)).toEqual([]);
    installed.add("decide");
    expect(await titles(notifications, josh)).toEqual(["Pick a color"]);
  }));

it("does not bring back a removed plugin's items when it is installed again", () =>
  withNotifications(async ({ notifications }) => {
    await notifications.publish("decide", decision());
    const { admission, environment: env } = captureOpenClawStateWorkerContext();
    const assertCurrent = () => undefined;
    await clearRemovedPluginNotifications(["decide"], {
      env,
      databasePath: `${admission.databasePath}.other`,
      assertCurrent,
    });
    expect(await titles(notifications, josh)).toEqual(["Pick a color"]);
    await clearRemovedPluginNotifications(["decide"], {
      env,
      databasePath: admission.databasePath,
      assertCurrent,
    });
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
