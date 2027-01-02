/* @vitest-environment jsdom */

import { createRouter, definePage } from "@openclaw/uirouter";
import { createRoot, flush } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import type { ControlUiReplacement } from "../../../src/plugin-sdk/control-ui.js";
import { GatewayBrowserClient, type GatewayBrowserClientOptions } from "../api/gateway.ts";
import { pathForRoute } from "../app-route-paths.ts";
import * as settingsSidebar from "../components/settings-sidebar-shell.tsx";
import { reserveRightDock } from "../lib/right-dock-width.ts";
import type { SolidBridgeElement } from "../lib/solid-bridge.ts";
import type { ChatRouteData } from "../pages/chat/session-route-data.ts";
import "../plugins/control-ui-view.solid.tsx";
import type { ControlUiRegistration } from "../plugins/control-ui-capability.ts";
import { createInertViewHost } from "../plugins/control-ui-view.test-support.ts";
import { setupSidebarTest } from "../test-helpers/app-sidebar-setup.ts";
import { settleLitElement } from "../test-helpers/lit-settle.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import { selectApplicationSession } from "./agent-selection.ts";
import { equalShellRouteState, selectShellRouteState } from "./app-host-route-state.ts";
import { readShellView } from "./app-shell-view-state.ts";
import { mountShell } from "./app-shell-view.test-support.ts";
import { createSolidControlUiReadiness } from "./control-ui-readiness-solid.ts";
import { captureGatewayClients, GATEWAY_STORE_TEST_HELLO } from "./gateway-store.test-support.ts";
import { NATIVE_HISTORY_STATE_EVENT } from "./native-web-chrome.ts";
import { loadSettings } from "./settings.ts";

const sidebarImport = vi.hoisted((): { delay?: Promise<void> } => ({}));
vi.mock("../components/app-sidebar.tsx", async (importOriginal) => {
  await sidebarImport.delay;
  return importOriginal();
});

setupSidebarTest();

function mockMobile(read: () => boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) =>
      Object.assign(new EventTarget(), {
        matches: read() && !query.includes("600px") && !query.includes("640px"),
      }),
    ),
  );
}

function mockPhone() {
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => Object.assign(new EventTarget(), { matches: true })),
  );
}

it("publishes readiness when the retained sidebar's delayed module commits", async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  sidebarImport.delay = promise;
  try {
    const { owner, runtime, view, query, refresh } = await mountShell(false);
    const sidebar = owner.navigationSidebar;
    const routerState = runtime.router.getState();
    vi.spyOn(runtime.router, "getState").mockReturnValue({
      ...routerState,
      status: "success",
      pendingMatches: [],
    });
    // mock-isolation: unrelated owner publications must not supply the missing mount notification.
    for (const source of [runtime.context.gateway, runtime.context.sessions, runtime.router]) {
      vi.spyOn(source, "subscribe").mockImplementation(() => () => {});
    }
    owner.routeState = { routeId: "chat" };
    refresh();
    expect(owner.routeOutlet).toBeDefined();
    vi.spyOn(owner.routeOutlet!, "settlePresentation").mockResolvedValue(true);
    const { readiness, dispose } = createRoot((disposeRoot) => ({
      dispose: disposeRoot,
      readiness: createSolidControlUiReadiness(
        view.container,
        runtime,
        () => {},
        () => ({ shell: owner }),
      ),
    }));
    onTestFinished(() => {
      readiness.disconnect();
      dispose();
    });
    await waitForSolid(() => {
      expect(owner.readiness).toBe(readiness);
      expect(readiness.hook.snapshot()).toMatchObject({ booted: true, routeReady: false });
    });
    expect(sidebar.isConnected).toBe(false);
    expect(query(".shell-nav > .status-sidebar")).not.toBeNull();
    resolve();
    await vi.dynamicImportSettled();
    await customElements.whenDefined("openclaw-app-sidebar");
    await waitForSolid(() => {
      expect(customElements.get("openclaw-app-sidebar")).toBeDefined();
      expect(query("openclaw-app-sidebar")).toBe(sidebar);
      expect(query(".shell-nav > .status-sidebar")).toBeNull();
      expect(readiness.hook.snapshot()).toMatchObject({ routeReady: true });
    });
  } finally {
    resolve();
    delete sidebarImport.delay;
  }
});

it("shows the read-only banner only for the serving Gateway while its configuration is read-only", async () => {
  const { runtime, query, refresh, route } = await mountShell();
  const { config, gateway } = runtime.context;
  const fetch = vi.spyOn(globalThis, "fetch");
  const loadConfig = async (configReadOnly: boolean, configReadOnlyNotice?: string) => {
    fetch.mockResolvedValueOnce(Response.json({ configReadOnly, configReadOnlyNotice }));
    await config.refresh();
    refresh();
  };
  const getBanner = () => query(".shell-config-read-only");
  await loadConfig(true);
  const banner = getBanner();
  expect(banner?.textContent?.trim()).toBe(
    "Gateway configuration is read-only. To make changes, update the configuration file or deployment settings for this Gateway.",
  );
  expect(banner?.querySelector("a")).toBeNull();
  route("settings");
  expect(getBanner()).toBe(banner);

  banner?.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')?.click();
  refresh();
  expect(getBanner()).toBeNull();
  expect(runtime.readOnlyConfig).toBeDefined();
  route("chat");
  await loadConfig(true);
  expect(getBanner()).toBeNull();
  const saved = loadSettings(gateway.connection.gatewayUrl);
  expect(saved.dismissedReadOnlyConfigNotice).toBeDefined();
  expect(
    loadSettings("ws://another-gateway.example").dismissedReadOnlyConfigNotice,
  ).toBeUndefined();

  const docsUrl = "https://docs.example.org/gateway";
  const notice = `Use the <admin> console. ${docsUrl}`;
  await loadConfig(true, notice);
  const custom = getBanner();
  expect(custom?.textContent?.trim()).toBe(
    "Gateway configuration is read-only. Use the <admin> console. Learn more",
  );
  expect(custom?.querySelector("a")?.href).toBe(docsUrl);

  const serving = gateway.connection;
  const connection = vi.spyOn(gateway, "connection", "get");
  connection.mockReturnValue({ ...serving, gatewayUrl: serving.gatewayUrl + "/another-gateway" });
  refresh();
  expect(getBanner()).toBeNull();
  connection.mockRestore();
  refresh();
  expect(getBanner()).not.toBeNull();

  await loadConfig(false, notice);
  expect(getBanner()).toBeNull();
});

