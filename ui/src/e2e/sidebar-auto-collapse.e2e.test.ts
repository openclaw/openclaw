import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { HOME_PANEL_TOGGLE_EVENT } from "../components/panel-toggle-contract.ts";
import type { SidebarLayout } from "../pages/chat/sidebar-layout-types.ts";
import { selectChatLayoutAction } from "../test-helpers/chat-layout-menu.ts";
import {
  controlUiBundledGatewayUrl,
  controlUiBundledSettingsStorageKey,
} from "../test-helpers/control-ui-e2e-session-urls.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { seedChatSettings, splitColumns } from "./chat-layout-fixtures.test-support.ts";
import { twoFrames } from "./chat-presentation.test-support.ts";
import {
  dockChatSidePanel,
  focusChatSidePanel,
  waitForPanelGeometry,
} from "./chat-side-panel.test-support.ts";
import {
  createControlUiE2eSuite,
  createControlUiE2eContextOptions,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI sidebar auto-collapse mocked Gateway E2E",
  startServerBeforeBrowser: true,
});
const SESSION_KEY = "agent:main:work";
const HEIGHT = 900;
const RAIL_SIDEBAR_AND_HOME_WIDTH = 52 + 258 + 400;
const COLLAPSE_BELOW = RAIL_SIDEBAR_AND_HOME_WIDTH + 600;
const NARROW = COLLAPSE_BELOW - 30;
const HYSTERESIS = COLLAPSE_BELOW + 10;
const WIDE = RAIL_SIDEBAR_AND_HOME_WIDTH + 632;

async function openChatBesideHome(page: Page) {
  await installMockGateway(page, {
    sessionKey: SESSION_KEY,
    sessions: [{ key: SESSION_KEY, label: "Release notes", kind: "direct", updatedAt: Date.now() }],
    featureMethods: ["chat.metadata", "chat.startup", "chat.history", "chat.send"],
  });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, SESSION_KEY));
  await page.locator(".agent-chat__composer-shell").first().waitFor();
  await page.locator(".sidebar-footer-bar__home").click();
  await page.locator(".assistant-panel--right").waitFor();
  await openSidebarFromRail(page);
}

async function openSidebarFromRail(page: Page) {
  await page.locator('.sidebar-rail [data-navigation-view="sessions"]').click();
  await expectSidebar(page, "open");
}

async function expectSidebar(page: Page, state: "open" | "collapsed") {
  await expect
    .poll(() =>
      page.locator(".shell").evaluate((shell) => shell.classList.contains("shell--nav-collapsed")),
    )
    .toBe(state === "collapsed");
}

async function resize(page: Page, width: number) {
  await page.setViewportSize({ width, height: HEIGHT });
  // Let resize observers consume this width before another resize can replace it.
  await twoFrames(page);
}

const composerWidth = (page: Page) =>
  page
    .locator(".content .agent-chat__composer-shell")
    .first()
    .evaluate((shell) => shell.getBoundingClientRect().width);

const conversationWidth = (scope: Page | Locator) =>
  scope
    .locator(".sidebar-region__primary")
    .first()
    .evaluate((column) => column.getBoundingClientRect().width);

async function openChat(page: Page, sessionKey = SESSION_KEY) {
  await installMockGateway(page, {
    sessionKey,
    sessions: [{ key: sessionKey, label: "Release notes", kind: "direct", updatedAt: Date.now() }],
    featureMethods: ["chat.metadata", "chat.startup", "chat.history", "chat.send"],
  });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
  await page.locator(".agent-chat__composer-shell").first().waitFor();
}

async function seedChatSettingsOnce(page: Page, settings: object) {
  await page.addInitScript(
    ({ key, value }) => {
      if (!localStorage.getItem(key)) {
        localStorage.setItem(key, JSON.stringify(value));
      }
    },
    { key: controlUiBundledSettingsStorageKey(suite.server.baseUrl), value: settings },
  );
}

async function recordSidebarCollapse(page: Page) {
  await page.addInitScript(() => {
    const store = window as unknown as { sidebarCollapsed: boolean };
    store.sidebarCollapsed = false;
    new MutationObserver(() => {
      store.sidebarCollapsed ||= document.querySelector(".shell--nav-collapsed") !== null;
    }).observe(document, { subtree: true, childList: true, attributeFilter: ["class"] });
  });
}

async function seedShownFold(page: Page, session: string, width: number) {
  await page.addInitScript((value) => localStorage.setItem(value.key, value.fold), {
    key: "openclaw.control.chatPanelFold.v1",
    fold: JSON.stringify({
      path: new URL(controlUiSessionUrl(suite.server.baseUrl, session)).pathname,
      session,
      width,
      height: HEIGHT,
    }),
  });
}

const sidebarEverCollapsed = (page: Page) =>
  page.evaluate(() => (window as unknown as { sidebarCollapsed: boolean }).sidebarCollapsed);

