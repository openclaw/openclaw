import { expect, it, vi } from "vitest";
import {
  readConfigMachineStateAsync,
  writeConfigMachineStateAsync,
} from "../state/config-machine-state-async.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createPluginNotices, type PluginNoticeSource } from "./plugin-notices.js";
import {
  clearRemovedPluginNotifications,
  createPluginNotifications,
} from "./plugin-notifications.js";
import type { GatewayClient } from "./server-methods/client-types.js";

const STATE_KEY = "plugins.announcedVersions";
const page = { id: "notes" };
const note = (title: string) => ({ title, page });
const plugin = (version: string, overrides: Partial<PluginNoticeSource> = {}) => ({
  id: "notes",
  version,
  bundled: false,
  active: true,
  notices: {
    setup: note("Choose a folder"),
    whatsNew: ["1.1.0", "2.0.0", "1.2.0"].map((entry) => ({
      version: entry,
      title: `New in ${entry}`,
      page,
    })),
  },
  ...overrides,
});

const admin = {
  connId: "admin",
  connect: { scopes: ["operator.admin"] },
  authenticatedUserProfile: { profileId: "admin" },
} as unknown as GatewayClient;

const withNotices = (
  run: (f: {
    load: (...plugins: PluginNoticeSource[]) => Promise<string[]>;
    notices: ReturnType<typeof createPluginNotices>;
    notifications: ReturnType<typeof createPluginNotifications>;
    installedIds: string[];
  }) => Promise<void>,
) =>
  withOpenClawTestState({ layout: "state-only" }, async () => {
    let time = 1_000;
    const notifications = createPluginNotifications({
      gatewayInstanceId: "gateway",
      getClients: () => [admin],
      broadcastToConnIds: vi.fn(),
      readPluginName: (id) => id,
      hasScopes: () => true,
      canSeeSession: () => true,
      isInvolved: () => true,
      canonicalProfileId: (id) => id,
      isSameSession: () => true,
      resolveAgentId: () => undefined,
      now: () => (time += 1),
    });
    let plugins: PluginNoticeSource[] = [];
    const installedIds: string[] = [];
    const notices = createPluginNotices({
      readSources: () => ({ plugins, installedIds }),
      notifications,
    });
    const load = async (...next: PluginNoticeSource[]) => {
      plugins = next;
      await notices.announce();
      return (await notifications.list(admin)).items.map((item) => item.title);
    };
    try {
      await run({ load, notices, notifications, installedIds });
    } finally {
      await notices.dispose();
      await notifications.dispose();
    }
  });

it("stays quiet about plugins that were installed before notices existed", () =>
  withNotices(async ({ load, installedIds }) => {
    installedIds.push("broken");
    expect(await load(plugin("1.0.0"), plugin("1.0.0", { id: "off", active: false }))).toEqual([]);
    expect(
      await load(
        plugin("1.0.0"),
        plugin("1.0.0", { id: "off" }),
        plugin("1.0.0", { id: "broken" }),
      ),
    ).toEqual([]);
  }));

it("asks admins to set up a new plugin once, without listing older updates", () =>
  withNotices(async ({ load, notifications }) => {
    await load();
    expect(await load(plugin("1.2.0", { active: false }))).toEqual([]);
    expect(await load(plugin("1.2.0"))).toEqual(["Choose a folder"]);
    await notifications.clear("notes", "setup");
    expect(await load(plugin("1.2.0"))).toEqual([]);
  }));

it("shows only the newest note between the old and new version", () =>
  withNotices(async ({ load, notifications }) => {
    await load(plugin("1.0.0"));
    expect(await load(plugin("1.2.1"))).toEqual(["New in 1.2.0"]);
    const [item] = (await notifications.list(admin)).items;
    expect(item?.kind).toBe("info");
    await notifications.dismiss(admin, [item!.id]);
    expect(await load(plugin("1.2.2"))).toEqual([]);
    expect(await load(plugin("2.0.0"))).toEqual(["New in 2.0.0"]);
  }));

it("gives bundled plugins setup notes but no update notes", () =>
  withNotices(async ({ load, notifications }) => {
    await load(plugin("1.0.0", { bundled: true, active: false }));
    expect(await load(plugin("1.0.0", { bundled: true }))).toEqual(["Choose a folder"]);
    await notifications.clear("notes", "setup");
    expect(await load(plugin("2.0.0", { bundled: true }))).toEqual([]);
  }));

it("skips the setup note when the plugin clears it before or while it is added", () =>
  withNotices(async ({ load, notifications }) => {
    await load();
    await notifications.clear("notes", "setup");
    expect(await load(plugin("1.0.0", { id: "other", notices: undefined }))).toEqual([]);
    const cleared = notifications.clear("second", "setup");
    expect(await load(plugin("1.0.0"), plugin("1.0.0", { id: "second" }))).toEqual([]);
    await cleared;
  }));

it("asks again after an uninstall, even if the plugin had cleared its setup note", () =>
  withNotices(async ({ load, notifications }) => {
    await load(plugin("1.0.0"));
    await notifications.clear("notes", "setup");
    const { admission, environment: env } = captureOpenClawStateWorkerContext();
    await clearRemovedPluginNotifications(["notes"], {
      env,
      databasePath: admission.databasePath,
      assertCurrent: () => undefined,
    });
    expect(await load(plugin("1.0.0"))).toEqual(["Choose a folder"]);
  }));

it("skips the setup note when a reinstalled plugin is already set up", () =>
  withNotices(async ({ load, notifications }) => {
    await load(plugin("1.0.0"));
    await writeConfigMachineStateAsync(STATE_KEY, {});
    await notifications.clear("notes", "setup");
    expect(await load(plugin("1.0.0"))).toEqual([]);
  }));

it("does not restore a plugin that was uninstalled while its note was being added", () =>
  withNotices(async ({ load, notifications }) => {
    await load(plugin("1.0.0"));
    await writeConfigMachineStateAsync(STATE_KEY, {});
    await notifications.announce(
      { pluginId: "notes", version: "1.2.0", previous: "1.0.0" },
      { ...note("New in 1.2.0"), key: "whats-new", kind: "info", audience: { admins: true } },
    );
    expect((await notifications.list(admin)).items).toEqual([]);
    expect(await readConfigMachineStateAsync(STATE_KEY)).toEqual({});
  }));

it.each([{ stored: [] }, { stored: "1.0.0" }, { stored: { notes: 1 } }])(
  "starts a new record quietly when the stored one is unreadable: $stored",
  ({ stored }) =>
    withNotices(async ({ load }) => {
      await writeConfigMachineStateAsync(STATE_KEY, stored);
      expect(await load(plugin("1.0.0"))).toEqual([]);
      expect(await readConfigMachineStateAsync(STATE_KEY)).toEqual({ notes: "1.0.0" });
      expect(await load(plugin("1.2.0"))).toEqual(["New in 1.2.0"]);
    }),
);

it("keeps a note due until there is room for it", () =>
  withNotices(async ({ load, notifications }) => {
    await load();
    for (let index = 0; index < 100; index++) {
      await notifications.publish("notes", {
        ...note("Busy"),
        key: `busy-${index}`,
        kind: "action",
        audience: { admins: true },
      });
    }
    expect(await load(plugin("1.0.0"))).not.toContain("Choose a folder");
    await notifications.clear("notes", "busy-0");
    expect(await load(plugin("1.0.0"))).toContain("Choose a folder");
  }));