it("exposes Templates by default and honors its advanced opt-out", async () => {
  const { owner, runtime } = await mountShell();
  const initial = runtime.context.runtimeConfig.state;
  const config = vi.spyOn(runtime.context.runtimeConfig, "state", "get");
  for (const enabled of [undefined, false, true, false]) {
    config.mockReturnValue({
      ...initial,
      bootstrapConfig: { gateway: { controlUi: { experimental: { templates: enabled } } } },
    });
    expect(readShellView(owner).sidebarProperties.enabledRouteIds.includes("templates")).toBe(
      enabled !== false,
    );
    expect(readShellView(owner).sidebarProperties.enabledRouteIds).toContain("agents");
  }
});

it("updates native history buttons only while connected and refreshes them on reconnect", async () => {
  Object.assign(window, {
    __OPENCLAW_NATIVE_WEB_CHROME__: true,
    __OPENCLAW_NATIVE_HISTORY__: { canGoBack: false, canGoForward: true },
  });
  onTestFinished(() => {
    Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_WEB_CHROME__");
    Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_HISTORY__");
  });
  const { owner, query } = await mountShell();
  owner.connect();
  owner.routeState = { routeId: "chat" };
  await vi.dynamicImportSettled();
  await waitForSolid(() => {
    expect(query<HTMLButtonElement>(".macos-titlebar-controls__back")?.disabled).toBe(true);
    expect(query<HTMLButtonElement>(".macos-titlebar-controls__forward")?.disabled).toBe(false);
  });
  const back = query<HTMLButtonElement>(".macos-titlebar-controls__back")!;
  const forward = query<HTMLButtonElement>(".macos-titlebar-controls__forward")!;
  const expectHistory = (disabled: boolean[]) =>
    waitForSolid(() => expect([back.disabled, forward.disabled]).toEqual(disabled));
  const publish = (canGoBack: boolean, canGoForward: boolean) =>
    window.dispatchEvent(
      new CustomEvent(NATIVE_HISTORY_STATE_EVENT, { detail: { canGoBack, canGoForward } }),
    );

  publish(true, false);
  await expectHistory([false, true]);
  owner.disconnect();
  publish(false, true);
  flush();
  expect([back.disabled, forward.disabled]).toEqual([false, true]);

  owner.connect();
  owner.routeState = { routeId: "chat" };
  await expectHistory([true, false]);
  publish(true, false);
  await expectHistory([false, true]);
});

it("reserves session geometry before page mount and clears it on other routes", async () => {
  const { owner, query, refresh } = await mountShell();
  const content = query("main.content")!;
  expect(content.classList.contains("content--workbench")).toBe(true);
  expect(content.querySelector("openclaw-chat-pane")).toBeNull();
  for (const routeId of [
    "new-session",
    "systems",
    "dashboard",
    "connection",
    undefined,
    "chat",
  ] as const) {
    owner.routeState = { routeId, routeFailed: routeId === undefined };
    refresh();
    expect(content.classList.contains("content--workbench"), String(routeId)).toBe(
      routeId === "chat" || routeId === "dashboard",
    );
  }
  owner.routeState = { routeId: "chat", routeFailed: true };
  refresh();
  expect(content.classList.contains("content--workbench")).toBe(false);
});

it("preserves notice padding when a session route resolves without a chat pane", async () => {
  const { owner, query } = await mountShell();
  const content = query("main.content")!;
  const router = createRouter<"chat", ChatRouteData, unknown, ChatRouteData>({
    routes: [
      definePage({ id: "chat", path: "/chat", component: () => ({}), loader: (data) => data }),
    ],
  });
  const unsubscribe = router.subscribeSelector(
    selectShellRouteState,
    (state) => {
      owner.routeState = state;
      owner.invalidate();
    },
    equalShellRouteState,
  );
  onTestFinished(() => {
    unsubscribe();
    router.stop();
  });
  const session = { kind: "session", sessionKey: "agent:main:main", face: "chat" } as const;
  await router.navigate("chat", session);
  const notices: ChatRouteData[] = [
    { kind: "ambiguous", shortId: "abc123", candidates: [], truncated: false, face: "chat" },
    { kind: "route-error", message: "Session unavailable", face: "chat" },
    {
      kind: "missing-session",
      face: "chat",
      currentSessionHref: "/chat",
      sessionsHref: "/sessions",
    },
  ];
  for (const notice of notices) {
    await router.revalidate(notice);
    flush();
    expect(content.classList.contains("content--workbench"), notice.kind).toBe(false);
    await router.revalidate(session);
    flush();
    expect(content.classList.contains("content--workbench")).toBe(true);
  }
});

it("keeps pages interactive through transport loss and fences reload-required", async () => {
  const { owner, gateway, query, refresh } = await mountShell();
  owner.routeState = { routeId: "logs" };
  const publish = gateway();
  for (const phase of ["reconnecting", "offline", "reload-required"] as const) {
    publish({ phase });
    refresh();
    expect(query("#control-ui-main")?.hasAttribute("inert"), phase).toBe(false);
    const outlet = query("openclaw-router-outlet")!;
    expect(outlet.hasAttribute("inert"), phase).toBe(phase === "reload-required");
    expect(outlet.getAttribute("aria-disabled"), phase).toBe(
      phase === "reload-required" ? "true" : null,
    );
  }
});

it("keeps one sidebar through drawer and settings takeover transitions", async () => {
  let mobile = false;
  mockMobile(() => mobile);
  const { owner, view, query, refresh } = await mountShell();
  const sidebar = query("openclaw-app-sidebar");
  const outlet = query("openclaw-router-outlet");
  expect(sidebar).toBe(owner.navigationSidebar);
  expect(outlet).not.toBeNull();
  expect(query(".sidebar-resizer")).not.toBeNull();

  mobile = true;
  owner.navDrawerOpen = true;
  refresh();
  const drawer = query(".shell-nav");
  expect(drawer?.getAttribute("role")).toBe("dialog");
  expect(drawer?.getAttribute("aria-modal")).toBe("true");
  expect(drawer?.contains(sidebar)).toBe(true);
  expect(query(".sidebar-resizer")).toBeNull();
  expect(query("#control-ui-main")?.hasAttribute("inert")).toBe(true);
  expect(query("openclaw-router-outlet")).toBe(outlet);

  owner.navDrawerOpen = false;
  flush();
  expect(drawer?.getAttribute("aria-hidden")).toBe("true");
  expect(query("#control-ui-main")?.hasAttribute("inert")).toBe(false);
  expect(query("openclaw-app-sidebar")).toBe(sidebar);

  mobile = false;
  refresh();
  expect(drawer?.hasAttribute("role")).toBe(false);
  expect(query(".sidebar-resizer")).not.toBeNull();
  expect(view.container.querySelectorAll("openclaw-app-sidebar")).toHaveLength(1);
  expect(query("openclaw-app-sidebar")).toBe(sidebar);
  expect(query("openclaw-router-outlet")).toBe(outlet);

  owner.routeState = { routeId: "appearance" };
  refresh();
  expect(query("openclaw-app-sidebar")).toBe(sidebar);
  expect(owner.navigationSidebar).toBe(sidebar);

  owner.routeState = { routeId: "chat" };
  refresh();
  await vi.dynamicImportSettled();
  flush();
  expect(query("openclaw-app-sidebar")).toBe(sidebar);
  expect(view.container.querySelectorAll("openclaw-app-sidebar")).toHaveLength(1);
  expect(query("openclaw-router-outlet")).toBe(outlet);
});