function sideLayout(
  main: "conversation" | "workspace",
  side: "conversation" | "workspace" | "dashboard",
  width: number,
): SidebarLayout {
  return {
    columns: [
      {
        id: "side-panel-column",
        side: "right",
        panels: [
          { id: main, slot: main },
          { id: side, slot: side },
        ],
        activePanelId: side,
        width,
        height: 360,
      },
    ],
    mainPanelId: main,
    open: true,
  };
}

const visibleConversationWidth = (page: Page) =>
  page
    .locator(".sidebar-region__primary")
    .first()
    .evaluate((column) => {
      const region = column.closest(".sidebar-region")!.getBoundingClientRect();
      const rect = column.getBoundingClientRect();
      return Math.round(
        Math.min(rect.right, region.right, window.innerWidth) - Math.max(rect.left, region.left, 0),
      );
    });

suite.define(() => {
  it("collapses the sidebar while the center column is too narrow and reopens it once there is room", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1600, height: HEIGHT } },
      async ({ page }) => {
        await openChatBesideHome(page);

        for (let width = 1600; width >= 1100; width -= 50) {
          await resize(page, width);
          await expectSidebar(page, width < COLLAPSE_BELOW ? "collapsed" : "open");
          await expect.poll(() => composerWidth(page)).toBeGreaterThanOrEqual(560);
        }

        await resize(page, HYSTERESIS);
        await expectSidebar(page, "collapsed");
        await resize(page, WIDE);
        await expectSidebar(page, "open");
        await resize(page, HYSTERESIS);
        await expectSidebar(page, "open");
        await resize(page, NARROW);
        await expectSidebar(page, "collapsed");

        await page.evaluate(
          (type) => window.dispatchEvent(new CustomEvent(type)),
          HOME_PANEL_TOGGLE_EVENT,
        );
        await page.locator(".assistant-panel--right").waitFor({ state: "hidden" });
        await expectSidebar(page, "open");
        await resize(page, 920);
        await expectSidebar(page, "open");

        await resize(page, 880);
        await page.locator(".shell--mobile-nav").waitFor();
        await expect(page.locator(".shell--nav-drawer-open").count()).resolves.toBe(0);
        await resize(page, 1600);
        await expectSidebar(page, "open");
      },
    );
  });

  it("keeps a sidebar opened while narrow until the window widens again", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1600, height: HEIGHT } },
      async ({ page }) => {
        await openChatBesideHome(page);
        await resize(page, NARROW);
        await expectSidebar(page, "collapsed");

        await openSidebarFromRail(page);
        for (const width of [NARROW - 20, NARROW - 60, HYSTERESIS]) {
          await resize(page, width);
          await expectSidebar(page, "open");
        }

        await resize(page, WIDE);
        await expectSidebar(page, "open");
        await resize(page, NARROW);
        await expectSidebar(page, "collapsed");
      },
    );
  });

  it("fits the sidebar after a reload without collapsing it where there is room", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1600, height: HEIGHT } },
      async ({ page }) => {
        await openChatBesideHome(page);
        await page.addInitScript(() => {
          const frames: boolean[] = [];
          let shift = 0;
          Object.assign(window, { sidebarFrames: frames, layoutShift: () => shift });
          new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              shift += (entry as PerformanceEntry & { value: number }).value;
            }
          }).observe({ type: "layout-shift", buffered: true });
          const sample = () => {
            const shell = document.querySelector(".shell");
            if (shell) {
              frames.push(shell.classList.contains("shell--nav-collapsed"));
            }
            if (frames.length < 30) {
              requestAnimationFrame(sample);
            }
          };
          requestAnimationFrame(sample);
        });

        await resize(page, NARROW);
        await expectSidebar(page, "collapsed");
        await page.reload();
        await page.locator(".assistant-panel--right").waitFor();
        await expectSidebar(page, "collapsed");

        await resize(page, 1600);
        await expectSidebar(page, "open");
        await page.reload();
        await page.locator(".assistant-panel--right").waitFor();
        await expect
          .poll(() =>
            page.evaluate(
              () => (window as unknown as { sidebarFrames: boolean[] }).sidebarFrames.length,
            ),
          )
          .toBe(30);
        const frames = await page.evaluate(
          () => (window as unknown as { sidebarFrames: boolean[] }).sidebarFrames,
        );
        expect(new Set(frames)).toEqual(new Set([false]));
        const shift = await page.evaluate(() =>
          (window as unknown as { layoutShift: () => number }).layoutShift(),
        );
        expect(shift).toBeLessThan(0.01);
      },
    );
  });

  it.each([960, 991])(
    "collapses the sidebar while a panel narrows the chat at %i px",
    async (width) => {
      await suite.withPage(
        { ...createControlUiE2eContextOptions(), viewport: { width, height: 878 } },
        async ({ page }) => {
          await openChat(page);
          await openSidebarFromRail(page);
          await waitForPanelGeometry(page);
          const closedWidth = await composerWidth(page);

          await page.locator(".chat-pane__panels-toggle").first().click();
          await page.locator(".sidebar-region--side-visible").waitFor();
          await waitForPanelGeometry(page);
          await expectSidebar(page, "collapsed");
          await expect.poll(() => conversationWidth(page)).toBeGreaterThanOrEqual(400);

          await openSidebarFromRail(page);
          for (const next of [width + 24, width + 8, width]) {
            await page.setViewportSize({ width: next, height: 878 });
            await twoFrames(page);
            await expectSidebar(page, "open");
          }

          await page.locator(".chat-pane__panels-toggle").first().click();
          await page.locator(".sidebar-region--side-visible").waitFor({ state: "hidden" });
          await waitForPanelGeometry(page);
          await expectSidebar(page, "open");
          await expect.poll(() => composerWidth(page)).toBe(closedWidth);
        },
      );
    },
  );

  it("projects a split column when only one pane opens a panel", async () => {
    const keys = ["agent:main:left", "agent:main:right"] as const;
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1900, height: 950 } },
      async ({ page }) => {
        await seedChatSettings(page, suite.server.baseUrl, {
          chatSplitLayout: splitColumns(
            keys.map((key) => ({ key })),
            0,
          ),
        });
        await installMockGateway(page, {
          sessionKey: keys[0],
          sessions: keys.map((key) => ({
            key,
            label: key,
            kind: "direct",
            updatedAt: Date.now(),
          })),
          featureMethods: ["chat.metadata", "chat.startup", "chat.history", "chat.send"],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, keys[0]));
        await page.locator(".chat-split-view__cell").first().waitFor();
        await openSidebarFromRail(page);

        const left = page.locator(".chat-split-view__cell").first();
        await left.locator(".chat-pane__panels-toggle").click();
        await waitForPanelGeometry(page, left.locator(".sidebar-region").first());
        await expectSidebar(page, "collapsed");
        await expect.poll(() => conversationWidth(left)).toBeGreaterThanOrEqual(400);

        await left.locator(".chat-pane__panels-toggle").click();
        await expectSidebar(page, "open");
      },
    );
  });

  it("keeps split Sessions stable when neighboring columns clamp to minimum tracks", async () => {
    const keys = ["agent:main:wide", "agent:main:left", "agent:main:right"] as const;
    const layout: SidebarLayout = {
      columns: [
        {
          id: "side-panel-column",
          side: "right",
          panels: [
            { id: "conversation", slot: "conversation" },
            { id: "workspace", slot: "workspace" },
          ],
          activePanelId: "workspace",
          width: 900,
          height: 360,
        },
      ],
      mainPanelId: "conversation",
      open: true,
    };
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 2104, height: HEIGHT } },
      async ({ page }) => {
        await seedChatSettings(page, suite.server.baseUrl, {
          navWidth: 400,
          sidebarSessionLayouts: { [keys[0]]: layout },
          chatSplitLayout: {
            activePaneId: "p1",
            columnWeights: [0.7, 0.15, 0.15],
            columns: keys.map((key, index) => ({
              id: `c${index + 1}`,
              paneWeights: [1],
              panes: [{ id: `p${index + 1}`, sessionKey: key }],
            })),
          },
        });
        await installMockGateway(page, {
          sessionKey: keys[0],
          sessions: keys.map((key) => ({
            key,
            label: key,
            kind: "direct",
            updatedAt: Date.now(),
          })),
          featureMethods: ["chat.metadata", "chat.startup", "chat.history", "chat.send"],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, keys[0]));
        const cells = page.locator(".chat-split-view__cell");
        await expect.poll(() => cells.count()).toBe(3);
        const wide = cells.first();
        await wide.locator(".sidebar-region--side-visible").waitFor();
        await waitForPanelGeometry(page, wide.locator(".sidebar-region").first());
        await expectSidebar(page, "collapsed");
        await expect.poll(() => conversationWidth(wide)).toBeGreaterThan(500);

        await resize(page, 2300);
        await expectSidebar(page, "open");
        await expect.poll(() => conversationWidth(wide)).toBeGreaterThan(432);

        await resize(page, 2104);
        await expectSidebar(page, "collapsed");
        await twoFrames(page);
        await expectSidebar(page, "collapsed");
        await expect.poll(() => conversationWidth(wide)).toBeGreaterThan(500);
      },
    );
  });

  it("releases the panel width when the panel expands or docks below", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 991, height: 878 } },
      async ({ page }) => {
        await openChat(page);
        await openSidebarFromRail(page);
        await page.locator(".chat-pane__panels-toggle").first().click();
        await expectSidebar(page, "collapsed");

        await focusChatSidePanel(page);
        await expectSidebar(page, "open");

        await selectChatLayoutAction(page.locator(".chat-pane__header").first(), "Restore split");
        await page.locator(".sidebar-region--expanded").waitFor({ state: "detached" });
        await expectSidebar(page, "collapsed");

        await dockChatSidePanel(page, "bottom");
        await expectSidebar(page, "open");
      },
    );
  });

  it("restores Sessions after Panels closes beside Home inside its hysteresis band", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1600, height: HEIGHT } },
      async ({ page }) => {
        await openChatBesideHome(page);
        await resize(page, HYSTERESIS);
        await expectSidebar(page, "open");
        const closedWidth = await composerWidth(page);

        await page.locator(".chat-pane__panels-toggle").first().click();
        await page.locator(".sidebar-region--side-visible").waitFor();
        await waitForPanelGeometry(page);
        await expectSidebar(page, "collapsed");

        await page.locator(".chat-pane__panels-toggle").first().click();
        await page.locator(".sidebar-region--side-visible").waitFor({ state: "hidden" });
        await waitForPanelGeometry(page);
        await expectSidebar(page, "open");
        await expect.poll(() => composerWidth(page)).toBe(closedWidth);
      },
    );
  });

  it("keeps Home's sidebar decision stable while Panels opens", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1280, height: HEIGHT } },
      async ({ page }) => {
        await installMockGateway(page, {
          sessionKey: SESSION_KEY,
          sessions: [
            { key: SESSION_KEY, label: "Release notes", kind: "direct", updatedAt: Date.now() },
          ],
          featureMethods: ["chat.metadata", "chat.startup", "chat.history", "chat.send"],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, SESSION_KEY));
        await page.locator(".agent-chat__composer-shell").first().waitFor();
        await page.locator(".sidebar-footer-bar__home").click();
        await page.locator(".assistant-panel--right").waitFor();
        await expectSidebar(page, "collapsed");

        await page.evaluate(() => {
          const held: boolean[] = [];
          const shell = document.querySelector(".shell")!;
          held.push(shell.classList.contains("shell--nav-collapsed"));
          const observer = new MutationObserver(() => {
            held.push(shell.classList.contains("shell--nav-collapsed"));
          });
          observer.observe(shell, { attributes: true, attributeFilter: ["class"] });
          Object.assign(window, {
            heldFrames: held,
            stopHeldObserver: () => observer.disconnect(),
          });
        });
        await page.locator(".chat-pane__panels-toggle").first().click();
        await page.locator(".sidebar-region--side-visible").waitFor();
        await twoFrames(page);
        const held = await page.evaluate(() => {
          const w = window as unknown as { heldFrames: boolean[]; stopHeldObserver: () => void };
          w.stopHeldObserver();
          return w.heldFrames;
        });
        expect(held.every(Boolean)).toBe(true);
      },
    );
  });

  it("reopens Sessions after widening when a saved wide dock is clamped by the cap", async () => {
    const layout: SidebarLayout = {
      columns: [
        {
          id: "side-panel-column",
          side: "right",
          panels: [
            { id: "conversation", slot: "conversation" },
            { id: "workspace", slot: "workspace" },
          ],
          activePanelId: "workspace",
          width: 900,
          height: 360,
        },
      ],
      mainPanelId: "conversation",
      open: true,
    };
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1600, height: 878 } },
      async ({ page }) => {
        await seedChatSettings(page, suite.server.baseUrl, {
          sidebarSessionLayouts: { [SESSION_KEY]: layout },
        });
        await openChat(page);
        await waitForPanelGeometry(page);
        await page.locator(".sidebar-region--side-visible").waitFor();
        await expectSidebar(page, "open");

        await page.setViewportSize({ width: 1280, height: 878 });
        await twoFrames(page);
        await expectSidebar(page, "collapsed");

        await page.setViewportSize({ width: 1430, height: 878 });
        await twoFrames(page);
        await expectSidebar(page, "open");
      },
    );
  });

  it("keeps Sessions when a fixed swapped side track cannot gain width", async () => {
    const layout: SidebarLayout = {
      columns: [
        {
          id: "side-panel-column",
          side: "right",
          panels: [
            { id: "workspace", slot: "workspace" },
            { id: "conversation", slot: "conversation" },
          ],
          activePanelId: "conversation",
          width: 390,
          height: 360,
        },
      ],
      mainPanelId: "workspace",
      open: true,
    };
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1090, height: HEIGHT } },
      async ({ page }) => {
        await seedChatSettings(page, suite.server.baseUrl, {
          sidebarSessionLayouts: { [SESSION_KEY]: layout },
        });
        await openChat(page);
        await waitForPanelGeometry(page);
        await page.locator(".sidebar-region--side-visible").waitFor();
        await expectSidebar(page, "open");
        await expect.poll(() => conversationWidth(page)).toBe(390);

        await page.setViewportSize({ width: 1600, height: HEIGHT });
        await twoFrames(page);
        await expectSidebar(page, "open");
        await expect.poll(() => conversationWidth(page)).toBe(390);
      },
    );
  });

  it("collapses Sessions when folding widens a clamped swapped conversation track", async () => {
    const layout: SidebarLayout = {
      columns: [
        {
          id: "side-panel-column",
          side: "right",
          panels: [
            { id: "conversation", slot: "conversation" },
            { id: "dashboard", slot: "dashboard" },
          ],
          activePanelId: "dashboard",
          width: 430,
          height: 360,
        },
      ],
      mainPanelId: "conversation",
      open: true,
    };
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1400, height: HEIGHT } },
      async ({ page }) => {
        await seedChatSettings(page, suite.server.baseUrl, {
          sidebarSessionLayouts: { [SESSION_KEY]: layout },
        });
        await installMockGateway(page, {
          sessionKey: SESSION_KEY,
          sessions: [
            { key: SESSION_KEY, label: "Release notes", kind: "direct", updatedAt: Date.now() },
          ],
          featureMethods: [
            "chat.metadata",
            "chat.startup",
            "chat.history",
            "chat.send",
            "board.get",
          ],
          methodResponses: {
            "board.get": { sessionKey: SESSION_KEY, tabs: [], widgets: [], revision: 1 },
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, SESSION_KEY));
        await page.locator(".agent-chat__composer-shell").first().waitFor();
        await waitForPanelGeometry(page);
        await page.locator(".sidebar-region--side-visible").waitFor();
        await expectSidebar(page, "open");

        await selectChatLayoutAction(page, /^Swap /);
        await page.locator('.sidebar-region__primary[data-region="side"]').waitFor();
        await waitForPanelGeometry(page);
        await expectSidebar(page, "open");
        await expect.poll(() => conversationWidth(page)).toBe(430);

        await page.setViewportSize({ width: 1000, height: HEIGHT });
        await twoFrames(page);
        await expectSidebar(page, "collapsed");
        await expect.poll(() => conversationWidth(page)).toBe(430);
      },
    );
  });

  it("collapses Sessions when a saved swapped conversation opens at the narrow width", async () => {
    const layout: SidebarLayout = {
      columns: [
        {
          id: "side-panel-column",
          side: "right",
          panels: [
            { id: "workspace", slot: "workspace" },
            { id: "conversation", slot: "conversation" },
          ],
          activePanelId: "conversation",
          width: 430,
          height: 360,
        },
      ],
      mainPanelId: "workspace",
      open: true,
    };
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1000, height: HEIGHT } },
      async ({ page }) => {
        await seedChatSettings(page, suite.server.baseUrl, {
          sidebarSessionLayouts: { [SESSION_KEY]: layout },
        });
        await openChat(page);
        await waitForPanelGeometry(page);
        await page.locator(".sidebar-region--side-visible").waitFor();
        await expectSidebar(page, "collapsed");
        await expect.poll(() => conversationWidth(page)).toBe(430);
      },
    );
  });

  it("keeps Sessions when a fixed swapped side track below the fit budget cannot gain width", async () => {
    const layout: SidebarLayout = {
      columns: [
        {
          id: "side-panel-column",
          side: "right",
          panels: [
            { id: "workspace", slot: "workspace" },
            { id: "conversation", slot: "conversation" },
          ],
          activePanelId: "conversation",
          width: 270,
          height: 360,
        },
      ],
      mainPanelId: "workspace",
      open: true,
    };
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 905, height: HEIGHT } },
      async ({ page }) => {
        await seedChatSettings(page, suite.server.baseUrl, {
          navWidth: 280,
          sidebarSessionLayouts: { [SESSION_KEY]: layout },
        });
        await openChat(page);
        await waitForPanelGeometry(page);
        await page.locator(".sidebar-region--side-visible").waitFor();
        await expectSidebar(page, "open");
        await expect.poll(() => conversationWidth(page)).toBe(270);
      },
    );
  });

  const conversationMain = (width: number, dock?: SidebarLayout["dock"]): SidebarLayout => ({
    ...sideLayout("conversation", "workspace", width),
    ...(dock ? { dock } : {}),
  });
  const conversationSide = (width: number): SidebarLayout =>
    sideLayout("workspace", "conversation", width);

  it.each([
    ["panel beside chat", 390, 258, 1, conversationMain(430), "open", 390],
    ["panel beside chat", 820, 258, 1, conversationMain(430), "open", 820],
    ["panel beside chat", 991, 258, 1, conversationMain(430), "collapsed", 497],
    ["panel beside chat", 1280, 258, 1, conversationMain(430), "open", 528],
    ["panel beside chat", 1920, 258, 1, conversationMain(430), "open", 1168],
    ["saved 900 px panel", 1280, 258, 1, conversationMain(900), "collapsed", 479],
    ["saved 900 px panel", 1600, 258, 1, conversationMain(900), "open", 504],
    ["left panel", 991, 258, 1, conversationMain(430, "left"), "collapsed", 497],
    ["bottom panel", 991, 258, 1, conversationMain(430, "bottom"), "open", 681],
    ["swapped 270 px chat", 905, 280, 1, conversationSide(270), "open", 270],
    ["swapped 390 px chat", 1090, 258, 1, conversationSide(390), "open", 390],
    ["swapped 430 px chat", 1000, 258, 1, conversationSide(430), "collapsed", 430],
    ["split swapped 430 px chat", 1120, 400, 2, conversationSide(430), "collapsed", 430],
    ["split swapped 430 px chat", 1280, 400, 2, conversationSide(430), "open", 411],
    ["split swapped 430 px chat", 1920, 400, 2, conversationSide(430), "open", 407],
    ["split panel beside chat", 1120, 400, 2, conversationMain(430), "collapsed", 531],
    ["split panel beside chat", 1920, 258, 2, conversationMain(430), "collapsed", 489],
  ] as const)(
    "shows the %s conversation at %i px",
    async (_name, width, navWidth, columns, layout, sidebar, visibleWidth) => {
      const keys = [SESSION_KEY, "agent:main:neighbor"].slice(0, columns);
      await suite.withPage(
        { ...createControlUiE2eContextOptions(), viewport: { width, height: HEIGHT } },
        async ({ page }) => {
          await seedChatSettings(page, suite.server.baseUrl, {
            navWidth,
            sidebarSessionLayouts: { [SESSION_KEY]: layout },
            ...(columns > 1
              ? {
                  chatSplitLayout: splitColumns(
                    keys.map((key) => ({ key })),
                    0,
                  ),
                }
              : {}),
          });
          await installMockGateway(page, {
            sessionKey: SESSION_KEY,
            sessions: keys.map((key) => ({
              key,
              label: key,
              kind: "direct",
              updatedAt: Date.now(),
            })),
            featureMethods: ["chat.metadata", "chat.startup", "chat.history", "chat.send"],
          });
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, SESSION_KEY));
          await page.locator(".agent-chat__composer-shell").first().waitFor();
          await expect
            .poll(async () => [
              await page
                .locator(".shell")
                .evaluate((shell) =>
                  shell.classList.contains("shell--nav-collapsed") &&
                  !shell.classList.contains("shell--mobile-nav")
                    ? "collapsed"
                    : "open",
                ),
              await visibleConversationWidth(page),
            ])
            .toEqual([sidebar, visibleWidth]);
        },
      );
    },
  );

  it("fits against the narrower Sessions column a landscape tablet renders", async () => {
    await suite.withPage(
      {
        ...createControlUiE2eContextOptions(),
        viewport: { width: 850, height: 600 },
        hasTouch: true,
        isMobile: true,
      },
      async ({ page }) => {
        await seedChatSettings(page, suite.server.baseUrl, {
          navWidth: 400,
          sidebarSessionLayouts: { [SESSION_KEY]: conversationSide(430) },
        });
        await openChat(page);
        await expect.poll(() => visibleConversationWidth(page)).toBe(430);
        await expectSidebar(page, "open");
      },
    );
  });

  it.each([960, 991])("folds Sessions at %i px before the chat route arrives", async (width) => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width, height: HEIGHT } },
      async ({ page }) => {
        const held: string[] = [];
        await page.route("**/assets/chat-route-entry-*.js", (route) => {
          held.push(route.request().url());
        });
        await seedShownFold(page, SESSION_KEY, width);
        await seedChatSettings(page, suite.server.baseUrl, {
          sidebarSessionLayouts: { [SESSION_KEY]: conversationMain(430) },
        });
        await installMockGateway(page, {
          sessionKey: SESSION_KEY,
          awaitInitialRoster: false,
          featureMethods: ["chat.metadata", "chat.startup", "chat.history", "chat.send"],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, SESSION_KEY));
        await expect.poll(() => held.length).toBeGreaterThan(0);
        await expectSidebar(page, "collapsed");
        expect(await page.locator("openclaw-chat-pane").count()).toBe(0);
      },
    );
  });

  it("fits a restored chat panel before its lazy region arrives", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 991, height: HEIGHT } },
      async ({ page }) => {
        const held: string[] = [];
        await page.route("**/*chat-sidebar-region.runtime*", (route) => {
          held.push(route.request().url());
        });
        await seedShownFold(page, SESSION_KEY, 991);
        await seedChatSettings(page, suite.server.baseUrl, {
          sidebarSessionLayouts: { [SESSION_KEY]: conversationMain(430) },
        });
        await openChat(page);
        await expectSidebar(page, "collapsed");
        expect(held.length).toBeGreaterThan(0);
        expect(await page.locator("openclaw-chat-sidebar-region .side-panel__panel").count()).toBe(
          0,
        );
      },
    );
  });

  it("reserves the panel again when Panels reopens during loading", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 991, height: HEIGHT } },
      async ({ page }) => {
        await page.route("**/*chat-sidebar-region.runtime*", () => {});
        await seedShownFold(page, SESSION_KEY, 991);
        await seedChatSettings(page, suite.server.baseUrl, {
          sidebarSessionLayouts: { [SESSION_KEY]: conversationMain(430) },
        });
        await openChat(page);
        await expectSidebar(page, "collapsed");
        const toggle = page.locator(".chat-pane__panels-toggle").first();
        await toggle.click();
        await expectSidebar(page, "open");
        await toggle.click();
        await expectSidebar(page, "collapsed");
        expect(await page.locator("openclaw-chat-sidebar-region .side-panel__panel").count()).toBe(
          0,
        );
      },
    );
  });

  it.each([960, 991])(
    "keeps Sessions open at %i px while a saved Dashboard is unavailable",
    async (width) => {
      await suite.withPage(
        { ...createControlUiE2eContextOptions(), viewport: { width, height: HEIGHT } },
        async ({ page }) => {
          await recordSidebarCollapse(page);
          await seedChatSettings(page, suite.server.baseUrl, {
            dashboardPanelUnavailable: true,
            sidebarSessionLayouts: { [SESSION_KEY]: sideLayout("conversation", "dashboard", 430) },
          });
          await openChat(page);
          await expectSidebar(page, "open");
          expect(await sidebarEverCollapsed(page)).toBe(false);
        },
      );
    },
  );

  it("keeps Sessions open when a saved Discussion no longer exists", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 991, height: HEIGHT } },
      async ({ page }) => {
        await recordSidebarCollapse(page);
        const layout = sideLayout("conversation", "dashboard", 430);
        const column = layout.columns[0]!;
        column.panels[1] = { id: "discussion", slot: "discussion" };
        column.activePanelId = "discussion";
        await seedChatSettings(page, suite.server.baseUrl, {
          sidebarSessionLayouts: { [SESSION_KEY]: layout },
        });
        const gateway = await installMockGateway(page, {
          sessionKey: SESSION_KEY,
          featureMethods: [
            "chat.metadata",
            "chat.startup",
            "chat.history",
            "chat.send",
            "session.discussion.info",
          ],
          methodResponses: { "session.discussion.info": { state: "none" } },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, SESSION_KEY));
        await gateway.waitForRequest("session.discussion.info");
        await page.locator(".agent-chat__composer-shell").first().waitFor();
        await expectSidebar(page, "open");
        expect(await sidebarEverCollapsed(page)).toBe(false);
      },
    );
  });

  it.each([
    ["the last selected chat", SESSION_KEY, false],
    ["the linked chat", "agent:main:thread:12345678-aaaa-4000-8000-000000000001", true],
  ])("fits a short link using the panel saved by %s", async (_name, savedKey, collapses) => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 991, height: HEIGHT } },
      async ({ page }) => {
        await recordSidebarCollapse(page);
        await seedChatSettings(page, suite.server.baseUrl, {
          sessionsByGateway: {
            [controlUiBundledGatewayUrl(suite.server.baseUrl)]: {
              sessionKey: SESSION_KEY,
              lastActiveSessionKey: SESSION_KEY,
            },
          },
          sidebarSessionLayouts: { [savedKey]: conversationMain(430) },
        });
        await installMockGateway(page, {
          sessionKey: SESSION_KEY,
          awaitInitialRoster: false,
          sessions: [
            { key: SESSION_KEY, label: "Release notes", kind: "direct", updatedAt: Date.now() },
            {
              key: "agent:main:thread:12345678-aaaa-4000-8000-000000000001",
              sessionId: "12345678-aaaa-4000-8000-000000000001",
              label: "Linked draft",
              kind: "direct",
              updatedAt: Date.now(),
            },
          ],
          featureMethods: ["chat.metadata", "chat.startup", "chat.history", "chat.send"],
        });
        await page.goto(`${suite.server.baseUrl}chat/main/12345678`);
        await page.locator(".agent-chat__composer-shell").first().waitFor();
        await expectSidebar(page, collapses ? "collapsed" : "open");
        expect(await sidebarEverCollapsed(page)).toBe(collapses);
      },
    );
  });

  it("refits when the Sessions divider commits beside a fixed-width panel", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1100, height: HEIGHT } },
      async ({ page }) => {
        await seedChatSettings(page, suite.server.baseUrl, {
          sidebarSessionLayouts: { [SESSION_KEY]: conversationMain(280) },
        });
        await openChat(page);
        await page.locator('[data-panel-slot="workspace"]').first().waitFor();
        await expectSidebar(page, "open");
        await page.locator(".sidebar-resizer").focus();
        await page.keyboard.press("End");
        await expectSidebar(page, "collapsed");
      },
    );
  });

  it("fits a saved open panel on reload without shifting the layout", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 991, height: HEIGHT } },
      async ({ page }) => {
        await page.addInitScript(() => {
          const store = window as unknown as { layoutShift: number };
          store.layoutShift = 0;
          new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              store.layoutShift += (entry as unknown as { value: number }).value;
            }
          }).observe({ type: "layout-shift", buffered: true });
        });
        await seedChatSettings(page, suite.server.baseUrl, {
          sidebarSessionLayouts: { [SESSION_KEY]: conversationMain(430) },
        });
        await openChat(page);
        await expectSidebar(page, "collapsed");
        await page.reload();
        await page.locator(".agent-chat__composer-shell").first().waitFor();
        await expectSidebar(page, "collapsed");
        await page.waitForTimeout(2000);
        expect(
          await page.evaluate(() => (window as unknown as { layoutShift: number }).layoutShift),
        ).toBeLessThan(0.001);
      },
    );
  });

  it("reopens Sessions when a saved chat link resolves without a pane", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 991, height: HEIGHT } },
      async ({ page }) => {
        const missing = "agent:main:selected";
        await seedShownFold(page, missing, 991);
        await seedChatSettings(page, suite.server.baseUrl, {
          sidebarSessionLayouts: { [missing]: conversationMain(430) },
        });
        await installMockGateway(page, {
          sessionKey: SESSION_KEY,
          sessions: [
            { key: SESSION_KEY, label: "Release notes", kind: "direct", updatedAt: Date.now() },
          ],
          featureMethods: ["chat.metadata", "chat.startup", "chat.history", "chat.send"],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, missing));
        await page.getByText("Session not found").first().waitFor();
        await expectSidebar(page, "open");
        expect(await page.locator("openclaw-chat-pane").count()).toBe(0);
      },
    );
  });

  it.each([
    { width: 960, available: true },
    { width: 991, available: true },
    { width: 960, available: false },
    { width: 991, available: false },
  ])(
    "loads and reloads a saved Dashboard at $width px when available is $available",
    async ({ width, available }) => {
      await suite.withPage(
        { ...createControlUiE2eContextOptions(), viewport: { width, height: HEIGHT } },
        async ({ page }) => {
          await page.addInitScript(() => {
            const store = window as unknown as { layoutShift: number };
            store.layoutShift = 0;
            new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                store.layoutShift += (entry as unknown as { value: number }).value;
              }
            }).observe({ type: "layout-shift", buffered: true });
          });
          await seedChatSettingsOnce(page, {
            sidebarSessionLayouts: { [SESSION_KEY]: sideLayout("conversation", "dashboard", 430) },
          });
          await installMockGateway(page, {
            sessionKey: SESSION_KEY,
            sessions: [
              { key: SESSION_KEY, label: "Release notes", kind: "direct", updatedAt: Date.now() },
            ],
            featureMethods: [
              "chat.metadata",
              "chat.startup",
              "chat.history",
              "chat.send",
              ...(available ? ["board.get"] : []),
            ],
            methodResponses: {
              "board.get": { sessionKey: SESSION_KEY, tabs: [], widgets: [], revision: 1 },
            },
          });
          const shown = async () => {
            await page.locator(".agent-chat__composer-shell").first().waitFor();
            await expectSidebar(page, available ? "collapsed" : "open");
            await expect
              .poll(() => page.getByRole("tab", { name: "Dashboard" }).count())
              .toBe(available ? 1 : 0);
            await page.evaluate(() =>
              Promise.all(
                document.getAnimations().map((animation) => animation.finished.catch(() => null)),
              ),
            );
          };
          const shift = () =>
            page.evaluate(() => (window as unknown as { layoutShift: number }).layoutShift);
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, SESSION_KEY));
          await shown();
          if (!available) {
            expect(await shift()).toBeLessThan(0.01);
          }
          await page.reload();
          await shown();
          expect(await shift()).toBeLessThan(0.01);
        },
      );
    },
  );

  it("keeps a sidebar the user collapsed closed when the window widens", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1600, height: HEIGHT } },
      async ({ page }) => {
        await openChatBesideHome(page);
        await page
          .locator("openclaw-app-sidebar")
          .getByRole("button", { name: "Collapse sidebar", exact: true })
          .click();
        await expectSidebar(page, "collapsed");

        await resize(page, NARROW);
        await expectSidebar(page, "collapsed");
        await resize(page, 1600);
        await expectSidebar(page, "collapsed");
      },
    );
  });
});
