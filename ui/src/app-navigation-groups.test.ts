import { expect, it } from "vitest";
import {
  isSessionsHubRoute,
  isSettingsNavigationRoute,
  isSettingsTakeover,
  pageTitleForRoute,
  visibleSettingsNavigationGroups,
} from "./app-navigation.ts";
import { setPluginTabSlugs } from "./app-route-paths.ts";
import type { NativeDeviceSettingsCapability as Device } from "./app/native-device-settings.ts";
import { getStaticCommandPaletteCatalogItems } from "./components/command-palette-catalog-search.ts";
import { settingsParentTarget, settingsNavigationOwnerRoute } from "./lib/settings-navigation.ts";
import { findSettingsSearchBlocks } from "./pages/config/settings-search.ts";
import { normalizeSidebarEntries } from "./sidebar-entries.ts";
import { createChromeExtensionSetupResult } from "./test-helpers/chrome-extension-setup.ts";
import {
  createIosNativeDeviceSettingsSnapshot,
  createNativeDeviceSettingsSnapshot,
  createTauriDeviceSettingsSnapshot,
} from "./test-helpers/native-device-settings.ts";

const settingsTab = { pluginId: "fixture", id: "apps", placement: "settings" };
const pluginLocation = { pathname: "/plugin", search: "?plugin=fixture&id=apps" };

it("ignores an undefined route even when the URL matches a Settings tab", () => {
  expect(isSettingsTakeover(undefined, [settingsTab], pluginLocation)).toBe(false);
});

it.each([
  ["profile", true],
  ["model-setup", true],
  ["settings", false],
  ["chat", false],
  ["plugin", true],
] as const)("classifies Settings takeover for %s", (route, expected) => {
  expect(isSettingsNavigationRoute(route, settingsTab)).toBe(expected);
  expect(isSettingsTakeover(route, [settingsTab], pluginLocation)).toBe(expected);
});

it.each(["route:workboard", undefined])("keeps placement %s outside Settings", (placement) => {
  const tab = { ...settingsTab, placement };
  expect(isSettingsNavigationRoute("plugin", tab)).toBe(false);
  expect(isSettingsTakeover("plugin", [tab], pluginLocation)).toBe(false);
});

it("keeps a missing tab outside Settings", () => {
  expect(isSettingsNavigationRoute("plugin")).toBe(false);
  expect(isSettingsTakeover("plugin")).toBe(false);
});

it.each([
  ["?plugin=fixture&id=unknown", false],
  ["", false],
  ["?plugin=fixture&id=%20", false],
  ["?plugin=%20fixture&id=apps%20", true],
] as const)("classifies a Settings tab from query %s", (search, expected) => {
  expect(isSettingsTakeover("plugin", [settingsTab], { pathname: "/plugin", search })).toBe(
    expected,
  );
});

it("recognizes a Settings tab slug under the UI base path", () => {
  const tab = { ...settingsTab, slug: "connected-apps" };
  setPluginTabSlugs([tab]);
  try {
    expect(
      isSettingsTakeover("plugin", [tab], { pathname: "/ui/connected-apps", search: "" }, "/ui"),
    ).toBe(true);
  } finally {
    setPluginTabSlugs();
  }
});

it("titles the device route after the actual device, as its page does", () => {
  expect(pageTitleForRoute("device")).toBe("This device");
  expect(pageTitleForRoute("device", createNativeDeviceSettingsSnapshot())).toBe("This Mac");
  expect(pageTitleForRoute("device", createTauriDeviceSettingsSnapshot("windows"))).toBe(
    "This computer",
  );
  expect(pageTitleForRoute("about")).toBe("About");
});

