/* @vitest-environment jsdom */

import { createRouter, definePage } from "@openclaw/uirouter";
import { createComponent } from "solid-js";
import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createChangeListeners } from "../../../../src/shared/listeners.js";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { SolidRouteProps } from "../../app-route-types.tsx";
import { createApplicationTheme } from "../../app/bootstrap-theme.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { createNativeDeviceSettingsCapability } from "../../app/native-device-settings.ts";
import { createNativeNotificationsCapability } from "../../app/native-notifications.ts";
import { mountRouterOutlet } from "../../app/router-outlet.test-support.tsx";
import { changedServerUiPrefs } from "../../app/server-prefs-intent.ts";
import { canSyncAppearancePreference } from "../../app/server-prefs-profile-runtime.ts";
import {
  applyServerUiPrefs,
  refreshProfileAppearancePrefs,
} from "../../app/server-prefs-reconcile.ts";
import { createServerPrefsWriter } from "../../app/server-prefs.test-support.ts";
import {
  flushServerUiPrefs,
  pushServerUiPrefs,
  resetServerUiPrefsSync,
} from "../../app/server-prefs.ts";
import { loadSettings, patchSettings } from "../../app/settings.ts";
import type { WebPushSnapshot } from "../../app/web-push.ts";
import { mockDocumentVisibility } from "../../test-helpers/mock-cleanup.ts";
import { cleanupSolid } from "../../test-helpers/mount-solid.ts";
import {
  createIosNativeDeviceSettingsSnapshot,
  createNativeDeviceSettingsSnapshot,
} from "../../test-helpers/native-device-settings.ts";
import { preserveDocumentStyle } from "../../test-helpers/preserve-document-style.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { createUpdateRunFixture } from "../../test-helpers/update-run.ts";
import * as realtimeTalk from "../chat/talk/session.ts";
import {
  completeConfigContext,
  mountConfigPage,
  mountConfigPageState,
  publishConfigSource,
} from "./config-page.test-support.ts";
import { preloadConfigPage, type ConfigPageId, type ConfigPageRouteData } from "./config-page.tsx";
import { pages } from "./route.ts";
import { extractQuickSettingsSecurity } from "./security-model.ts";

beforeAll(() =>
  Promise.all([
    preloadConfigPage("updates"),
    preloadConfigPage("notifications"),
    preloadConfigPage("advanced"),
    preloadConfigPage("security"),
    preloadConfigPage("talk"),
  ]),
);

const switchActiveRealtimeTalkCameras =
  vi.fn<typeof realtimeTalk.switchActiveRealtimeTalkCameras>();

function configContext(overrides: object = {}) {
  return {
    gateway: { snapshot: { phase: "disconnected" } },
    ...overrides,
  } as unknown as ApplicationContext;
}

function mediaDevices(enumerateDevices = vi.fn().mockResolvedValue([])) {
  const stop = vi.fn();
  const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] });
  const devices = Object.assign(new EventTarget(), { enumerateDevices, getUserMedia });
  vi.stubGlobal("navigator", { mediaDevices: devices });
  return { devices, enumerateDevices, getUserMedia, stop };
}

function stubCameraDevices() {
  const { getUserMedia } = mediaDevices(
    vi.fn().mockResolvedValue([{ kind: "videoinput", deviceId: "camera-1", label: "Desk Camera" }]),
  );
  getUserMedia.mockReset();
}

const auth = (scopes = ["operator.admin"]) => ({ role: "operator", scopes });
const connectedGateway = (methods: string[]) => ({
  snapshot: {
    client: {},
    phase: "connected",
    hello: { auth: auth(), features: { methods } },
  },
});

function buttonNamed(container: ParentNode, label: string) {
  return [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent?.trim() === label,
  )!;
}
function chooseCamera(select: HTMLSelectElement, deviceId = "camera-1") {
  select.value = deviceId;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}
function expectCameraFocus(container: ParentNode, select: HTMLSelectElement) {
  expect(container.querySelector("[data-settings-camera]")).toBe(select);
  expect(document.activeElement).toBe(select);
}
async function selectCamera(container: ParentNode) {
  const select = await waitForSolid(() => {
    const control = container.querySelector<HTMLSelectElement>("[data-settings-camera]");
    expect(control?.options).toHaveLength(2);
    return control!;
  });
  chooseCamera(select);
  await waitForSolid(() =>
    expect(switchActiveRealtimeTalkCameras).toHaveBeenCalledWith("camera-1"),
  );
  expect(loadSettings().realtimeTalkVideoDeviceId).toBeUndefined();
}

function attachTheme(context: ApplicationContext) {
  const theme = createApplicationTheme(
    loadSettings(context.gateway.connection.gatewayUrl),
    context.gateway,
  );
  Object.assign(context, { theme });
  onTestFinished(() => theme.dispose());
  return theme;
}
function updateReadContext(
  first: Promise<boolean>,
  second: Promise<boolean>,
  text = "Current update status",
  source?: "read",
) {
  const refreshUpdateStatus = vi
    .fn<ApplicationContext["overlays"]["refreshUpdateStatus"]>()
    .mockReturnValueOnce(first)
    .mockReturnValueOnce(second);
  const context = configContext({
    gateway: connectedGateway(["update.status", "update.run"]),
    overlays: {
      refreshUpdateStatus,
      snapshot: { updateStatusBanner: { ...(source ? { source } : {}), tone: "warn", text } },
    },
  });
  return { context, refreshUpdateStatus };
}