it("commits mobile drawer changes without republishing the full shell", async () => {
  mockMobile(() => true);
  const { owner, query } = await mountShell();
  const fullCommit = vi.spyOn(owner, "afterCommit");
  const revision = owner.shellRevision();
  const sidebar = owner.navigationSidebar;
  const outlet = query("openclaw-router-outlet");
  for (const open of [true, false]) {
    owner.navDrawerOpen = open;
    expect(owner.navDrawerOpen).toBe(open);
    const committed = vi.fn();
    void owner.updateComplete.then(committed);
    expect(committed).not.toHaveBeenCalled();
    flush();
    await owner.updateComplete;
    expect(owner.shellRevision()).toBe(revision);
    expect(fullCommit).not.toHaveBeenCalled();
    expect(query(".shell")?.classList.contains("shell--nav-drawer-open")).toBe(open);
    expect(query("#control-ui-main")?.hasAttribute("inert")).toBe(open);
    expect(query(".shell-nav")?.getAttribute("aria-hidden")).toBe(open ? null : "true");
    expect(sidebar.navigationVisible).toBe(open);
    expect(query("openclaw-app-sidebar")).toBe(sidebar);
    expect(query("openclaw-router-outlet")).toBe(outlet);
  }

  owner.navDrawerOpen = true;
  owner.invalidate();
  flush();
  await owner.updateComplete;
  expect(fullCommit).toHaveBeenCalledOnce();
  expect(sidebar.navigationVisible).toBe(true);
});

it("keeps the mobile New Session action live across selection and access changes", async () => {
  mockMobile(() => true);
  const connections: GatewayBrowserClientOptions[] = [];
  vi.spyOn(GatewayBrowserClient.prototype, "start").mockImplementation(() => {});
  vi.spyOn(GatewayBrowserClient.prototype, "request").mockImplementation(async (method) => {
    if (method === "sessions.list") {
      return { sessions: [] };
    }
    if (method === "users.self") {
      return { profile: null };
    }
    throw new Error(`Unexpected Gateway request: ${method}`);
  });
  captureGatewayClients((_client, options) => connections.push(options));
  const { owner, runtime, query, refresh } = await mountShell();
  owner.routeState = { routeId: "sessions" };
  const context = runtime.context;
  vi.spyOn(context.theme, "settings", "get").mockReturnValue({
    ...context.theme.settings,
    sidebarAgentsMode: "chip",
  });
  const connect = () => {
    context.gateway.connect();
    connections.at(-1)!.onHello?.({
      type: "hello-ok",
      protocol: 3,
      auth: { role: "operator", scopes: ["operator.sessions.write"] },
      features: { methods: ["sessions.create"] },
    });
  };
  connect();
  const selection = vi.spyOn(context.agentSelection, "state", "get");
  selection.mockReturnValue({ ...context.agentSelection.state, selectedId: "writer" });
  const navigate = vi.spyOn(context, "navigate").mockImplementation(() => undefined);
  refresh();
  const topbar = query<SolidBridgeElement<object>>("openclaw-app-topbar")!;
  await topbar.updateComplete;
  const action = query<HTMLAnchorElement>(".header-new-session")!;
  expect(action.getAttribute("href")).toBe("/new?agent=writer");
  action.focus();

  selection.mockReturnValue({ ...context.agentSelection.state, selectedId: "reviewer" });
  refresh();
  await topbar.updateComplete;
  expect(query(".header-new-session")).toBe(action);
  expect(document.activeElement).toBe(action);
  expect(action.getAttribute("href")).toBe("/new?agent=reviewer");
  action.click();
  expect(navigate).toHaveBeenCalledExactlyOnceWith("new-session", { search: "?agent=reviewer" });
  navigate.mockClear();

  context.gateway.stop();
  action.click();
  expect(navigate).not.toHaveBeenCalled();
  refresh();
  await topbar.updateComplete;
  expect(action.hasAttribute("href")).toBe(false);
  expect(action.getAttribute("aria-disabled")).toBe("true");

  connect();
  refresh();
  await topbar.updateComplete;
  expect(query(".header-new-session")).toBe(action);
  expect(action.getAttribute("href")).toBe("/new?agent=reviewer");
  expect(action.hasAttribute("aria-disabled")).toBe(false);
});

function holdPage(
  runtime: Awaited<ReturnType<typeof mountShell>>["runtime"],
  id: "model-providers" | "about" | "logs",
) {
  const route = runtime.router.getRoute(id)!;
  const load = route.component;
  const gate = Promise.withResolvers<void>();
  vi.spyOn(route, "component").mockImplementationOnce(() => gate.promise.then(load));
  onTestFinished(() => gate.resolve());
  return gate;
}

function currentSettingsRows(element: HTMLElement) {
  return Array.from(
    element.querySelectorAll('.settings-sidebar__item[aria-current="page"]'),
    (item) => item.textContent?.trim(),
  );
}

it("keeps the displayed route stable when another page is preloaded", async () => {
  const { owner, runtime } = await mountShell();
  owner.connect();
  await runtime.router.navigate("agents", runtime.context);
  const displayed = owner.routeState;
  const revision = owner.shellRevision();
  await runtime.router.preloadRoute("about", runtime.context);
  expect(owner.routeState).toBe(displayed);
  expect(owner.shellRevision()).toBe(revision);
});