it.each([true, false])("shows device settings only with the capability, admin=%s", (canAdmin) => {
  const capability: Device = {
    snapshot: createNativeDeviceSettingsSnapshot(),
    initialSnapshot: Promise.resolve(createNativeDeviceSettingsSnapshot()),
    subscribe: () => () => undefined,
    set: () => Promise.resolve(),
    requestPermission: () => undefined,
    openSystemSettings: () => undefined,
    openPanel: () => undefined,
    checkForUpdates: () => undefined,
    setupChromeExtension: async (action) => createChromeExtensionSetupResult({ action }),
    refresh: () => undefined,
    dispose: () => undefined,
  };
  const searchOptions = { schema: null, value: null, uiHints: {}, canAdmin };
  const expectSearch = (query: string, nativeDeviceSettings: Device | null, routeId?: string) =>
    expect(findSettingsSearchBlocks({ ...searchOptions, query, nativeDeviceSettings })).toEqual(
      routeId ? expect.arrayContaining([expect.objectContaining({ routeId })]) : [],
    );
  const deviceGroup = (snapshot: Device["snapshot"]) =>
    visibleSettingsNavigationGroups(canAdmin, { ...capability, snapshot }).find((group) =>
      group.routes.includes("device"),
    );
  const catalog = (device: Device | null = null) =>
    getStaticCommandPaletteCatalogItems(canAdmin, device).map((item) => item.action);
  const browserGroups = visibleSettingsNavigationGroups(canAdmin);
  const browserRoutes = new Set(browserGroups.flatMap((group) => group.routes));
  expect(browserRoutes.has("updates")).toBe(canAdmin);
  expect(browserRoutes.has("channels")).toBe(true);
  expect(browserRoutes.has("communications")).toBe(canAdmin);
  expectSearch("Check for updates", capability, "updates");
  expect(catalog(capability)).toContain("nav:updates");
  expect(browserGroups.some((group) => group.labelKey === "nav.settingsGroupDevice")).toBe(false);
  expect(deviceGroup(capability.snapshot)).toEqual({
    key: "device",
    labelKey: "nav.settingsGroupDevice",
    routes: ["device", "device-permissions"],
  });
  for (const platform of ["linux", "windows"] as const) {
    const desktopCapability = {
      ...capability,
      snapshot: createTauriDeviceSettingsSnapshot(platform),
    };
    expect(deviceGroup(desktopCapability.snapshot)).toEqual({
      key: "device",
      labelKey: "nav.settingsGroupThisComputer",
      routes: ["device"],
    });
    expectSearch("Desktop sharing", desktopCapability, "device");
    expectSearch("Precise location", desktopCapability);
  }
  expect(deviceGroup(null)?.labelKey).toBe("nav.settingsGroupThisDevice");
  const iosSnapshot = createIosNativeDeviceSettingsSnapshot();
  for (const [formFactor, labelKey] of [
    ["phone", "nav.settingsGroupThisIPhone"],
    ["pad", "nav.settingsGroupThisIPad"],
    [undefined, "nav.settingsGroupThisDevice"],
  ] as const) {
    iosSnapshot.device.formFactor = formFactor;
    expect(deviceGroup(iosSnapshot)?.labelKey).toBe(labelKey);
  }
  const iosCapability = { ...capability, snapshot: iosSnapshot };
  for (const [query, routeId, ios] of [
    ["Health summaries", "device", true],
    ["Apple Watch", "device", true],
    ["Contacts", "device-permissions", true],
    ["Photos", "device-permissions", true],
    ["Use speakerphone", "talk", true],
    ["Talk in the background", "talk", true],
    ["Dock icon", "device", false],
    ["Launch at login", "device", false],
    ["Quick Chat", "device", false],
    ["Cookie sync", "device", false],
    ["System-wide presence detection", "device-permissions", false],
  ] as const) {
    expectSearch(query, ios ? iosCapability : capability, routeId);
    expectSearch(query, ios ? capability : iosCapability);
    expectSearch(query, null);
    if (ios) {
      expectSearch(query, { ...capability, snapshot: null });
    }
  }
  iosSnapshot.capabilities!.healthSummaryAvailable = false;
  delete iosSnapshot.voice.speakerphoneEnabled;
  iosSnapshot.permissions.entries = iosSnapshot.permissions.entries.filter(
    (entry) => entry.id !== "contacts",
  );
  for (const query of ["Health summaries", "Use speakerphone", "Contacts"]) {
    expectSearch(query, iosCapability);
  }
  for (const route of ["device", "device-permissions"] as const) {
    expect(catalog()).not.toContain(`nav:${route}`);
    expect(catalog(capability)).toContain(`nav:${route}`);
  }
});
it("treats worktrees as a sessions hub tab", () => {
  expect(isSessionsHubRoute("sessions")).toBe(true);
  expect(isSessionsHubRoute("worktrees")).toBe(true);
  expect(isSessionsHubRoute("chat")).toBe(false);
});

it("keeps model setup as a settings subpage without a sidebar entry", () => {
  expect(isSettingsNavigationRoute("templates")).toBe(false);
  expect(isSettingsNavigationRoute("model-setup")).toBe(true);
  expect(settingsNavigationOwnerRoute("model-setup")).toBe("model-providers");
});

const pluginPath = "/settings/plugins/fixture";
const prefixed = `/ui${pluginPath}`;
it.each([
  ["appearance", "/settings/appearance", "", "", null, ""],
  ["plugin-settings", "/settings/plugins", "", "", null, ""],
  ["ai-agents", "/settings/ai-agents", "", "", "agents", "/settings/agents"],
  ["lobsterdex", "/ui/settings/lobsterdex", "", "/ui", "appearance", "/ui/settings/appearance"],
  ["plugin-settings", pluginPath, "", "", "plugin-settings", "/settings/plugins"],
  ["plugin-settings", pluginPath, "?from=plugins", "", "plugins", "/plugins"],
  ["plugin-settings", prefixed, "?view=settings&from=plugins", "/ui", "plugin-settings", prefixed],
] as const)("resolves the parent of %s at %s%s", (route, pathname, search, base, parent, path) => {
  const expected = parent && {
    routeId: parent,
    pathname: path,
    search: search.includes("view=settings") ? "?from=plugins" : "",
    hash: "",
  };
  expect(settingsParentTarget(route, { pathname, search }, base)).toEqual(expected);
});

const opaqueIds = ["plugin:reports/daily/team:summary", "plugin:reports/日报 summary"];
const validEntries = ["route:usage", "session:agent:main:test", "route:cron"];
const invalidEntries = ["route:tasks", "route:worktrees", "session:", "usage", 7];
it.each([
  [
    ["route:workboard", "workboard:ops"],
    ["plugin:workboard/workboard", "plugin:workboard/board-ops"],
  ],
  [opaqueIds, opaqueIds],
  [[...validEntries, validEntries[0], ...invalidEntries], validEntries],
  [["plugin:reports/", "plugin:/report"], []],
  [[], []],
  [undefined, null],
])("normalizes persisted entries %j to %j", (input, expected) => {
  expect(normalizeSidebarEntries(input)).toEqual(expected);
});
