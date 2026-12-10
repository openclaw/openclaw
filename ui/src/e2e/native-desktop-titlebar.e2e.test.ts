import { readFileSync } from "node:fs";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import {
  controlUiSessionUrl,
  installMockGateway,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import { openChatDetails } from "./chat-details.test-support.ts";
import {
  dockChatSidePanel,
  focusChatSidePanel,
  openChatSidePanelType,
} from "./chat-side-panel.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { installNativeWebChrome } from "./native-nav.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Native desktop titlebar E2E" });
const namedButton = (scope: Page | Locator, name: string) =>
  scope.getByRole("button", { name, exact: true });
const attribute = (locator: Locator, name: string) => expect.poll(() => locator.getAttribute(name));
const nativeHistory = (page: Page) =>
  page.evaluate(() => Reflect.get(window, "__OPENCLAW_NATIVE_HISTORY__"));

async function drag(page: Page, x: number, y: number) {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 20, y);
  await page.mouse.up();
}

function installChat(page: Page, content: string) {
  return installMockGateway(page, {
    featureMethods: [
      "chat.metadata",
      "chat.startup",
      "sessions.companion.state",
      "sessions.create",
    ],
    historyMessages: [{ role: "assistant", content }],
  });
}

async function installWindowChrome(page: Page, platform: "linux" | "windows" | "macos") {
  const chromeScript = readFileSync(
    new URL("../../../apps/linux/ui/window-chrome.js", import.meta.url),
    "utf8",
  );
  const chromeCss = readFileSync(
    new URL("../../../apps/linux/ui/window-chrome.css", import.meta.url),
    "utf8",
  );
  await page.addInitScript(() => {
    const actions: string[] = [];
    let maximized = false;
    Object.assign(window, {
      openclawWindowActions: actions,
      __TAURI_INTERNALS__: {
        invoke: async (command: string, params: { action: string }) => {
          if (command === "window_chrome_drag") {
            actions.push("drag");
            return null;
          }
          actions.push(params.action);
          const state = { maximized, fullscreen: false, focused: true };
          if (params.action === "toggle-maximize") {
            maximized = !maximized;
            queueMicrotask(() =>
              window.dispatchEvent(
                new CustomEvent("openclaw:window-state", { detail: { ...state, maximized } }),
              ),
            );
          }
          return {
            ...state,
            ...(params.action === "state"
              ? { history: { canGoBack: false, canGoForward: false } }
              : {}),
          };
        },
      },
    });
  });
  await page.addInitScript({
    content: `(${chromeScript})(${JSON.stringify({ platform, origin: new URL(suite.server.baseUrl).origin, css: chromeCss, waitForDashboard: true })})`,
  });
  return () => page.evaluate(() => Reflect.get(window, "openclawWindowActions") as string[]);
}

async function keepsLegacyFrame(page: Page, platform: "linux" | "windows" | "macos") {
  const actions = await installWindowChrome(page, platform);
  await page.route("**/legacy-dashboard", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>Legacy dashboard</title><main><button>Settings</button></main>",
    }),
  );
  await page.goto(`${suite.server.baseUrl}legacy-dashboard`);
  await expect.poll(actions).toEqual(["native-frame"]);
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("openclaw:window-state", {
        detail: { focused: false, maximized: true, fullscreen: true },
      }),
    );
    window.dispatchEvent(new Event("openclaw:window-history-changed"));
    window.dispatchEvent(new Event("openclaw:native-browser-ready"));
  });
  expect(await actions()).toEqual(["native-frame"]);
  expect(
    await page.evaluate(() => ({
      chromeEnabled: Reflect.get(window, "__OPENCLAW_NATIVE_WEB_CHROME__"),
      history: Reflect.get(window, "__OPENCLAW_NATIVE_HISTORY__"),
      adapter: Reflect.get(window, "__OPENCLAW_WINDOW_HANDLERS__"),
      rootClasses: document.documentElement.className,
      controls: document.querySelectorAll(".openclaw-window-controls, .openclaw-window-drag-edge")
        .length,
    })),
  ).toEqual({
    chromeEnabled: undefined,
    history: undefined,
    adapter: undefined,
    rootClasses: "",
    controls: 0,
  });
  await namedButton(page, "Settings").click({ trial: true });
}

