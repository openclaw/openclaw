import type { Page } from "playwright";
import { expect, it } from "vitest";
import type { SidebarLayout } from "../pages/chat/sidebar-layout-types.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { seedChatSettings, splitColumns } from "./chat-layout-fixtures.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI narrow pane stacking mocked Gateway E2E",
});
const KEY = "agent:main:main";

const savedPanel: SidebarLayout = {
  columns: [
    {
      id: "side-panel-column",
      side: "right",
      panels: [
        { id: "conversation", slot: "conversation" },
        { id: "workspace", slot: "workspace" },
      ],
      activePanelId: "workspace",
      width: 430,
      height: 360,
    },
  ],
  mainPanelId: "conversation",
  open: true,
  dock: "right",
};

const geometry = (page: Page) =>
  page
    .locator(".sidebar-region")
    .first()
    .evaluate((region) => {
      const rect = (selector: string) => region.querySelector(selector)!.getBoundingClientRect();
      const chat = rect('.sidebar-region__primary[data-region="main"]');
      const panel = rect('.side-panel__panel[data-region="side"]:not([hidden])');
      return {
        pane: Math.round(region.getBoundingClientRect().width),
        conversation: Math.round(chat.width),
        panelHeight: Math.round(panel.height),
        conversationHeight: Math.round(chat.height),
        regionHeight: Math.round(region.getBoundingClientRect().height),
        headers: [
          ...region.querySelectorAll('[data-region-header="side"], .sidebar-region__header'),
        ].map((header) => Math.round(header.getBoundingClientRect().height)),
        arrangement: panel.top >= chat.bottom ? "stacked" : "beside",
      };
    });

const savedColumn = (page: Page) =>
  page.evaluate((key) => {
    for (const value of Object.values(localStorage)) {
      try {
        const layout = JSON.parse(value).sidebarSessionLayouts?.[key];
        if (layout) {
          const column = layout.columns[0];
          return { dock: layout.dock, width: column.width, height: column.height };
        }
      } catch {}
    }
    return null;
  }, KEY);