it("follows the latest Settings choice while the displayed page stays loaded", async () => {
  mockPhone();
  const { owner, runtime, query } = await mountShell();
  owner.connect();
  await runtime.router.navigate("agents", runtime.context);
  const models = holdPage(runtime, "model-providers");
  const about = holdPage(runtime, "about");
  const title = () => query(".topbar-page-title")?.firstChild?.textContent;
  await waitForSolid(() => expect(currentSettingsRows(owner.element)).toEqual(["Agents"]));
  const slot = query(".topnav-shell__page-actions")!;
  const actions = () => slot.getAttribute("aria-label");
  const visibleOwner = () => query(".topbar-page-title small")?.textContent ?? null;
  expect(title()).toBe("Agents");
  expect(visibleOwner()).toBeNull();
  expect(actions()).toBeNull();
  const first = runtime.router.navigate("model-providers", runtime.context);
  expect(owner.routeState.routeId).toBe("agents");
  await waitForSolid(() => expect(title()).toBe("Loading Models…"));
  expect(actions()).toBe("Agents actions");
  expect(visibleOwner()).toBe("Agents actions");
  expect(slot.getAttribute("role")).toBe("group");
  expect(currentSettingsRows(owner.element)).toEqual(["Models"]);
  const second = runtime.router.navigate("about", runtime.context);
  await waitForSolid(() => expect(title()).toBe("Loading About…"));
  models.resolve();
  await first;
  expect(title()).toBe("Loading About…");
  expect(query(".topnav-shell__page-actions")).toBe(slot);
  expect(actions()).toBe("Agents actions");
  expect(visibleOwner()).toBe("Agents actions");
  expect(currentSettingsRows(owner.element)).toEqual(["About"]);
  expect(owner.routeState.routeId).toBe("agents");
  about.resolve();
  await second;
  await waitForSolid(() => expect(title()).toBe("About"));
  expect(actions()).toBeNull();
  expect(visibleOwner()).toBeNull();
  expect(owner.routeState.routeId).toBe("about");
  await runtime.router.navigate("agents", runtime.context);
  await waitForSolid(() => expect(title()).toBe("Agents"));
});

it.each([true, false])(
  "replaces the Settings plugin selection through a failed Logs load (phone=%s)",
  async (phone) => {
    if (phone) {
      mockPhone();
    }
    const { owner, runtime, gateway, query } = await mountShell();
    owner.connect();
    const tab = {
      pluginId: "fixture",
      id: "apps",
      label: "Connected apps",
      placement: "settings" as const,
    };
    gateway()({ hello: { ...GATEWAY_STORE_TEST_HELLO, controlUiTabs: [tab] } });
    await runtime.router.navigate("plugin", runtime.context, undefined, {
      pathname: pathForRoute("plugin"),
      search: "?plugin=fixture&id=apps",
      hash: "",
    });
    await waitForSolid(() =>
      expect(currentSettingsRows(owner.element)).toEqual(["Connected apps"]),
    );
    const logs = holdPage(runtime, "logs");
    const navigation = runtime.router.navigate("logs", runtime.context);
    await waitForSolid(() => expect(currentSettingsRows(owner.element)).toEqual(["Logs"]));
    const title = () => query(".topbar-page-title")?.firstChild?.textContent;
    expect(title()).toBe(phone ? "Loading Logs…" : undefined);
    if (phone) {
      expect(query(".topnav-shell__page-actions")?.getAttribute("aria-label")).toBe(
        "Connected apps actions",
      );
    }
    logs.reject(new Error("Logs unavailable"));
    await expect(navigation).rejects.toThrow("Logs unavailable");
    expect(owner.routeState.routeFailed).toBe(true);
    await waitForSolid(() => expect(title()).toBe(phone ? "Logs" : undefined));
    expect(query(".topnav-shell__page-actions")?.hasAttribute("aria-label")).toBeFalsy();
    expect(currentSettingsRows(owner.element)).toEqual(["Logs"]);
  },
);

it.each([
  { id: "missing", workboard: false },
  { id: "board", workboard: true },
])("resolves plugin layout for $id without selecting Settings", async ({ id, workboard }) => {
  const { owner, gateway } = await mountShell();
  owner.connect();
  gateway()({
    hello: {
      ...GATEWAY_STORE_TEST_HELLO,
      controlUiTabs: [
        { pluginId: "fixture", id: "board", label: "Board", placement: "route:workboard" },
      ],
    },
  });
  owner.routeState = {
    routeId: "plugin",
    location: { pathname: pathForRoute("plugin"), search: `?plugin=fixture&id=${id}`, hash: "" },
  };
  expect(readShellView(owner)).toMatchObject({
    workboardLayout: workboard,
    settingsTakeover: false,
  });
});

it("preserves a pending chat selection while a cold Settings page loads", async () => {
  const { owner, runtime } = await mountShell();
  owner.connect();
  const { gateway } = runtime.context;
  gateway.setSessionKey("agent:main:chat:first");
  await runtime.router.navigate("chat", runtime.context, undefined, {
    pathname: "/chat/main/chat/first",
    search: "",
    hash: "",
  });
  expect(owner.routeState.committedSessionKey).toBe("agent:main:chat:first");
  const about = holdPage(runtime, "about");
  selectApplicationSession({
    selection: runtime.context.agentSelection,
    gateway,
    sessionKey: "agent:research:second",
  });
  const navigation = runtime.router.navigate("about", runtime.context);
  expect(runtime.context.agentSelection.state.selectedId).toBe("research");
  expect(gateway.snapshot.sessionKey).toBe("agent:research:second");
  expect(readShellView(owner).activeRoute).toBe("chat");
  expect(readShellView(owner).pageActionsLabel).toBeUndefined();
  expect(readShellView(owner).pageTitle).not.toContain("About");
  about.resolve();
  await navigation;
});

it("floats the phone header on pages, with chat's notice carrying connection state", async () => {
  mockPhone();
  const { owner, gateway, query, settle } = await mountShell();
  owner.routeState = { routeId: "sessions" };
  await vi.dynamicImportSettled();
  await settle(true);
  expect(query(".shell--floating-header")).not.toBeNull();
  expect(query(".topbar-page-title")?.textContent).toBe("Sessions");
  expect(query(".topbar-brand")).toBeNull();

  gateway()({ phase: "offline", offlineStable: true, lastError: "Gateway unavailable" });
  await settle(true);
  expect(query(".topbar .mobile-header__retry")).not.toBeNull();
  expect(query(".mobile-connection-status")).toBeNull();
  expect(query(".topbar .gateway-status-dot")).toBeNull();

  owner.routeState = { routeId: "chat" };
  await settle(true);
  expect(query(".shell--floating-header")).toBeNull();
});