async function keepsWindowControlsClear(page: Page, platform: "linux" | "windows", width: number) {
  const actions = await installWindowChrome(page, platform);
  await installChat(page, "Titlebar selection regression.");
  await page.goto(suite.server.baseUrl);
  await page.locator(".chat-pane__header").waitFor();
  const toolbar = page.locator(".macos-titlebar-controls");
  await toolbar.waitFor();
  const assertChromeClear = async () => {
    // Closing native popovers retain light-DOM buttons outside the toolbar's hit targets.
    const controls = page.locator(
      ":is(.chat-pane__header, [data-region-header='side'], .sidebar-rail, .sidebar-session-toolbar, .settings-sidebar__header, .content-header, .new-session-page__incognito-rail) button:visible:not([role='menu'] button):not([popover] button)",
    );
    expect(await controls.count()).toBeGreaterThan(0);
    // Wait for sidebar transitions before testing hit targets.
    await expect
      .poll(() =>
        controls.evaluateAll((buttons, viewportWidth) => {
          const titlebar = document
            .querySelector(".macos-titlebar-controls")!
            .getBoundingClientRect();
          return buttons.flatMap((button) => {
            const box = button.getBoundingClientRect();
            return box.y < 52 &&
              (box.right > viewportWidth - 138 ||
                (box.x < titlebar.right && box.right > titlebar.left))
              ? [
                  {
                    label: button.getAttribute("aria-label") ?? button.textContent?.trim(),
                    bounds: box.toJSON(),
                    titlebar: titlebar.toJSON(),
                  },
                ]
              : [];
          });
        }, width),
      )
      .toEqual([]);
    for (const control of await controls.all()) {
      if (await control.isEnabled()) {
        // Resting on a closed rail item opens its floating section peek, which stays open while
        // the pointer is inside the sidebar. Start each trial click outside it so a slow click
        // on a rail item cannot leave that peek covering the next header control.
        await page.mouse.move(width - 1, 899);
        await control.click({ trial: true });
      }
    }
  };
  await namedButton(page, "Minimize window").click();
  await namedButton(page, "Close window").click();
  expect(await actions()).toEqual(["ready", "minimize", "close"]);
  expect(await nativeHistory(page)).toBeUndefined();
  await page.evaluate(() => window.dispatchEvent(new Event("openclaw:native-browser-ready")));
  await expect.poll(actions).toEqual(["ready", "minimize", "close", "ready", "state"]);
  expect(await nativeHistory(page)).toEqual({ canGoBack: false, canGoForward: false });
  await assertChromeClear();
  const transcript = page
    .locator(".chat-thread")
    .getByText("Titlebar selection regression.", { exact: true });
  await transcript.waitFor();
  const beforeTextPress = await actions();
  // Scrolled transcript hits can have titlebar coordinates: exercise real bubbling.
  expect(
    await transcript.evaluate((element) =>
      element.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          composed: true,
          cancelable: true,
          button: 0,
          clientY: 26,
        }),
      ),
    ),
  ).toBe(true);
  expect(await actions()).toEqual(beforeTextPress);
  const header = page.locator(".chat-pane__header:visible").first();
  const dragPoint = await header.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    for (const y of [bounds.top + bounds.height / 2, bounds.top + 12, bounds.bottom - 8]) {
      for (let x = bounds.left + 12; x + 20 < bounds.right - 12; x += 8) {
        if (
          document.elementFromPoint(x, y) === element &&
          document.elementFromPoint(x + 20, y) === element
        ) {
          return { x, y };
        }
      }
    }
    throw new Error("Expected a blank session header area for the native drag gesture");
  });
  expect(
    await header.evaluate(
      (element, point) => document.elementFromPoint(point.x, point.y) === element,
      dragPoint,
    ),
  ).toBe(true);
  await drag(page, dragPoint.x, dragPoint.y);
  await expect
    .poll(async () => (await actions()).filter((action) => action === "drag"))
    .toHaveLength(1);
  await page.mouse.dblclick(dragPoint.x, dragPoint.y);
  const maximize = page.locator('.openclaw-window-controls [data-action="toggle-maximize"]');
  await attribute(maximize, "aria-label").toBe("Restore window");
  await maximize.click();
  await attribute(maximize, "aria-label").toBe("Maximize window");
  const beforeNavigation = await actions();
  await page.locator(".sidebar-session-toolbar__collapse").click();
  expect(await actions()).toEqual(beforeNavigation);
  await attribute(page.locator(".shell"), "class").toContain("shell--nav-collapsed");
  await assertChromeClear();
  await openChatSidePanelType(page, "Side chat");
  await assertChromeClear();
  // Narrow panes intentionally omit the dock selector.
  if (width > 900) {
    for (const dock of ["left", "bottom", "right"] as const) {
      await dockChatSidePanel(page, dock);
      await assertChromeClear();
    }
  }
  await focusChatSidePanel(page);
  await assertChromeClear();
  // New session lives in the Sessions panel header; open the panel when it is closed.
  const create = page.locator(".sidebar-session-toolbar .sidebar-new-session");
  if (!(await create.isVisible())) {
    await page.locator('[data-navigation-view="sessions"]').click();
  }
  await create.click();
  await page.locator(".new-session-page__message").waitFor();
  await assertChromeClear();
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent("openclaw:native-navigate", {
        detail: { path: "/settings/appearance" },
      }),
    ),
  );
  await page.locator(".settings-sidebar__back").waitFor();
  await assertChromeClear();
  const beforeSettingsDrag = (await actions()).filter((action) => action === "drag").length;
  for (const [selector, x] of [
    [".content", 50],
    [".settings-sidebar__header", 220],
  ] as const) {
    const bounds = await page.locator(selector).evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.left + element.clientLeft, y: rect.top + element.clientTop };
    });
    await drag(page, bounds.x + x, bounds.y + 26);
  }
  await expect
    .poll(async () => (await actions()).filter((action) => action === "drag"))
    .toHaveLength(beforeSettingsDrag + 2);
  await assertChromeClear();
  const beforeModal = (await actions()).length;
  await page.keyboard.press("ControlOrMeta+K");
  await page.locator(".cmd-palette-overlay").waitFor();
  await expect.poll(async () => (await actions()).slice(beforeModal)).toEqual(["native-frame"]);
  const caption = page.locator(".openclaw-window-controls");
  await expect.poll(() => caption.isVisible()).toBe(false);
  await page.keyboard.press("Escape");
  await expect
    .poll(async () => (await actions()).slice(beforeModal))
    .toEqual(["native-frame", "ready"]);
  await expect.poll(() => caption.isVisible()).toBe(true);
  await namedButton(caption, "Minimize window").click({ trial: true });
}