suite.define(() => {
  it("stacks a panel in a pane too narrow for both columns and restores it", async () => {
    const keys = [KEY, "agent:main:neighbor"];
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1120, height: 900 } },
      async ({ page }) => {
        await seedChatSettings(page, suite.server.baseUrl, {
          navWidth: 400,
          sidebarSessionLayouts: { [KEY]: savedPanel },
          chatSplitLayout: splitColumns(
            keys.map((key) => ({ key })),
            0,
          ),
        });
        await installMockGateway(page, {
          sessionKey: KEY,
          sessions: keys.map((key) => ({ key, label: key, kind: "direct", updatedAt: 1 })),
          featureMethods: ["chat.metadata", "chat.startup", "chat.history", "chat.send"],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, KEY));

        await expect.poll(async () => (await geometry(page)).arrangement).toBe("stacked");
        await expect
          .poll(async () => {
            const { pane, conversation } = await geometry(page);
            return conversation === pane && conversation >= 312;
          })
          .toBe(true);

        const divider = page.getByRole("separator", { name: "Resize side panel" }).first();
        expect(await divider.getAttribute("aria-orientation")).toBe("horizontal");
        expect(await divider.getAttribute("tabindex")).toBe("0");
        await divider.focus();
        const before = (await geometry(page)).panelHeight;
        await page.keyboard.press("ArrowUp");
        await expect.poll(async () => (await geometry(page)).panelHeight).toBeGreaterThan(before);
        await expect.poll(async () => (await savedColumn(page))!.height).toBeGreaterThan(360);
        expect(await savedColumn(page)).toMatchObject({ dock: "right", width: 430 });

        await page.getByRole("button", { name: "Panel position" }).first().click();
        await expect
          .poll(() =>
            page
              .locator('.side-panel-position__option[data-dock="right"]')
              .getAttribute("aria-checked"),
          )
          .toBe("true");
        await page.keyboard.press("Escape");

        await page.setViewportSize({ width: 1920, height: 900 });
        await expect.poll(async () => (await geometry(page)).arrangement).toBe("beside");
        expect(await savedColumn(page)).toMatchObject({ dock: "right", width: 430 });

        await page.setViewportSize({ width: 1120, height: 900 });
        await expect.poll(async () => (await geometry(page)).arrangement).toBe("stacked");
      },
    );
  });

  it("acts on the swapped stack the user sees", async () => {
    const keys = [KEY, "agent:main:neighbor", "agent:main:third"];
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 960, height: 900 } },
      async ({ page }) => {
        await seedChatSettings(page, suite.server.baseUrl, {
          navWidth: 316,
          sidebarSessionLayouts: {
            [KEY]: {
              ...savedPanel,
              columns: [
                {
                  ...savedPanel.columns[0]!,
                  panels: [...savedPanel.columns[0]!.panels, { id: "context", slot: "context" }],
                  activePanelId: "conversation",
                },
              ],
              mainPanelId: "workspace",
            },
          },
          chatSplitLayout: splitColumns(
            keys.map((key) => ({ key })),
            0,
          ),
        });
        await installMockGateway(page, {
          sessionKey: KEY,
          sessions: keys.map((key) => ({ key, label: key, kind: "direct", updatedAt: 1 })),
          featureMethods: ["chat.metadata", "chat.startup", "chat.history", "chat.send"],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, KEY));
        const region = page.locator(".sidebar-region").first();
        const chat = region.locator('.sidebar-region__primary[data-region="main"]');
        const lower = region.locator('.side-panel__panel[data-region="side"]:not([hidden])');
        await expect.poll(async () => (await geometry(page)).arrangement).toBe("stacked");

        await region.getByRole("button", { name: "Expand Side panel" }).click();
        await expect.poll(() => chat.isVisible()).toBe(false);
        expect(await lower.getAttribute("id")).toMatch(/workspace$/);
        await region.getByRole("button", { name: "Restore split", exact: true }).click();
        await expect.poll(() => chat.isVisible()).toBe(true);

        await region.getByRole("tab", { name: "Context" }).click();
        await expect.poll(() => lower.getAttribute("id")).toMatch(/context$/);
        expect(await chat.isVisible()).toBe(true);
        expect(await savedColumn(page)).toMatchObject({ width: 430 });
      },
    );
  });

  it("keeps a minimum-height panel stacked while its divider is resized", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1120, height: 520 } },
      async ({ page }) => {
        const keys = [KEY, "agent:main:neighbor"];
        await seedChatSettings(page, suite.server.baseUrl, {
          navWidth: 400,
          chatSplitLayout: splitColumns(
            keys.map((key) => ({ key })),
            0,
          ),
          sidebarSessionLayouts: {
            [KEY]: { ...savedPanel, columns: [{ ...savedPanel.columns[0]!, height: 220 }] },
          },
        });
        await installMockGateway(page, {
          sessionKey: KEY,
          sessions: keys.map((key) => ({ key, label: key, kind: "direct", updatedAt: 1 })),
          featureMethods: ["chat.metadata", "chat.startup", "chat.history", "chat.send"],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, KEY));
        await expect.poll(async () => (await geometry(page)).arrangement).toBe("stacked");

        const divider = page.getByRole("separator", { name: "Resize side panel" }).first();
        await divider.focus();
        await page.keyboard.press("ArrowUp");
        await page.keyboard.press("ArrowUp");

        expect(await divider.getAttribute("aria-orientation")).toBe("horizontal");
        expect((await geometry(page)).arrangement).toBe("stacked");
        expect(await savedColumn(page)).toMatchObject({ dock: "right", height: 220 });
      },
    );
  });

  it("refits Sessions when only the height changes and keeps both bodies usable", async () => {
    const keys = [KEY, "agent:main:neighbor"];
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1300, height: 400 } },
      async ({ page }) => {
        await seedChatSettings(page, suite.server.baseUrl, {
          navWidth: 400,
          sidebarSessionLayouts: {
            [KEY]: { ...savedPanel, columns: [{ ...savedPanel.columns[0]!, width: 260 }] },
          },
          chatSplitLayout: splitColumns(
            keys.map((key) => ({ key })),
            0,
          ),
        });
        await installMockGateway(page, {
          sessionKey: KEY,
          sessions: keys.map((key) => ({ key, label: key, kind: "direct", updatedAt: 1 })),
          featureMethods: ["chat.metadata", "chat.startup", "chat.history", "chat.send"],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, KEY));
        const collapsed = () =>
          page
            .locator(".shell")
            .evaluate((shell) => shell.classList.contains("shell--nav-collapsed"));
        await expect.poll(async () => (await geometry(page)).arrangement).toBe("beside");
        await expect.poll(collapsed).toBe(true);

        await page.setViewportSize({ width: 1300, height: 900 });
        await expect.poll(collapsed).toBe(false);
        await expect.poll(async () => (await geometry(page)).arrangement).toBe("stacked");

        for (const [height, arrangement] of [
          [430, "beside"],
          [519, "beside"],
          [520, "stacked"],
          [560, "stacked"],
          [660, "stacked"],
          [720, "stacked"],
        ] as const) {
          await page.setViewportSize({ width: 1300, height });
          await expect.poll(async () => (await geometry(page)).regionHeight).toBe(height);
          await expect.poll(async () => (await geometry(page)).arrangement).toBe(arrangement);
          if (arrangement === "stacked") {
            const measured = await geometry(page);
            expect(measured.panelHeight).toBeGreaterThanOrEqual(220);
            expect(measured.conversationHeight).toBeGreaterThanOrEqual(200);
          }
        }
      },
    );
  });
});