it("clears navigation resize feedback when the drag ends or its divider disconnects", async () => {
  const { query } = await mountShell();
  const shell = query(".shell")!;
  const divider = query<HTMLElementTagNameMap["resizable-divider"]>(".sidebar-resizer")!;
  divider.measureSize = () => 1000;
  await divider.updateComplete;
  expect(divider.getAttribute("aria-label")).toBe("Resize sidebar");
  expect(divider.hasAttribute("title")).toBe(false);
  const start = () =>
    divider.dispatchEvent(
      new PointerEvent("pointerdown", { button: 0, pointerId: 7, bubbles: true }),
    );

  start();
  flush();
  expect(shell.classList.contains("shell--nav-resizing")).toBe(true);
  window.dispatchEvent(new Event("blur"));
  flush();
  expect(shell.classList.contains("shell--nav-resizing")).toBe(false);

  start();
  flush();
  expect(shell.classList.contains("shell--nav-resizing")).toBe(true);
  divider.remove();
  await Promise.resolve();
  flush();
  expect(shell.classList.contains("shell--nav-resizing")).toBe(false);
  window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 7 }));
  flush();
  expect(shell.classList.contains("shell--nav-resizing")).toBe(false);
});

it.each([false, true])(
  "keeps the focused gateway retry across avatar flag and mobile header updates (mobile %s)",
  async (mobile) => {
    mockMobile(() => mobile);
    const { owner, runtime, gateway, query, settle: settleShell } = await mountShell();
    runtime.context.navigation.update({ navCollapsed: true });
    owner.routeState = { routeId: "sessions" };
    await vi.dynamicImportSettled();
    const presentation = () =>
      query(mobile ? ".mobile-connection-status" : ".sidebar-connection-flag")!;
    const settle = () => settleShell(true);
    const disconnected = {
      phase: "offline" as const,
      offlineStable: true,
      lastError: "Gateway unavailable",
    };
    const publish = gateway();
    publish(disconnected);
    await settle();

    const retry = presentation().querySelector<HTMLButtonElement>("button")!;
    expect(retry.getAttribute("aria-label")).toBe("Disconnected — Retry now");
    retry.focus();
    expect(document.activeElement).toBe(retry);

    publish({
      ...disconnected,
      lastError: "Connection refused?token=chip-secret",
    });
    await settle();

    expect(presentation().querySelector("button")).toBe(retry);
    expect(document.activeElement).toBe(retry);
    const tooltip =
      presentation().querySelector<HTMLElementTagNameMap["openclaw-tooltip"]>("openclaw-tooltip");
    expect(tooltip?.content).toBe("Connection refused?[redacted-credential]");

    let queuedCount = 2;
    owner.outboxStoreRuntime = {
      read: () => ({
        total: queuedCount,
        sessions: [],
        attentionCountForSession: () => 0,
        hasSessionDraft: () => false,
        retainSessions: () => undefined,
      }),
      subscribe: () => () => {},
      invalidate: () => {},
    };
    publish({ ...disconnected, deferredIntentCount: 1 });
    await settle();
    expect(presentation().querySelector("button")).toBe(retry);
    expect(retry.getAttribute("aria-label")).toBe("Disconnected · 3 queued — Retry now");
    expect(query(".shell > .sr-only[role=status]")?.textContent).toBe("Disconnected · 3 queued");
    expect(document.activeElement).toBe(retry);
    queuedCount = 1;
    await settle();
    expect(presentation().querySelector("button")).toBe(retry);
    expect(retry.getAttribute("aria-label")).toBe("Disconnected · 2 queued — Retry now");
    queuedCount = 0;
    await settle();
    expect(retry.getAttribute("aria-label")).toBe("Disconnected · 1 queued — Retry now");

    publish({ ...disconnected, phase: "connecting" });
    await settle();
    expect(presentation().textContent).toContain("Connecting");
    expect(presentation().querySelector("button")).toBeNull();
  },
);

it("keeps one connection announcement through outage and recovery with the mobile drawer closed", async () => {
  mockMobile(() => true);
  const { owner, gateway, query, refresh } = await mountShell();
  owner.routeState = { routeId: "sessions" };
  const connected = { phase: "connected" as const, offlineStable: false };
  const publish = gateway();
  publish(connected);
  refresh();

  const announcement = query(".shell > .sr-only[role=status]")!;
  expect(announcement).not.toBeNull();
  expect(announcement.textContent).toBe("Connected");
  expect(announcement.getAttribute("aria-live")).toBe("polite");
  expect(announcement.getAttribute("aria-atomic")).toBe("true");
  expect(query(".shell-nav")?.hasAttribute("inert")).toBe(true);
  expect(announcement.closest("[inert]")).toBeNull();

  publish({ ...connected, phase: "offline", offlineStable: true });
  refresh();
  expect(query(".shell > .sr-only[role=status]")).toBe(announcement);
  expect(announcement.textContent).toBe("Disconnected");
  await query<SolidBridgeElement<object>>("openclaw-app-topbar")!.updateComplete;
  const line = query(".mobile-connection-status")!;
  expect(line.textContent).toContain("Disconnected");
  expect(line.querySelector("[role=status], [aria-live]")).toBeNull();

  publish(connected);
  refresh();
  expect(query(".shell > .sr-only[role=status]")).toBe(announcement);
  expect(announcement.textContent).toBe("Connected");
  await query<SolidBridgeElement<object>>("openclaw-app-topbar")!.updateComplete;
  expect(query(".mobile-connection-status")).toBeNull();
});