// Linux and Windows publish the same caption width, so one platform covers both.
// The dock opens at its 320px minimum so the title and actions share the narrowest header.
async function keepsHomeActionsClearOfCaption(page: Page) {
  await installWindowChrome(page, "linux");
  await page.addInitScript(() =>
    localStorage.setItem(
      "openclaw.custodian.panel.v1",
      JSON.stringify({ dock: "right", width: 320 }),
    ),
  );
  // Home opens the side dock from a conversation, and stays disabled until the
  // Gateway advertises chat history.
  const sessionKey = "agent:main:work";
  await installMockGateway(page, {
    sessionKey,
    sessions: [{ key: sessionKey, label: "Main", kind: "direct", updatedAt: Date.now() }],
    featureMethods: [
      "chat.metadata",
      "chat.startup",
      "chat.history",
      "chat.send",
      "sessions.companion.state",
      "sessions.create",
    ],
    historyMessages: [{ role: "assistant", content: "Home panel caption regression." }],
  });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
  await page.locator(".chat-pane__header").waitFor();
  await page.locator(".sidebar-footer-bar__home").click();
  const actions = page.locator(".assistant-panel--right .assistant-panel-actions button");
  const caption = page.locator(".openclaw-window-controls");
  await Promise.all([actions.first().waitFor(), caption.waitFor()]);
  const captionBox = (await caption.boundingBox())!;
  const titleRight = await page
    .locator(".assistant-panel--right .assistant-panel-title > *")
    .evaluateAll((items) => Math.max(...items.map((item) => item.getBoundingClientRect().right)));
  expect(titleRight).toBeLessThanOrEqual((await actions.first().boundingBox())!.x);
  for (const action of await actions.all()) {
    const box = (await action.boundingBox())!;
    const label = `${await action.getAttribute("aria-label")}`;
    expect(
      box.y >= captionBox.y + captionBox.height || box.x + box.width <= captionBox.x,
      label,
    ).toBe(true);
    // A trial click fails when a caption button receives the pointer instead.
    await action.click({ trial: true });
  }
}

