import type { Page } from "playwright";
import { expect, it } from "vitest";
import { HOME_PANEL_TOGGLE_EVENT } from "../components/panel-toggle-contract.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { twoFrames } from "./chat-presentation.test-support.ts";
import { seedChatSettings } from "./chat-layout-fixtures.test-support.ts";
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

async function openChat(page: Page) {
  await installMockGateway(page, {
    sessionKey: SESSION_KEY,
    sessions: [{ key: SESSION_KEY, label: "Release notes", kind: "direct", updatedAt: Date.now() }],
    featureMethods: ["chat.metadata", "chat.startup", "chat.history", "chat.send"],
  });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, SESSION_KEY));
  await page.locator(".agent-chat__composer-shell").first().waitFor();
}

async function openChatBesideHome(page: Page) {
  await openChat(page);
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

const chatColumnWidth = (page: Page) =>
  page
    .locator(".content .sidebar-region__primary")
    .first()
    .evaluate((column) => column.getBoundingClientRect().width);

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
    "keeps the chat readable while a side panel is open at %i px",
    async (width) => {
      await suite.withPage(
        { ...createControlUiE2eContextOptions(), viewport: { width, height: 878 } },
        async ({ page }) => {
          await openChat(page);
          await openSidebarFromRail(page);
          const closedWidth = await composerWidth(page);
          const toggle = page.locator(".chat-pane__panels-toggle").first();

          await toggle.click();
          await page.locator(".sidebar-region--side-visible").waitFor();
          await expectSidebar(page, "collapsed");
          await expect.poll(() => chatColumnWidth(page)).toBeGreaterThanOrEqual(400);

          await toggle.click();
          await expectSidebar(page, "open");
          await expect.poll(() => composerWidth(page)).toBe(closedWidth);
        },
      );
    },
  );

  it("fits the affected conversation when Panels opens in a side-by-side split", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1900, height: 878 } },
      async ({ page }) => {
        const keys = ["agent:main:split-left", "agent:main:split-right"];
        await seedChatSettings(page, suite.server.baseUrl, {
          chatSplitLayout: {
            activePaneId: "p1",
            columns: keys.map((sessionKey, index) => ({
              id: `c${index + 1}`,
              paneWeights: [1],
              panes: [{ id: `p${index + 1}`, sessionKey }],
            })),
            columnWeights: [0.5, 0.5],
          },
        });
        await installMockGateway(page, {
          sessionKey: keys[0],
          sessions: keys.map((key) => ({
            key,
            label: key === keys[0] ? "Left" : "Right",
            kind: "direct",
            updatedAt: 1,
          })),
          featureMethods: ["chat.metadata", "chat.startup", "chat.history", "chat.send"],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, keys[0]));
        const left = page.locator(".chat-split-view__cell").first();
        await left.locator(".agent-chat__composer-shell").waitFor();
        await openSidebarFromRail(page);

        const toggle = left.locator(".chat-pane__panels-toggle").first();
        await toggle.click();
        await left.locator(".sidebar-region--side-visible").waitFor();
        await expectSidebar(page, "collapsed");
        await expect
          .poll(() =>
            left
              .locator(".sidebar-region__primary")
              .first()
              .evaluate((column) => column.getBoundingClientRect().width),
          )
          .toBeGreaterThanOrEqual(400);

        await toggle.click();
        await expectSidebar(page, "open");
      },
    );
  });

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