it("keeps status in navigation across web layouts without replacing the content frame", async () => {
  let mobile = false;
  mockMobile(() => mobile);
  const { owner, runtime, gateway, query, refresh } = await mountShell();
  await vi.dynamicImportSettled();
  const publish = gateway();
  const content = query("main.content");
  const footer = () =>
    query(".sidebar-shell__connection .gateway-status, .sidebar-shell__footer .gateway-status");
  for (const phase of ["connecting", "starting", "connected", "offline"] as const) {
    publish({ phase, offlineStable: false });
    refresh();
    await owner.navigationSidebar.updateComplete;
    expect(footer(), phase).toBeNull();
  }
  publish({ phase: "reconnecting", offlineStable: true });
  for (const layout of [
    { mobile: false, collapsed: false, drawer: false, routeId: "chat" },
    { mobile: false, collapsed: true, drawer: false, routeId: "chat" },
    { mobile: false, collapsed: false, drawer: false, routeId: "appearance" },
    { mobile: true, collapsed: false, drawer: false, routeId: "sessions" },
    { mobile: true, collapsed: false, drawer: true, routeId: "chat" },
    { mobile: true, collapsed: false, drawer: true, routeId: "appearance" },
  ] as const) {
    mobile = layout.mobile;
    runtime.context.navigation.update({ navCollapsed: layout.collapsed });
    owner.navDrawerOpen = layout.drawer;
    owner.routeState = { routeId: layout.routeId };
    refresh();
    await vi.dynamicImportSettled();
    await owner.navigationSidebar.updateComplete;
    flush();
    expect(footer()?.textContent, JSON.stringify(layout)).toContain("Reconnecting");
    expect(query(".mobile-connection-status") !== null).toBe(layout.mobile && !layout.drawer);
    expect(footer()?.querySelector("[role=status], [aria-live]")).toBeNull();
    expect(query("main.content")).toBe(content);
  }

  vi.stubGlobal("__OPENCLAW_NATIVE_EMBED__", { platform: "ios", formFactor: "phone" });
  refresh();
  expect(footer()).toBeNull();
  expect(query(".mobile-connection-status, .sidebar-connection-flag")).toBeNull();
});

it("keeps connection retry in the minimal footer when the Settings renderer is unavailable", async () => {
  const { owner, runtime, gateway, view, query, refresh } = await mountShell();
  const renderer = vi.spyOn(settingsSidebar, "ShellSettingsSidebar").mockImplementation(() => {
    throw new Error("Settings chunk unavailable");
  });
  onTestFinished(() => renderer.mockRestore());
  gateway()({ phase: "offline", offlineStable: true });
  const connect = vi.spyOn(runtime.context.gateway, "connect").mockImplementation(() => undefined);
  owner.routeState = { routeId: "appearance" };
  refresh();
  await vi.dynamicImportSettled();
  flush();

  expect(query(".shell--settings")).not.toBeNull();
  const footer = query(".settings-sidebar > .settings-sidebar__footer");
  expect(footer?.textContent).toContain("Disconnected");
  const retry = view.getByRole("button", { name: "Disconnected — Retry now" });
  expect(footer?.contains(retry)).toBe(true);
  expect(retry.closest("[inert], [hidden]")).toBeNull();
  retry.focus();
  expect(document.activeElement).toBe(retry);
  retry.click();
  expect(connect).toHaveBeenCalledOnce();
});

it("briefly reveals collapsed status transitions without reserving footer space", async () => {
  vi.stubGlobal("innerWidth", 1280);
  const { owner, runtime, gateway, query, settle } = await mountShell();
  await vi.dynamicImportSettled();
  await owner.navigationSidebar.updateComplete;
  vi.useFakeTimers();
  const connected = { phase: "connected" as const, offlineStable: false };
  const publish = gateway();
  publish(connected);
  runtime.context.navigation.update({ navCollapsed: true });
  const flag = () => query(".sidebar-connection-flag");
  const footer = () => query(".sidebar-shell__footer .gateway-status");
  await settle();
  const anchor = query<HTMLElement>(".sidebar-identity-anchor")!;
  const card = query<HTMLButtonElement>(".sidebar-identity-card")!;
  anchor.dispatchEvent(new Event("pointerenter"));
  card.focus();
  await settle();
  expect(flag()?.hasAttribute("data-open")).toBe(false);
  expect(card.title).toBe("");
  expect(card.getAttribute("aria-label")).toContain("Connected");
  anchor.dispatchEvent(new Event("pointerleave"));
  card.blur();
  expect(footer()).toBeNull();
  publish({ ...connected, phase: "offline", offlineStable: true });
  await settle();
  expect(flag()?.hasAttribute("data-open")).toBe(true);
  expect(flag()?.textContent).toContain("Disconnected");
  vi.advanceTimersByTime(3_000);
  publish({
    ...connected,
    phase: "offline",
    offlineStable: true,
    lastError: "Still unavailable",
  });
  await settle();
  vi.advanceTimersByTime(1_000);
  await settle();
  expect(flag()?.hasAttribute("data-open")).toBe(false);
  publish({ ...connected, phase: "reconnecting", offlineStable: true });
  await settle();
  expect(flag()?.hasAttribute("data-open")).toBe(true);
  expect(flag()?.textContent).toContain("Reconnecting");
  anchor.dispatchEvent(new Event("pointerenter"));
  publish(connected);
  await settle();
  expect(flag()?.hasAttribute("data-open")).toBe(true);
  expect(footer()).toBeNull();
  vi.advanceTimersByTime(2_000);
  await settle();
  expect(footer()).toBeNull();
  expect(flag()?.hasAttribute("data-open")).toBe(true);
  vi.advanceTimersByTime(2_000);
  await settle();
  expect(flag()?.hasAttribute("data-open")).toBe(false);
});

it("checks writing-surface clearance only when the avatar flag would open", async () => {
  const { owner, runtime, gateway, query, settle } = await mountShell();
  await vi.dynamicImportSettled();
  const publish = gateway();
  publish({ phase: "connected" });
  runtime.context.navigation.update({ navCollapsed: true });
  await settle();
  const anchor = query<HTMLElement>(".sidebar-identity-anchor")!;
  const card = anchor.querySelector<HTMLButtonElement>(".sidebar-identity-card")!;
  const flag = anchor.querySelector<HTMLElement>(".sidebar-connection-flag")!;
  const measure = vi
    .spyOn(anchor, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(8, 764, 36, 36));
  vi.spyOn(flag, "getBoundingClientRect").mockReturnValue(new DOMRect(36, 756, 240, 44));
  const footer = document.createElement("div");
  footer.className = "chat-footer";
  const composer = document.createElement("div");
  composer.className = "agent-chat__composer-shell";
  let visible = true;
  composer.checkVisibility = () => visible;
  let bounds = new DOMRect(60, 760, 600, 80);
  vi.spyOn(composer, "getBoundingClientRect").mockImplementation(() => bounds);
  footer.append(composer);
  query("main.content")!.append(footer);
  owner.shellLayout.registerFooterControlSurface(composer);
  vi.useFakeTimers();
  publish({ phase: "offline", offlineStable: true });
  await settle();
  expect(flag.hasAttribute("data-open")).toBe(false);
  expect(card.title).toBe("Disconnected");
  expect(card.getAttribute("aria-label")).toBe("Identity and app menu for Owner: Disconnected");
  expect(measure).toHaveBeenCalledOnce();
  publish({
    phase: "offline",
    offlineStable: true,
    lastError: "Still offline",
  });
  await settle();
  expect(measure).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(4_000);
  await settle();

  anchor.dispatchEvent(new Event("pointerenter"));
  flush();
  expect(flag.hasAttribute("data-open")).toBe(false);
  expect(card.title).toBe("Disconnected");
  anchor.dispatchEvent(new Event("pointerleave"));
  flush();
  visible = false;
  anchor.dispatchEvent(new Event("pointerenter"));
  flush();
  expect(flag.hasAttribute("data-open")).toBe(true);
  expect(card.title).toBe("");
  expect(card.getAttribute("aria-label")).toContain("Disconnected");
  anchor.dispatchEvent(new Event("pointerleave"));
  flush();
  visible = true;
  bounds = new DOMRect(500, 760, 600, 80);
  card.focus();
  flush();
  expect(flag.hasAttribute("data-open")).toBe(true);
  const reads = measure.mock.calls.length;
  bounds = new DOMRect(60, 760, 600, 80);
  await settle();
  expect(measure).toHaveBeenCalledTimes(reads);
  card.blur();
  flush();
  card.focus();
  flush();
  expect(flag.hasAttribute("data-open")).toBe(false);
  expect(card.title).toBe("Disconnected");
});