async function alignsNativeHeaders(
  page: Page,
  host: "web" | "macos" | "tauri-linux" | "tauri-macos",
) {
  const native = host !== "web";
  const macNavigation = host === "macos";
  const macos = host === "macos" || host === "tauri-macos";
  if (host === "macos") {
    await installNativeWebChrome(page);
  }
  if (host.startsWith("tauri-")) {
    await installWindowChrome(page, macos ? "macos" : "linux");
  }
  await installChat(page, "Selectable transcript content.");
  await page.goto(`${suite.server.baseUrl}chat`);
  const row = page.locator(".sidebar-session-toolbar");
  const collapse = macNavigation
    ? page.locator(".macos-titlebar-controls__sidebar")
    : row.getByRole("button", { name: "Collapse sidebar" });
  await collapse.waitFor();
  expect(await collapse.getAttribute("aria-expanded")).toBe("true");
  // The header's only link is New session, beside Filter & sort and Collapse.
  expect(await row.locator("a").count()).toBe(1);
  expect(await row.getByRole("link", { name: "New session", exact: true }).count()).toBe(1);
  const geometry = await row.evaluate((element) => {
    const box = (selector: string) =>
      document.querySelector(selector)!.getBoundingClientRect().toJSON();
    return {
      row: element.getBoundingClientRect().toJSON(),
      title: element.firstElementChild!.getBoundingClientRect().toJSON(),
      agent: box(".sidebar-agent-card__main"),
      panelPadding: getComputedStyle(document.querySelector(".sidebar-shell")!).paddingTop,
    };
  });
  if (native && !macNavigation) {
    expect(geometry).toMatchObject({ row: { y: 0, height: 52 }, panelPadding: "0px" });
    expect(geometry.title.y + geometry.title.height / 2).toBeCloseTo(26, 1);
    expect(geometry.title.x).toBe(macos ? 92 : 68);
    expect(geometry.agent.y + geometry.agent.height / 2).toBe(macos ? 70 : 26);
    const history = page.locator(".macos-titlebar-controls");
    const [bar, content, title] = await Promise.all([
      history.boundingBox(),
      page.locator(".content").evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        return { x: bounds.left + element.clientLeft };
      }),
      page.locator(".chat-pane__crumbs").first().boundingBox(),
    ]);
    expect(bar!.x).toBe(content!.x + 12);
    expect(title!.x).toBeGreaterThanOrEqual(bar!.x + bar!.width + 8);
  }
  // Measure the Users panel on Activity before Sessions returns to the chat.
  await page.locator('[data-navigation-view="online"]').click();
  await waitForControlUiRoute(page, { routeId: "activity" });
  const header = page.locator(".sidebar-panel-header");
  const toggle = macNavigation
    ? page.locator(".macos-titlebar-controls__sidebar")
    : header.getByRole("button", { name: "Collapse sidebar" });
  await toggle.waitFor();
  const panelGeometry = await header.evaluate((element) => {
    const title = element.firstElementChild!.getBoundingClientRect();
    const collapseBounds = element
      .querySelector(".sidebar-session-toolbar__collapse")!
      .getBoundingClientRect();
    const headerBounds = element.getBoundingClientRect();
    return {
      x: title.x,
      y: headerBounds.y,
      height: headerBounds.height,
      center: title.y + title.height / 2,
      collapseCenter: collapseBounds.y + collapseBounds.height / 2,
      collapseRight: collapseBounds.right,
      right: headerBounds.right,
    };
  });
  expect(panelGeometry).toMatchObject({ y: geometry.row.y, height: geometry.row.height });
  expect(panelGeometry.center).toBeCloseTo(geometry.row.y + geometry.row.height / 2, 1);
  if (!macNavigation) {
    expect(panelGeometry.collapseCenter).toBeCloseTo(panelGeometry.center, 1);
    expect(panelGeometry.collapseRight).toBe(panelGeometry.right - 8);
  }
  // Empty header space must stay non-interactive so it can drag the window.
  const dragGap = await header.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const controls = [...element.querySelectorAll("button")]
      .map((button) => button.getBoundingClientRect())
      .toSorted((a, b) => a.left - b.left);
    let start = bounds.left;
    let widest = { left: start, width: 0 };
    for (const control of [...controls, { left: bounds.right, right: bounds.right }]) {
      if (control.left - start > widest.width) {
        widest = { left: start, width: control.left - start };
      }
      start = Math.max(start, control.right);
    }
    const hit = document.elementFromPoint(
      widest.left + widest.width / 2,
      bounds.top + bounds.height / 2,
    );
    return { width: widest.width, button: Boolean(hit?.closest("button")) };
  });
  expect(dragGap.width).toBeGreaterThanOrEqual(24);
  expect(dragGap.button).toBe(false);
  if (native && !macNavigation) {
    expect(panelGeometry.x).toBe(macos ? 92 : 68);
  }
  await toggle.click();
  // Native shells reopen with their own control; on the web Sessions reopens the panel.
  if (native) {
    await page
      .locator(
        macNavigation ? ".macos-titlebar-controls__sidebar" : ".shell-chrome-controls__nav-toggle",
      )
      .click();
  }
  await page.locator('[data-navigation-view="sessions"]').click();
  await collapse.click();
  const cluster = page.locator(".shell-chrome-controls");
  await expect.poll(() => cluster.isVisible()).toBe(native && !macNavigation);
  expect(await page.locator('[data-navigation-view][aria-pressed="true"]').count()).toBe(0);
  expect(
    await cluster
      .locator("button, a")
      .evaluateAll((elements) => elements.map((element) => element.getAttribute("aria-label"))),
  ).toEqual(native ? ["Expand sidebar"] : []);
  if (native && !macNavigation) {
    expect((await cluster.boundingBox())!.x).toBe(macos ? 92 : 64);
    await expect
      .poll(async () => {
        const [controls, history, title] = await Promise.all([
          cluster.boundingBox(),
          page.locator(".macos-titlebar-controls").boundingBox(),
          page.locator(".chat-pane__crumbs").first().boundingBox(),
        ]);
        return Boolean(
          controls &&
          history &&
          title &&
          history.x >= controls.x + controls.width + 8 &&
          title.x >= history.x + history.width + 8,
        );
      })
      .toBe(true);
  }
  if (macNavigation) {
    const toolbar = page.locator(".macos-titlebar-controls");
    const [bar, rail, title] = await Promise.all([
      toolbar.boundingBox(),
      page.locator(".sidebar-rail").boundingBox(),
      page.locator(".chat-pane__crumbs").first().boundingBox(),
    ]);
    expect(rail).not.toBeNull();
    expect(title!.x).toBeGreaterThanOrEqual(bar!.x + bar!.width + 8);
    await collapse.click();
  } else if (native) {
    await cluster.getByRole("button", { name: "Expand sidebar" }).click();
  } else {
    await page.locator('[data-navigation-view="sessions"]').click();
  }
  await collapse.waitFor();
}