function profileContext(
  gatewayUrl: string,
  profileId: string | null,
  config: object | null,
  scopes = ["operator.write"],
) {
  return configContext({
    gateway: {
      connection: { gatewayUrl },
      snapshot: {
        selfUser: profileId ? { id: profileId } : null,
        hello: { auth: auth(scopes) },
      },
    },
    runtimeConfig: {
      state: { connected: config !== null, configSnapshot: config === null ? null : { config } },
      canPatch: false,
    },
    theme: { refresh: vi.fn() },
  });
}

async function loadProfile(configObject: object, entries: Record<string, string>) {
  const scope = "ws://profile.test";
  const profileId = "profile-owner";
  const client = {
    request: vi.fn(async () => ({ status: "ok", entries })),
  } as unknown as GatewayBrowserClient;
  const context = completeConfigContext(profileContext(scope, profileId, configObject));
  attachTheme(context);
  await refreshProfileAppearancePrefs({
    configObject,
    scope,
    profileId,
    onApplied: vi.fn(),
    client,
  });
  const previous = loadSettings();
  const props = mountConfigPageState(context).state.configProps;
  return { context, previous, props };
}

beforeEach(() => {
  preserveDocumentStyle();
  window.history.replaceState({}, "", "/");
  vi.spyOn(realtimeTalk, "switchActiveRealtimeTalkCameras").mockImplementation(
    switchActiveRealtimeTalkCameras,
  );
  vi.stubGlobal("localStorage", createStorageMock());
  resetServerUiPrefsSync();
  switchActiveRealtimeTalkCameras.mockReset();
  switchActiveRealtimeTalkCameras.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanupSolid();
  resetServerUiPrefsSync();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("reads the browser and tool settings from config", () => {
  const config = { browser: { enabled: false }, tools: { profile: "full" } };
  expect(extractQuickSettingsSecurity(config)).toMatchObject({
    browserEnabled: false,
    toolProfile: "full",
  });
});

it("refreshes notification presentation from in-place owner publications", () => {
  const snapshot: NonNullable<ApplicationContext["nativeNotifications"]>["snapshot"] = {
    permission: "granted",
    test: { state: "sent" },
  };
  const notifications = createChangeListeners();
  const nativeNotifications = { snapshot, subscribe: notifications.subscribe };
  const context = configContext({ nativeNotifications });
  const { state } = mountConfigPageState(context, { pageId: "notifications" });
  expect(state.configProps().nativeNotifications?.test?.state).toBe("sent");

  snapshot.test = { state: "pending" };
  notifications.publish();
  flush();
  expect(state.configProps().nativeNotifications?.test?.state).toBe("pending");
});

it("renders Web Push registration publications and dispatches Unsubscribe without reloading", () => {
  const snapshot: WebPushSnapshot = {
    supported: true,
    canManage: true,
    canReadPreferences: true,
    permission: "default",
    subscription: "unknown",
    loading: false,
  };
  const run = vi.fn();
  const webPush = { snapshot, run };
  const context = configContext({
    webPush,
    runtimeConfig: { state: { connected: true } },
  });
  const { container } = mountConfigPage(context, { pageId: "notifications" });
  expect(container.textContent).toContain("Checking");
  expect(buttonNamed(container, "Enable notifications").disabled).toBe(false);

  snapshot.loading = true;
  publishConfigSource(webPush);
  const enable = container.querySelector<HTMLButtonElement>("button.btn.primary")!;
  expect(enable.textContent).toContain("Subscribing");
  expect(enable.disabled).toBe(true);

  const user = {
    categories: {
      approvalRequested: true,
      agentFinished: true,
      agentQuestion: true,
      humanMentioned: true,
      scheduledTaskFailed: true,
    },
    detailLevel: "private" as const,
    quietHours: { enabled: false, startMinute: 1320, endMinute: 420, timeZone: "UTC" },
    agentIds: [],
  };
  const device = { enabled: true, label: "Settings test browser" };
  snapshot.permission = "granted";
  snapshot.subscription = "registered";
  snapshot.loading = false;
  snapshot.preferences = { durableIdentity: true, user, device, effective: { ...user, ...device } };
  publishConfigSource(webPush);
  expect(buttonNamed(container, "Test all browsers").disabled).toBe(false);
  expect(container.textContent).toContain("Subscribed");
  expect(container.textContent).not.toContain("Checking");
  expect(
    container.querySelector<HTMLInputElement>('input[aria-label="Notification title prefix"]')
      ?.value,
  ).toBe("Settings test browser");
  const unsubscribe = buttonNamed(container, "Unsubscribe");
  expect(unsubscribe.disabled).toBe(false);
  unsubscribe.click();
  expect(run).toHaveBeenCalledExactlyOnceWith({ kind: "disable" });
});

it.each([
  ["profile writer", { id: "profile-owner" }, "operator.write", false, true, false],
  ["read-only profile", { id: "profile-viewer" }, "operator.read", true, false, true],
  ["no bound profile", null, "operator.write", false, false, false],
] as const)("sync authorization: %s", (_label, selfUser, scope, canPatch, appearance, locale) => {
  const context = configContext({
    gateway: { snapshot: { selfUser, hello: { auth: auth([scope]) } } },
    runtimeConfig: { state: { connected: true }, canPatch },
  });

  for (const key of ["theme", "themeMode", "accent", "fontUi", "fontChat", "tabIcon"] as const) {
    expect(canSyncAppearancePreference(context, key)).toBe(appearance);
  }
  expect(canSyncAppearancePreference(context)).toBe(locale);
});

it("restores the gateway appearance default while queuing deletion of the profile override", async () => {
  const configObject = { ui: { prefs: { theme: "dash" } } };
  const { context, props, previous } = await loadProfile(configObject, { "ui.theme": "knot" });
  props().setTheme("dash");

  expect(loadSettings().theme).toBe("dash");
  expect(context.theme.settings.theme).toBe("dash");
  expect(changedServerUiPrefs(previous, loadSettings())).toEqual({
    theme: null,
    accent: "theme",
    fontUi: null,
    fontChat: null,
  });
});

it.each([
  ["loading", undefined],
  ["disconnected", undefined],
  ["before-load-disconnect", "#55bb77"],
] as const)(
  "reconciles the returned accent after a %s reset with server value %s",
  async (connection, returnedAccent) => {
    const profileId = "profile-viewer";
    const scope = "ws://profile.test";
    const configObject = { ui: { prefs: { accent: "#abcdef" } } };
    const saved = { status: "ok", entries: { "ui.accent": "#123456" } };
    const initial = createServerPrefsWriter(
      vi.fn(async () => saved),
      scope,
    );
    const options = { profileId, configObject, scope, onApplied: vi.fn() };
    patchSettings({ gatewayUrl: scope });
    await refreshProfileAppearancePrefs({ ...options, client: initial.state.client! });
    resetServerUiPrefsSync();
    flushServerUiPrefs(initial, { profileId, canWrite: false });
    patchSettings({ accent: "#654321" });
    pushServerUiPrefs(initial, { accent: "#654321" }, { profileId, canWrite: false });

    const delayed = deferred<unknown>();
    const request = vi.fn((_method: string) => delayed.promise);
    const writer = createServerPrefsWriter(request, scope);
    const connected = connection === "loading";
    let pending: Promise<boolean> | undefined;
    if (connection !== "before-load-disconnect") {
      applyServerUiPrefs(configObject, options);
      pending = refreshProfileAppearancePrefs({ ...options, client: writer.state.client! });
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    }
    const context = profileContext(
      scope,
      connected ? profileId : null,
      connected ? configObject : null,
      ["operator.read"],
    );
    const previous = loadSettings();
    const { state } = mountConfigPageState(context);
    state.configProps().setAccent(undefined);
    expect(loadSettings().accent).toBe("#123456");
    expect(changedServerUiPrefs(previous, loadSettings())).toBeNull();

    const reconnected = connected
      ? undefined
      : refreshProfileAppearancePrefs({
          ...options,
          client: createServerPrefsWriter(request, scope).state.client!,
        });
    delayed.resolve({
      status: "ok",
      entries: returnedAccent ? { "ui.accent": returnedAccent } : {},
    });
    await Promise.all([pending, reconnected]);
    expect(loadSettings().accent).toBe(returnedAccent ?? "#abcdef");
  },
);

it("resets the fontUi profile override when its picker sentinel is selected", async () => {
  const { context, props, previous } = await loadProfile({}, { "ui.fontUi": "lora" });
  props().setFontUi(undefined);
  expect(loadSettings().fontUi).toBeUndefined();
  expect(context.theme.settings.fontUi).toBeUndefined();
  expect(changedServerUiPrefs(previous, loadSettings())).toEqual({ fontUi: null });
});

it("uses the committed snapshot for both display and reset while the form draft differs", async () => {
  const committedConfig = { ui: { prefs: { theme: "claw" } } };
  const draftConfig = { ui: { prefs: { theme: "knot" } } };
  const runtimeConfig = {
    state: {
      connected: true,
      configSnapshot: { config: committedConfig },
      configSchema: { type: "object", properties: {} },
      configForm: draftConfig,
      configFormOriginal: committedConfig,
      configFormDirty: true,
    },
    patchForm: vi.fn(),
  };
  const context = configContext({
    gateway: {
      connection: { gatewayUrl: "ws://committed.test" },
      snapshot: {
        hello: { auth: auth() },
        phase: "connected",
      },
    },
    runtimeConfig,
    theme: { refresh: vi.fn() },
  });
  const beforeReset = loadSettings();
  const { container } = mountConfigPage(context, { pageId: "appearance" });

  const themeSection = await waitForSolid(() => {
    const section = container.querySelector<HTMLElement>("#settings-appearance-theme");
    expect(section?.textContent).toContain("Synced across your devices");
    return section!;
  });
  expect(themeSection?.textContent).not.toContain("Stored in this browser only");

  themeSection?.querySelector<HTMLButtonElement>(".settings-theme-card--claw")?.click();

  expect(changedServerUiPrefs(beforeReset, loadSettings())).toEqual({ theme: null });
});

it.each([
  ["microphone", "reentry"],
  ["microphone", "reentry with gesture"],
  ["microphone", "passive failure"],
  ["microphone", "permission failure"],
  ["camera", "reentry with gesture"],
] as const)("%s permission lifetime: %s", async (kind, scenario) => {
  const initial = deferred<MediaDeviceInfo[]>();
  const { enumerateDevices, stop, getUserMedia, devices } = mediaDevices();
  const page = mountConfigPageState(configContext(), { pageId: "appearance" });
  const props = page.state.configProps;
  await Promise.all([props().microphone?.discovery, props().camera?.discovery]);
  flush();
  enumerateDevices.mockReset().mockResolvedValue([]);
  const startsWithPermission = scenario === "permission failure";
  if (!startsWithPermission && kind === "camera") {
    enumerateDevices.mockResolvedValueOnce([]);
  }
  enumerateDevices.mockReturnValueOnce(initial.promise);
  if (!startsWithPermission && kind === "microphone") {
    enumerateDevices.mockResolvedValueOnce([]);
  }
  const refresh = () =>
    kind === "microphone" ? props().onMicrophoneRefresh?.() : props().onCameraRefresh?.();
  if (!startsWithPermission) {
    devices.dispatchEvent(new Event("devicechange"));
  }
  refresh();
  flush();
  const initialCalls = startsWithPermission ? 1 : 2;
  expect(enumerateDevices).toHaveBeenCalledTimes(initialCalls);
  expect(getUserMedia).not.toHaveBeenCalled();

  if (scenario.startsWith("reentry")) {
    page.update({ pageId: "advanced" });
    page.update({ pageId: "appearance" });
    if (scenario === "reentry with gesture") {
      refresh();
    }
  }
  if (["passive failure", "permission failure"].includes(scenario)) {
    initial.reject(new DOMException("Synthetic inactive enumeration", "InvalidStateError"));
  } else {
    initial.resolve([]);
  }
  await props()[kind]?.discovery;
  flush();
  const permits = ["reentry with gesture", "passive failure"].includes(scenario);
  expect(getUserMedia).toHaveBeenCalledTimes(permits ? 1 : 0);
  expect(stop).toHaveBeenCalledTimes(permits ? 1 : 0);
  if (permits) {
    expect(getUserMedia).toHaveBeenCalledWith(
      kind === "microphone" ? { audio: true } : { video: true },
    );
  }
  if (scenario === "permission failure") {
    expect(enumerateDevices).toHaveBeenCalledOnce();
    await expect(props()[kind]?.discovery).resolves.toBeTruthy();
  }
});
it("keeps media permission gestures live while discovery status is pending", async () => {
  const initial = deferred<MediaDeviceInfo[]>();
  const enumerateDevices = vi.fn().mockReturnValueOnce(initial.promise).mockResolvedValue([]);
  const { stop, getUserMedia, devices } = mediaDevices(enumerateDevices);
  const { container } = mountConfigPage(configContext(), { pageId: "appearance" });
  const select = container.querySelector<HTMLSelectElement>("[data-settings-microphone]")!;
  expect(select).not.toBeNull();
  expect(select.disabled).toBe(false);
  expect(select.closest(".settings-row")?.textContent).not.toContain("No additional microphones");
  select.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  initial.resolve([]);
  await waitForSolid(() => expect(getUserMedia).toHaveBeenCalledWith({ audio: true }));
  expect(stop).toHaveBeenCalledOnce();
  await waitForSolid(() =>
    expect(select.closest(".settings-row")?.textContent).toContain("No additional microphones"),
  );
  enumerateDevices.mockRejectedValueOnce(new DOMException("Device unavailable", "NotFoundError"));
  devices.dispatchEvent(new Event("devicechange"));
  await waitForSolid(() =>
    expect(select.closest(".settings-row")?.querySelector('[role="alert"]')).not.toBeNull(),
  );
  expect(container.querySelector("[data-settings-microphone]")).toBe(select);
  select.focus();
  const retry = deferred<MediaDeviceInfo[]>();
  enumerateDevices.mockReturnValueOnce(retry.promise);
  devices.dispatchEvent(new Event("devicechange"));
  await waitForSolid(() =>
    expect(select.closest(".settings-row")?.querySelector('[role="alert"]')).toBeNull(),
  );
  expect(select.closest(".settings-row")?.textContent).not.toContain("No additional microphones");
  expect(document.activeElement).toBe(select);
  retry.resolve([
    {
      deviceId: "recovered-mic",
      groupId: "synthetic",
      kind: "audioinput",
      label: "Recovered microphone",
      toJSON: () => ({}),
    },
  ]);
  await waitForSolid(() => expect(select.textContent).toContain("Recovered microphone"));
  expect(container.querySelector("[data-settings-microphone]")).toBe(select);
  expect(document.activeElement).toBe(select);
});

it("settles superseded camera selection without accepting its late failure", async () => {
  const first = deferred();
  switchActiveRealtimeTalkCameras.mockReturnValueOnce(first.promise);
  const context = completeConfigContext(configContext());
  const theme = attachTheme(context);
  const { state } = mountConfigPageState(context);
  const select = (id: string) => state.configProps().onCameraSelect?.(id);
  const superseded = select("slow-camera");
  await select("back-camera");
  await expect(superseded).resolves.toBeUndefined();
  first.reject(new Error("Superseded camera failure"));
  await first.promise.catch(() => undefined);
  flush();
  await expect(state.configProps().camera?.selection).resolves.toBeUndefined();
  expect(state.configProps().camera?.selectedDeviceId).toBe("back-camera");
  expect(loadSettings().realtimeTalkVideoDeviceId).toBe("back-camera");
  expect(theme.settings.realtimeTalkVideoDeviceId).toBe("back-camera");
});

it("retains camera controls and confirmed selection through retry and reset", async () => {
  const pending = deferred();
  const retry = deferred();
  const recovery = deferred();
  switchActiveRealtimeTalkCameras
    .mockReturnValueOnce(pending.promise)
    .mockReturnValueOnce(retry.promise)
    .mockReturnValueOnce(recovery.promise)
    .mockResolvedValueOnce(undefined);
  stubCameraDevices();
  const context = completeConfigContext(configContext());
  const theme = attachTheme(context);
  const { container } = mountConfigPage(context, { pageId: "appearance" });
  const expectStored = (id: string | undefined) => {
    expect(loadSettings().realtimeTalkVideoDeviceId).toBe(id);
    expect(theme.settings.realtimeTalkVideoDeviceId).toBe(id);
  };
  const select = container.querySelector<HTMLSelectElement>("[data-settings-camera]")!;
  await waitForSolid(() => expect(select.options).toHaveLength(2));
  select.focus();
  chooseCamera(select);
  await waitForSolid(() => expect(select.value).toBe("camera-1"));
  expectStored(undefined);
  pending.reject(new Error("Synthetic camera unavailable"));
  const alert = () => select.closest(".settings-row")?.querySelector('[role="alert"]');
  await waitForSolid(() => expect(alert()?.textContent).toContain("Synthetic camera unavailable"));
  expect(select.value).toBe("");
  expectStored(undefined);
  expectCameraFocus(container, select);
  chooseCamera(select);
  await waitForSolid(() => expect(alert()).toBeNull());
  retry.reject(new Error("Synthetic second camera failure"));
  await waitForSolid(() => expect(alert()?.textContent).toBe("Synthetic second camera failure"));
  expect(select.value).toBe("");
  expectCameraFocus(container, select);
  chooseCamera(select);
  await waitForSolid(() => expect(alert()).toBeNull());
  recovery.resolve();
  await waitForSolid(() => expect(loadSettings().realtimeTalkVideoDeviceId).toBe("camera-1"));
  expect(alert()).toBeNull();
  expect(select.value).toBe("camera-1");
  expectCameraFocus(container, select);
  expectStored("camera-1");
  chooseCamera(select, "");
  await waitForSolid(() => expect(loadSettings().realtimeTalkVideoDeviceId).toBeUndefined());
  expect(select.value).toBe("");
  expectStored(undefined);
});

it.each(["notifications", "usage"] as const)(
  "leaves Appearance for %s while a camera selection is unresolved and records its outcome",
  async (destination) => {
    const pending = deferred();
    switchActiveRealtimeTalkCameras.mockReturnValueOnce(pending.promise);
    stubCameraDevices();
    const configPages = pages
      .filter((page) => page.id !== "settings" && page.id !== "config")
      .filter((page) => page.id === "appearance" || page.id === destination);
    const routes = await Promise.all(
      configPages.map(async ({ id, path, aliases, loader, loaderDeps, component }) => {
        const module = await component();
        return {
          id,
          path,
          aliases,
          loader,
          loaderDeps,
          component: () => ({
            ...module,
            renderSolid: (props: SolidRouteProps<ConfigPageRouteData>) =>
              createComponent(provider.wrapper, {
                get children() {
                  return createComponent(module.renderSolid, props);
                },
              }),
          }),
        };
      }),
    );
    const usageModule = {
      renderSolid: () => {
        const paragraph = document.createElement("p");
        paragraph.textContent = "Usage destination";
        return paragraph;
      },
    };
    const router = createRouter<
      ConfigPageId | "usage",
      ApplicationContext,
      ReturnType<(typeof routes)[number]["component"]> | typeof usageModule,
      ConfigPageRouteData
    >({
      routes: [
        ...routes,
        definePage({ id: "usage", path: "/usage", component: () => usageModule }),
      ],
    });
    const context = completeConfigContext(configContext({ router, theme: { refresh: vi.fn() } }));
    const provider = createSolidApplicationContextProvider(context);
    const view = mountRouterOutlet({ router, retryContext: context });
    const expectDestination = () => {
      if (destination === "notifications") {
        expect(view.querySelector("h1")?.textContent).toBe("Notifications");
        expect(view.querySelector("[data-settings-camera]")).toBeNull();
      } else {
        expect(view.textContent).toContain("Usage destination");
        expect(view.querySelector("openclaw-config-page")).toBeNull();
      }
    };
    try {
      await router.navigate("appearance", context);
      await selectCamera(view);

      await router.navigate(destination, context);
      await waitForSolid(expectDestination);
      expect(loadSettings().realtimeTalkVideoDeviceId).toBeUndefined();

      pending.resolve();
      await waitForSolid(() => expect(loadSettings().realtimeTalkVideoDeviceId).toBe("camera-1"));
      expectDestination();
    } finally {
      pending.resolve();
      view.dispose();
      router.stop();
    }
  },
);

it("sends Privacy & security rows to the pages that own them", () => {
  const navigate = vi.fn();
  const context = configContext({ navigate });
  const view = mountConfigPage(context, { pageId: "security" });
  const rows = [...view.container.querySelectorAll<HTMLButtonElement>("button.settings-row--nav")];
  for (const row of rows) {
    row.click();
  }
  expect(navigate.mock.calls.map(([route]) => route)).toEqual([
    "infrastructure",
    "infrastructure",
    "devices",
    "devices",
    "approvals",
  ]);
});

it("publishes the running Gateway's auth mode as it changes", () => {
  const context = configContext({
    gateway: { snapshot: { phase: "disconnected", hello: null, client: null } },
    runtimeConfig: { state: { connected: false } },
  });
  const view = mountConfigPage(context, { pageId: "security" });
  const mode = () => view.container.querySelector(".settings-row__control")?.textContent?.trim();
  expect(mode()).toBe("Unknown");

  Object.assign(context.gateway.snapshot, { hello: { snapshot: { authMode: "password" } } });
  publishConfigSource(context.runtimeConfig);
  expect(mode()).toBe("Password");
});

it.each([
  ["read-only operator", ["operator.read"], true],
  ["config.set absent", ["operator.admin"], false],
] as const)("locks server-backed controls for %s", (_name, scopes, canSet) => {
  const context = configContext({
    runtimeConfig: { canSet, state: { connected: true } },
    gateway: { snapshot: { hello: { auth: auth([...scopes]) } } },
    overlays: { snapshot: { updateRunning: false, updateReconciliationPending: false } },
  });

  const { state } = mountConfigPageState(context);
  expect(state.mutationDisabled()).toBe(true);
});

it.each([
  ["advanced", ["operator.read"], true],
  ["talk", ["operator.read"], true],
  ["advanced", ["operator.admin"], false],
] as const)(
  "shows the %s settings document as Gateway-managed for scopes %j: %s",
  async (pageId, scopes, managed) => {
    const context = configContext({
      gateway: {
        snapshot: {
          client: {},
          phase: "connected",
          hello: { auth: auth([...scopes]), features: { methods: ["config.get"] } },
        },
      },
      runtimeConfig: {
        canSet: !managed,
        state: {
          connected: true,
          configSnapshot: { config: { ui: { seamColor: "#ff8800" } }, raw: null },
        },
      },
    });
    const { container } = mountConfigPage(context, { pageId });
    const message = "These settings require Gateway admin access. Ask an admin for help.";
    if (managed) {
      await waitForSolid(() => expect(container.textContent).toContain(message));
    } else {
      await waitForSolid(() =>
        expect(container.querySelector("#config-section-panel")).not.toBeNull(),
      );
      expect(container.textContent).not.toContain(message);
    }
  },
);

it.each([false, true])("presents and retries update status reads (failed=%s)", async (failed) => {
  const initial = deferred<boolean>();
  const manual = deferred<boolean>();
  const { context, refreshUpdateStatus } = updateReadContext(
    initial.promise,
    manual.promise,
    "Current update status",
    failed ? undefined : "read",
  );
  const { container } = mountConfigPage(context, { pageId: "updates" });
  const status = () =>
    container.querySelector(".updates-timeline > .updates-event")?.textContent ?? "";
  await waitForSolid(() => expect(status()).toContain("Checking for updates…"));
  expect(container.querySelectorAll('input[role="switch"]')).toHaveLength(2);
  expect(refreshUpdateStatus).toHaveBeenCalledOnce();

  if (failed) {
    initial.reject(new Error("Synthetic status read failed"));
    await waitForSolid(() => expect(status()).toContain("Synthetic status read failed"));
  } else {
    initial.resolve(true);
    await waitForSolid(() => {
      expect(status()).toContain("Current update status");
      expect(status()).not.toContain("Checking for updates…");
    });
  }
  expect(container.querySelectorAll('input[role="switch"]')).toHaveLength(2);
  const check = buttonNamed(container, "Check status");
  check.click();
  Object.assign(context.overlays.snapshot, { updateStatusRefreshing: true });
  publishConfigSource(context.overlays);
  await waitForSolid(() => expect(status()).toContain("Checking for updates…"));
  if (!failed) {
    expect(check.disabled).toBe(true);
    expect(check.getAttribute("aria-busy")).toBe("true");
  }
  manual.resolve(failed);
  Object.assign(context.overlays.snapshot, { updateStatusRefreshing: false });
  publishConfigSource(context.overlays);
  await waitForSolid(() => {
    expect(status()).toContain("Current update status");
    if (!failed) {
      expect(check.disabled).toBe(false);
      expect(check.hasAttribute("aria-busy")).toBe(false);
    }
  });
  expect(status()).not.toContain("Synthetic status read failed");
  expect(refreshUpdateStatus).toHaveBeenCalledTimes(2);
});

it.each([true, false])(
  "ticks the running step only for a live update read (live=%s)",
  async (live) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const startedAtMs = Date.now() - 5_000;
    const context = configContext({
      gateway: connectedGateway(["update.status", "update.run"]),
      overlays: {
        refreshUpdateStatus: vi.fn(async () => true),
        snapshot: {
          updateRunning: true,
          updateRunLive: live,
          updateRun: createUpdateRunFixture({
            phase: "staging",
            steps: [{ step: "staging", status: "in_progress", startedAtMs }],
          }),
        },
      },
    });
    const { container } = mountConfigPage(context, { pageId: "updates" });
    const step = () => container.querySelector('[data-step="prepare"]')?.textContent ?? "";
    await waitForSolid(() => expect(step()).toContain(live ? "5s so far" : "In progress"));
    vi.advanceTimersByTime(2_000);
    await waitForSolid(() => expect(step()).toContain(live ? "7s so far" : "In progress"));
    expect(step()).not.toContain(live ? "5s so far" : "so far");
    const detail = container.querySelector('[data-step="prepare"] .updates-steps__detail');
    expect(detail?.getAttribute("role")).toBe(live ? "timer" : null);
    expect(detail?.getAttribute("aria-live")).toBe(live ? "off" : null);
  },
);

it("retires an update status receipt when the page leaves and re-enters", async () => {
  const first = deferred<boolean>();
  const second = deferred<boolean>();
  const { context, refreshUpdateStatus } = updateReadContext(first.promise, second.promise);
  const view = mountConfigPage(context, { pageId: "updates" });
  const { container } = view;
  const status = () =>
    container.querySelector(".updates-timeline > .updates-event")?.textContent ?? "";
  await waitForSolid(() => expect(status()).toContain("Checking for updates…"));
  publishConfigSource(context.gateway);
  publishConfigSource(context.overlays);
  expect(refreshUpdateStatus).toHaveBeenCalledOnce();
  view.update({ pageId: "advanced" });
  view.update({ pageId: "updates" });
  expect(refreshUpdateStatus).toHaveBeenCalledTimes(2);
  first.resolve(false);
  await waitForSolid(() => expect(status()).toContain("Checking for updates…"));
  second.resolve(true);
  await waitForSolid(() => expect(status()).toContain("Current update status"));
});

it.each(["countdown", "waiting-for-idle"] as const)(
  "parks the %s clock while hidden and catches up when visible",
  async (state) => {
    vi.useFakeTimers({ now: 1_000, toFake: ["Date", "setInterval", "clearInterval"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const show = mockDocumentVisibility();
    const context = configContext({
      gateway: connectedGateway([]),
      overlays: {
        snapshot: {
          updateSchedule: {
            channel: "stable",
            autoEnabled: true,
            campaign: {
              id: "campaign-1",
              state,
              announcedAtMs: 0,
              updatedAtMs: 0,
              applyAtMs: 60_000,
              forceAtMs: 60_000,
            },
          },
        },
      },
    });
    const view = mountConfigPage(context, { pageId: "updates" });
    const label = () => view.container.querySelector('[role="timer"]')?.textContent;
    await waitForSolid(() => expect(label()).toContain("0:59"));
    await vi.advanceTimersByTimeAsync(1_000);
    flush();
    expect(label()).toContain("0:58");

    show("hidden");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    flush();
    expect(label()).toContain("0:58");
    show("visible");
    flush();
    expect(label()).toContain("0:48");
    expect(vi.getTimerCount()).toBe(1);
    publishConfigSource(context.overlays);
    expect(vi.getTimerCount()).toBe(1);
    view.update({ pageId: "advanced" });
    expect(vi.getTimerCount()).toBe(0);
    view.dispose();
  },
);

it("routes update policy edits through the configuration owner", () => {
  const patchForm = vi.fn();
  const context = configContext({
    runtimeConfig: {
      canSet: true,
      state: {
        connected: true,
        configForm: { update: { channel: "stable", auto: { enabled: false } } },
      },
      patchForm,
    },
    gateway: connectedGateway(["update.run"]),
    overlays: { snapshot: { updateSchedule: { channel: "stable", autoEnabled: false } } },
  });
  const { container } = mountConfigPage(context, { pageId: "updates" });
  container.querySelector<HTMLInputElement>('.settings-segmented__input[value="beta"]')!.click();
  for (const [title, checked, path] of [
    ["Check for updates", false, ["update", "checkOnStart"]],
    ["Automatic updates", true, ["update", "auto", "enabled"]],
  ] as const) {
    const input = [...container.querySelectorAll<HTMLInputElement>(".settings-toggle__input")].find(
      (control) =>
        control
          .closest(".settings-row")
          ?.querySelector(".settings-row__title")
          ?.textContent?.trim() === title,
    )!;
    input.checked = checked;
    input.dispatchEvent(new Event("change"));
    expect(patchForm).toHaveBeenCalledWith(path, checked);
  }
  expect(patchForm).toHaveBeenCalledWith(["update", "channel"], "beta");
});

function createRuntimeConfig() {
  const state = {
    configSnapshot: null,
    configLoading: false,
    configSchema: null,
    configSchemaLoading: false,
  };
  return {
    state,
    ensureLoaded: vi.fn(async () => {
      state.configLoading = true;
      await Promise.resolve();
      Object.assign(state, { configLoading: false, configSnapshot: { config: {} } });
    }),
    ensureSchemaLoaded: vi.fn(async () => {
      Object.assign(state, { configSchema: {} });
    }),
  };
}

it("loads Updates without requesting the admin-only config schema", async () => {
  const runtimeConfig = createRuntimeConfig();

  mountConfigPageState(configContext({ runtimeConfig }), { pageId: "updates" });
  // SAFETY: mounting flushes owner setup and starts ensureLoaded before returning.
  await runtimeConfig.ensureLoaded.mock.results[0]!.value;
  await Promise.resolve();

  expect(runtimeConfig.ensureLoaded).toHaveBeenCalledOnce();
  expect(runtimeConfig.ensureSchemaLoaded).not.toHaveBeenCalled();
});

it("loads replacement sources and clears sensitive reveal state", async () => {
  const first = createRuntimeConfig();
  const second = createRuntimeConfig();

  const context = configContext({ runtimeConfig: first });
  const { state } = mountConfigPageState(context);
  await waitForSolid(() => expect(first.ensureSchemaLoaded).toHaveBeenCalledOnce());
  const viewState = state.configProps().viewState;
  Object.assign(viewState, { rawRevealed: true, envRevealed: true });
  viewState.revealedSensitivePaths.add("gateway.auth.token");
  state.configProps().onViewStateChange();
  flush();
  completeConfigContext(Object.assign(context, { runtimeConfig: second }));
  publishConfigSource(context.gateway);
  await waitForSolid(() => expect(second.ensureSchemaLoaded).toHaveBeenCalledOnce());

  for (const source of [first, second]) {
    expect(source.ensureLoaded).toHaveBeenCalledOnce();
    expect(source.ensureSchemaLoaded).toHaveBeenCalledOnce();
  }
  expect(state.configProps().viewState).toMatchObject({
    rawRevealed: false,
    envRevealed: false,
  });
  expect(state.configProps().viewState.revealedSensitivePaths.size).toBe(0);
});

it.each([
  { host: "iOS app", snapshot: createIosNativeDeviceSettingsSnapshot(), native: true },
  { host: "Mac app", snapshot: createNativeDeviceSettingsSnapshot(), native: false },
  { host: "Safari", snapshot: null, native: false },
])("offers the matching notification setup in $host", async ({ snapshot, native }) => {
  if (snapshot) {
    vi.stubGlobal("webkit", {
      messageHandlers: {
        openclawDeviceSettings: { postMessage: vi.fn().mockResolvedValue(snapshot) },
      },
    });
    vi.stubGlobal("__OPENCLAW_NATIVE_DEVICE_SETTINGS__", snapshot);
  }
  const mac = snapshot?.device.platform === "macos";
  if (mac) {
    vi.stubGlobal("webkit", {
      messageHandlers: {
        openclawDeviceSettings: { postMessage: vi.fn().mockResolvedValue(snapshot) },
        openclawNotifications: { postMessage: vi.fn() },
      },
    });
    vi.stubGlobal("__OPENCLAW_NATIVE_NOTIFICATIONS__", { permission: "granted", test: null });
  }
  const nativeDeviceSettings = createNativeDeviceSettingsCapability();
  const nativeNotifications = createNativeNotificationsCapability();
  onTestFinished(() => {
    nativeNotifications?.dispose();
    nativeDeviceSettings?.dispose();
    vi.unstubAllGlobals();
  });
  const context = configContext();
  const navigate = vi.fn();
  const webPush: WebPushSnapshot = {
    supported: false,
    canManage: true,
    canReadPreferences: true,
    permission: "install-required",
    subscription: "unknown",
    loading: false,
  };
  Object.assign(context, {
    nativeDeviceSettings,
    nativeNotifications,
    navigate,
    webPush: { snapshot: webPush, subscribe: () => () => {} },
  });
  const { container } = mountConfigPage(context, { pageId: "notifications" });
  await waitForSolid(() =>
    expect(container.querySelector("#settings-communications-notifications")).not.toBeNull(),
  );
  const buttons = () =>
    Array.from(container.querySelectorAll("button"), (button) => button.textContent?.trim());
  expect(buttons().includes("Send test")).toBe(mac);

  const openDevice = Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === "Open This iPhone",
  );
  const browser = !native && !mac;
  expect(container.textContent?.includes("Add to Home Screen")).toBe(browser);
  expect(container.textContent?.includes("Unsupported")).toBe(browser);
  expect(openDevice !== undefined).toBe(native);
  openDevice?.click();
  expect(navigate.mock.calls).toEqual(
    native ? [["device", { hash: "#device.app.notificationsEnabled" }]] : [],
  );
});