it("restores the delegated shell after a pending update and can select another workspace", async () => {
  const { owner, runtime, view, query, refresh, route } = await mountShell();
  const shell = query(".shell");
  const sidebar = query("openclaw-app-sidebar");
  const expectShell = () => {
    expect(query(".shell")).toBe(shell);
    expect(query("openclaw-app-sidebar")).toBe(sidebar);
  };
  const expectBuiltIn = () => {
    expect(query("openclaw-plugin-view")).toBeNull();
    expectShell();
  };
  const delegatedWorkspace = async () => {
    const plugin = query<HTMLElementTagNameMap["openclaw-plugin-view"]>("openclaw-plugin-view");
    expect(plugin).not.toBeNull();
    await settleLitElement(plugin!);
    return plugin!;
  };
  const selectWorkspace = (value?: ControlUiRegistration<ControlUiReplacement>) => {
    selected.mockImplementation((surface) => (surface === "workspace" ? value : undefined));
    runtime.context.plugins.selectReplacement("workspace", null);
    refresh();
  };
  const abort = new AbortController();
  const host = createInertViewHost(abort.signal);
  const replacement: ControlUiRegistration<ControlUiReplacement> = {
    key: "fixture/workspace",
    pluginId: "fixture",
    signal: abort.signal,
    host,
    value: {
      id: "workspace",
      label: "Workspace fixture",
      surface: "workspace",
      mount(container, context) {
        container.dataset.delegatedWorkspace = "";
        return { dispose: context.mountDefault(container) };
      },
    },
  };
  const selected = vi.spyOn(runtime.context.plugins, "selectedReplacement");
  selected.mockReturnValue(undefined);
  runtime.context.plugins.selectReplacement("workspace", null);
  route("plugins");
  selectWorkspace(replacement);
  expectBuiltIn();

  route("dashboard");
  let plugin = await delegatedWorkspace();
  const target = query("[data-delegated-workspace]");
  expect(target?.querySelector(".shell")).toBe(shell);
  expect(target?.querySelector("openclaw-app-sidebar")).toBe(sidebar);

  plugin.props = { sessionKey: "agent:main:updated", routeId: "dashboard" };
  selectWorkspace();
  expectBuiltIn();
  await settleLitElement(plugin);
  expectShell();
  expect(shell?.isConnected).toBe(true);

  selectWorkspace(replacement);
  plugin = await delegatedWorkspace();
  expect(plugin.querySelector(".shell")).toBe(shell);

  plugin.props = { sessionKey: "agent:main:updated", routeId: "dashboard" };
  route("plugins");
  expectBuiltIn();

  await settleLitElement(plugin);
  expectShell();
  expect(shell?.isConnected).toBe(true);

  selectWorkspace();
  route("dashboard");
  expectBuiltIn();

  const customWorkspace: ControlUiRegistration<ControlUiReplacement> = {
    ...replacement,
    key: "fixture/custom-workspace",
    value: {
      id: "custom-workspace",
      label: "Custom workspace",
      surface: "workspace",
      mount(container) {
        const heading = document.createElement("h1");
        heading.textContent = "Custom workspace";
        container.append(heading);
      },
    },
  };
  route("plugins");
  selectWorkspace(customWorkspace);
  expect(query("openclaw-plugin-view")).toBeNull();
  expect(query(".shell")).toBe(shell);

  route("dashboard");
  const customPlugin = await delegatedWorkspace();
  expect(view.getByRole("heading", { name: "Custom workspace" })).toBeTruthy();

  route("plugins");
  await settleLitElement(customPlugin);
  expectBuiltIn();

  for (const [routeId, search] of [
    ["model-providers", "?firstRun=1"],
    ["model-providers", "?firstRun=explicit"],
    ["custodian", "?onboarding=true"],
  ] as const) {
    owner.routeState = {
      routeId,
      location: { pathname: pathForRoute(routeId), search, hash: "" },
    };
    refresh();
    expect(query("openclaw-plugin-view")).toBeNull();
    expect(query(".shell")).toBe(shell);
    route(routeId);
    await delegatedWorkspace();
    expect(view.getByRole("heading", { name: "Custom workspace" })).toBeTruthy();
  }

  selectWorkspace();
  route("dashboard");
  expectShell();
  expect(shell?.isConnected).toBe(true);
});

it("does not discover a fallback Home while the route shows a session recovery notice", async () => {
  const { owner } = await mountShell();
  owner.activeSessionKey = "agent:main:main";
  owner.routeState = { routeId: "chat" };
  expect(readShellView(owner).workbenchRoute).toBe(true);
  owner.routeState = { routeId: "chat", renderedSessionKey: null };
  expect(readShellView(owner).workbenchRoute).toBe(false);
  expect(readShellView(owner).sidebarProperties.sessionKey).toBe("");
  owner.routeState = { routeId: "chat", renderedSessionKey: "agent:main:peer" };
  expect(readShellView(owner).sidebarProperties.sessionKey).toBe("agent:main:peer");
});