suite.define(() => {
  it("keeps double-clicks on Task progress out of the native titlebar", () =>
    suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      await installNativeWebChrome(page);
      const sessionKey = "agent:main:main";
      const step = "Verify the progress card";
      await installMockGateway(page, {
        sessionKey,
        featureMethods: ["chat.metadata", "chat.startup", "progressCard.get"],
        methodResponses: {
          "progressCard.get": {
            card: {
              sessionKey,
              revision: 1,
              updatedAt: Date.now(),
              steps: [{ step, status: "in_progress" }],
            },
          },
        },
      });
      await page.goto(suite.server.baseUrl + "chat");
      const dragRequests = await page.evaluateHandle(() => {
        const calls: unknown[] = [];
        const openclawWindowDrag = { postMessage: (message: unknown) => calls.push(message) };
        Object.assign(window, { webkit: { messageHandlers: { openclawWindowDrag } } });
        return calls;
      });
      const details = await openChatDetails(page);
      const toggle = page.locator(".chat-details-toggle:visible");
      await toggle.dblclick();
      await details.getByRole("listitem").getByText(step, { exact: true }).dblclick();
      expect(await dragRequests.jsonValue()).toEqual([]);
    }));
  it.each(["linux", "windows", "macos"] as const)(
    "keeps the native %s frame when a dashboard does not advertise shared chrome",
    (platform) =>
      suite.withPage({ viewport: { width: 1280, height: 900 } }, ({ page }) =>
        keepsLegacyFrame(page, platform),
      ),
  );
  it.each([
    { platform: "linux" as const, width: 1280 },
    { platform: "windows" as const, width: 720 },
  ])("keeps $platform window controls clear at $width pixels", ({ platform, width }) =>
    suite.withPage(
      { viewport: { width, height: 900 }, locale: "en-US", serviceWorkers: "block" },
      ({ page }) => keepsWindowControlsClear(page, platform, width),
    ),
  );
  it("keeps the right-docked Home actions clear of the window controls", () =>
    suite.withPage(
      { viewport: { width: 1280, height: 900 }, locale: "en-US", serviceWorkers: "block" },
      ({ page }) => keepsHomeActionsClearOfCaption(page),
    ));
  it("keeps the right-docked Browser actions clear of the window controls", () =>
    suite.withPage(
      { viewport: { width: 1280, height: 900 }, locale: "en-US", serviceWorkers: "block" },
      async ({ page }) => {
        const windowActions = await installWindowChrome(page, "linux");
        await page.addInitScript(() => {
          localStorage.setItem(
            "openclaw.browser.panel.v1",
            JSON.stringify({ open: true, dock: "right", width: 380 }),
          );
        });
        await installMockGateway(page, {
          featureMethods: ["browser.request"],
          methodResponses: { "browser.request": { running: true, tabs: [] } },
        });
        await page.goto(`${suite.server.baseUrl}new`);
        const browser = page.locator("openclaw-browser-panel");
        const rightDock = browser.locator(".bp--right");
        const caption = page.locator(".openclaw-window-controls");
        await Promise.all([rightDock.waitFor(), caption.waitFor()]);
        await page.screenshot({
          path: path.join(suite.artifactDir, "browser-right-dock.png"),
          animations: "disabled",
        });

        const moveBottom = namedButton(rightDock, "Dock to bottom");
        const close = namedButton(rightDock, "Close browser panel");
        const captionBox = (await caption.boundingBox())!;
        expect((await rightDock.boundingBox())!.y).toBeGreaterThanOrEqual(
          captionBox.y + captionBox.height,
        );

        const maximize = namedButton(caption, "Maximize window");
        await maximize.click();
        await expect.poll(windowActions).toContain("toggle-maximize");
        const beforePanelActions = await windowActions();
        await moveBottom.click();
        await namedButton(browser.locator(".bp--bottom"), "Dock to right").click();
        await close.click();
        await rightDock.waitFor({ state: "hidden" });
        expect(await windowActions()).toEqual(beforePanelActions);
      },
    ));
  it.each(["web", "macos", "tauri-linux", "tauri-macos"] as const)(
    "aligns the %s rail, panel header, and content history row",
    (host) =>
      suite.withPage({ viewport: { width: 1240, height: 860 } }, ({ page }) =>
        alignsNativeHeaders(page, host),
      ),
  );
});