it("fits a restored Browser before its lazy mount without overriding manual navigation", async () => {
  mockMobile(() => false);
  vi.stubGlobal("innerWidth", 1280);
  const { owner } = await mountShell();
  owner.routeState = { routeId: "new-session" };
  const key = "openclaw.browser.panel.v1";
  localStorage.setItem(key, JSON.stringify({ open: true, dock: "right", width: 1024 }));
  onTestFinished(() => localStorage.removeItem(key));
  vi.stubGlobal("webkit", { messageHandlers: { openclawBrowser: { postMessage: vi.fn() } } });
  expect(readShellView(owner)).toMatchObject({ browserRestoreWidth: 1024, navCollapsed: true });
  owner.navigationAutoCollapse = { collapsed: false, userOpened: true };
  expect(readShellView(owner).navCollapsed).toBe(false);
  owner.routeState = { routeId: "chat" };
  expect(readShellView(owner).browserRestoreWidth).toBe(0);
  owner.routeState = { routeId: "new-session" };
  owner.finishBrowserRestore();
  expect(readShellView(owner).browserRestoreWidth).toBe(0);
});

it.each([
  ["assistant", 600],
  ["terminal", 598],
] as const)(
  "fits expanded navigation around %s before the restored Browser mounts",
  async (prefix, width) => {
    mockMobile(() => false);
    vi.stubGlobal("innerWidth", 1540);
    const key = "openclaw.browser.panel.v1";
    localStorage.setItem(key, JSON.stringify({ open: true, dock: "right", width }));
    onTestFinished(() => localStorage.removeItem(key));
    const { owner } = await mountShell();
    owner.routeState = { routeId: "new-session" };
    vi.stubGlobal("webkit", { messageHandlers: { openclawBrowser: { postMessage: vi.fn() } } });
    const peer = {
      prefix,
      minimum: prefix === "assistant" ? 360 : 320,
      preferred: 400,
      limit: Infinity,
      update: vi.fn(),
    };
    onTestFinished(() => reserveRightDock(peer, false));
    expect(readShellView(owner)).toMatchObject({ browserRestoreWidth: width, navCollapsed: false });
    reserveRightDock(peer, true);
    expect(readShellView(owner).navCollapsed).toBe(true);
    owner.navigationAutoCollapse = { collapsed: false, userOpened: true };
    expect(readShellView(owner).navCollapsed).toBe(false);
    owner.navigationAutoCollapse = { collapsed: true, userOpened: false };
    expect(readShellView(owner).navCollapsed).toBe(true);
    reserveRightDock(peer, false);
    expect(readShellView(owner).navCollapsed).toBe(width === 600);
  },
);

it("refits a pending Browser from the saved preference after widening before mount", async () => {
  mockMobile(() => false);
  vi.stubGlobal("innerWidth", 400);
  const key = "openclaw.browser.panel.v1";
  localStorage.setItem(key, JSON.stringify({ open: true, dock: "right", width: 1230 }));
  onTestFinished(() => localStorage.removeItem(key));
  const { owner } = await mountShell();
  owner.routeState = { routeId: "new-session" };
  vi.stubGlobal("webkit", { messageHandlers: { openclawBrowser: { postMessage: vi.fn() } } });
  expect(readShellView(owner).browserRestoreWidth).toBe(380);
  vi.stubGlobal("innerWidth", 1540);
  expect(readShellView(owner).browserRestoreWidth).toBe(1230);
});

it.each([
  { open: false, dock: "right", expected: 0 },
  { open: true, dock: "bottom", expected: 0 },
  { open: true, dock: "right", expected: 560 },
])(
  "uses the current Browser preference on leaving Chat ($open, $dock)",
  async ({ open, dock, expected }) => {
    mockMobile(() => false);
    vi.stubGlobal("innerWidth", 1540);
    const key = "openclaw.browser.panel.v1";
    localStorage.setItem(key, JSON.stringify({ open: true, dock: "right", width: 1230 }));
    onTestFinished(() => localStorage.removeItem(key));
    const { owner } = await mountShell();
    vi.stubGlobal("webkit", { messageHandlers: { openclawBrowser: { postMessage: vi.fn() } } });
    expect(readShellView(owner).browserRestoreWidth).toBe(0);
    localStorage.setItem(key, JSON.stringify({ open, dock, width: 560 }));
    owner.routeState = { routeId: "new-session" };
    expect(readShellView(owner).browserRestoreWidth).toBe(expected);
    owner.afterCommit();
    expect(owner.isShellComponentRequested("browser")).toBe(open);
    localStorage.setItem(key, JSON.stringify({ open: true, dock: "right", width: 780 }));
    expect(readShellView(owner).browserRestoreWidth).toBe(expected);
  },
);

it("releases auto-collapse on entry to Chat only when no right dock stays", async () => {
  mockMobile(() => false);
  vi.stubGlobal("innerWidth", 1280);
  const { owner } = await mountShell();
  const browser = {
    prefix: "browser",
    minimum: 380,
    preferred: 1230,
    limit: Infinity,
    update: vi.fn(),
  };
  const terminal = { ...browser, prefix: "terminal", preferred: 520 };
  onTestFinished(() => {
    reserveRightDock(terminal, false);
    reserveRightDock(browser, false);
  });
  reserveRightDock(browser, true);
  owner.navigationAutoCollapse = { collapsed: true, userOpened: false };
  owner.routeState = { routeId: "new-session" };
  expect(readShellView(owner).navCollapsed).toBe(true);
  owner.routeState = { routeId: "chat" };
  expect(readShellView(owner).navCollapsed).toBe(false);
  reserveRightDock(terminal, true);
  expect(readShellView(owner).navCollapsed).toBe(true);
});

it("reserves Browser on a new shell while reconnecting a previously ready Gateway", async () => {
  vi.stubGlobal("innerWidth", 1540);
  const { owner, gateway } = await mountShell();
  const publish = gateway();
  publish({ phase: "connected" });
  expect(readShellView(owner).presentationScope.readyOnce).toBe(true);
  owner.routeState = { routeId: "new-session" };
  const key = "openclaw.browser.panel.v1";
  localStorage.setItem(key, JSON.stringify({ open: true, dock: "right", width: 1230 }));
  onTestFinished(() => localStorage.removeItem(key));
  publish({ phase: "connecting", offlineStable: false });
  expect(readShellView(owner).browserRestoreWidth).toBe(1230);
  publish({ phase: "offline", offlineStable: true });
  expect(readShellView(owner).browserRestoreWidth).toBe(0);
});
