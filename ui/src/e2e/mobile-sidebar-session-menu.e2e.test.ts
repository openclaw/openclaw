import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserContextOptions, Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiBundledGatewayUrl,
  controlUiBundledSettingsStorageKey,
  createControlUiMockSameOriginGatewayScript,
} from "../test-helpers/control-ui-e2e.ts";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import {
  createControlUiE2eSuite,
  type ControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import {
  actionOpacity,
  controlUiSessionUrl,
  createSessionManagementE2eSuite,
  installMockGateway,
  requireRecord,
  sessionsListResponse,
  waitForMobileSidebarDrawerOpen,
  waitForSessionRosterHydration,
} from "./session-management.test-support.ts";
import { runActiveSessionRevealScenario } from "./sidebar-active-session-reveal.test-support.ts";
import { seedSidebarSettings } from "./sidebar-contract.test-support.ts";

const suite = createSessionManagementE2eSuite();
const menuItem = (root: Page | Locator, name: string) =>
  root.getByRole("menuitem", { name, exact: true });
const noNestedMenus = async (root: Page | Locator) =>
  expect(await root.locator(".session-menu__panel [role='menu']").count()).toBe(0);
const part = (row: Locator, name: string) => row.locator(`.sidebar-recent-session__${name}`);
const widthOf = (item: Locator) =>
  item.evaluate((element) => element.getBoundingClientRect().width);
const pageOptions = (width: number, height: number, hasTouch: boolean): BrowserContextOptions => ({
  colorScheme: "dark",
  reducedMotion: "reduce",
  hasTouch,
  viewport: { width, height },
});
async function box(item: Locator) {
  const bounds = await item.boundingBox();
  expect(bounds, `visible bounds for ${item.toString()}`).not.toBeNull();
  return bounds!;
}

async function openDrawer(page: Page, wait = false) {
  const toggle = navigationDrawerToggle(page);
  if (wait) {
    await toggle.waitFor({ state: "visible", timeout: 10_000 });
  }
  await toggle.click();
  await waitForMobileSidebarDrawerOpen(page);
}

type Box = { x: number; y: number; width: number; height: number };
function expectHorizontalBounds(inner: Pick<Box, "x" | "width">, outer: Pick<Box, "x" | "width">) {
  expect(inner.x).toBeGreaterThanOrEqual(outer.x);
  expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width);
}

function expectVerticalBounds(inner: Pick<Box, "y" | "height">, outer: Pick<Box, "y" | "height">) {
  expect(inner.y).toBeGreaterThanOrEqual(outer.y);
  expect(inner.y + inner.height).toBeLessThanOrEqual(outer.y + outer.height);
}

function expectVerticalOverlap(first: Box, second: Box) {
  expect(first.y).toBeLessThanOrEqual(second.y + second.height);
  expect(first.y + first.height).toBeGreaterThanOrEqual(second.y);
}

async function expectSessionGeometry(row: Locator, multiline = false) {
  const button = await box(row.locator("[data-sidebar-session-menu]"));
  const bounds = await box(row);
  const title = await box(part(row, "name"));
  expect(title.x + title.width).toBeLessThanOrEqual(button.x);
  expectVerticalOverlap(button, title);
  if (multiline) {
    expect(button.width).toBeCloseTo(36, 4);
    expect(button.height).toBeCloseTo(44, 4);
    expect(title.x).toBeGreaterThanOrEqual(bounds.x);
    expectVerticalBounds(button, bounds);
  } else {
    expectHorizontalBounds(button, bounds);
    expect(button.width).toBe(36);
    expect(bounds.height).toBeCloseTo(44, 1);
  }
}

async function expectTwoLineTitleSpace(
  browserSuite: ControlUiE2eSuite,
  pointer: "fine" | "touch" | "hybrid",
  theme: "light" | "dark" = "dark",
) {
  await browserSuite.withPage(
    { ...pageOptions(1280, 800, pointer === "touch"), colorScheme: theme },
    async ({ page }) => {
      const key = "agent:main:two-line";
      const rootKey = `${key}-parent`;
      const childKey = `${key}-child`;
      const leafKey = `${key}-leaf`;
      const siblingKey = `${key}-sibling`;
      const otherLeafKey = `${key}-other-leaf`;
      const plainKey = `${key}-plain`;
      const plainChildKey = `${plainKey}-child`;
      const plainSiblingKey = `${plainKey}-sibling`;
      await page.addInitScript({ content: createControlUiMockSameOriginGatewayScript() });
      await page.addInitScript(
        ({ storage, gateway, theme: mode }) => {
          localStorage.setItem(`openclaw.control.currentGateway.v1:${gateway}`, gateway);
          localStorage.setItem(
            storage,
            JSON.stringify({ navWidth: 320, sidebarAgentsMode: "chip", themeMode: mode }),
          );
          localStorage.setItem("openclaw:sidebar:sessions:show-preview", "true");
        },
        {
          storage: controlUiBundledSettingsStorageKey(browserSuite.server.baseUrl),
          gateway: controlUiBundledGatewayUrl(browserSuite.server.baseUrl),
          theme,
        },
      );
      const preview = { unread: true, lastMessagePreview: "Ready for review" };
      await installMockGateway(page, {
        sessions: [
          sessionRow(key, "Two-line session", 1, preview),
          sessionRow(rootKey, "Parent", 1, { ...preview, childSessions: [childKey, siblingKey] }),
          sessionRow(childKey, "Child", 1, {
            spawnedBy: rootKey,
            childSessions: [leafKey, otherLeafKey],
          }),
          sessionRow(leafKey, "Leaf", 1, { spawnedBy: childKey }),
          sessionRow(siblingKey, "Sibling", 1, { spawnedBy: rootKey }),
          sessionRow(otherLeafKey, "Other leaf", 1, { spawnedBy: childKey }),
          sessionRow(plainKey, "Mac app onboarding flow testing", 1, {
            childSessions: [plainChildKey, plainSiblingKey],
          }),
          sessionRow(plainChildKey, "OAuth", 1, { spawnedBy: plainKey }),
          sessionRow(plainSiblingKey, "Workboard", 1, { spawnedBy: plainKey }),
        ],
      });
      await page.goto(controlUiSessionUrl(browserSuite.server.baseUrl, "agent:main:main"));
      await waitForSessionRosterHydration(page);
      await expect.poll(() => page.locator("html").getAttribute("data-theme-mode")).toBe(theme);
      const row = page.locator(`.sidebar-recent-session[data-session-key="${key}"]`);
      const name = part(row, "name"),
        badge = row.locator(".sidebar-session-indicator .session-unread-dot");
      await name.waitFor();
      await badge.waitFor();
      expect(await row.getAttribute("class")).not.toContain("--single-line");
      expect(
        await page.evaluate(() =>
          ["hover: hover", "pointer: coarse", "pointer: fine"].map(
            (q) => matchMedia(`(${q})`).matches,
          ),
        ),
      ).toEqual([pointer !== "touch", pointer !== "fine", pointer === "fine"]);
      const resting = await box(name),
        restingBadge = await box(badge);
      for (const activate of [() => row.hover(), () => part(row, "link").focus()]) {
        await page.mouse.move(1100, 700);
        await activate();
        const title = await box(name),
          actions = await box(row.locator(".session-row-actions"));
        expect(title.width).toBeGreaterThan(100);
        expect(actions.x - title.x - title.width).toBeGreaterThanOrEqual(-1);
        expect(actions.x - title.x - title.width).toBeLessThanOrEqual(12);
        expect(title.x).toBe(resting.x);
        expect(await box(badge)).toEqual(restingBadge);
        if (pointer === "fine") {
          const gap = actions.x - title.x - title.width;
          // Actions sit 2px inside the resting title edge, centered on the trailing column.
          expect(resting.width - title.width).toBeCloseTo(actions.width + gap + 2, 0);
        }
      }
      if (pointer !== "fine") {
        const menu = row.locator("[data-sidebar-session-menu]");
        await expect.poll(() => actionOpacity(menu)).toBe("1");
        const bounds = await box(row),
          center = bounds.y + bounds.height / 2;
        expect((await box(part(row, "subtitle"))).y).toBeGreaterThan(center);
        const target = await box(menu);
        expect(Math.abs(target.y + target.height / 2 - center)).toBeLessThanOrEqual(1);
      }
      for (const [parentKey, descendantKey] of [
        [rootKey, childKey],
        [childKey, leafKey],
        [plainKey, plainChildKey],
      ] as const) {
        const parent = page.locator(`[data-session-key="${parentKey}"]`);
        const child = page.locator(`[data-session-key="${descendantKey}"]`);
        const toggle = parent.locator("[data-child-session-toggle]");
        await page.mouse.move(1100, 700);
        await toggle.blur();
        expect(await parent.evaluate((element) => element.matches(":hover, :focus-within"))).toBe(
          false,
        );
        expect(await actionOpacity(toggle)).toBe("1");
        expect(
          await toggle.evaluate((element) => getComputedStyle(element).pointerEvents),
        ).not.toBe("none");
        expect(await toggle.locator(".sidebar-child-session-toggle__count").textContent()).toBe(
          "2",
        );
        if (parentKey !== rootKey) {
          expect(await parent.getAttribute("class")).toContain(
            "sidebar-recent-session--single-line",
          );
          const title = await box(part(parent, "title-row"));
          expect(title.x + title.width).toBeLessThanOrEqual((await box(toggle)).x);
        } else {
          expect(await parent.getAttribute("class")).not.toContain(
            "sidebar-recent-session--single-line",
          );
        }
        await toggle.focus();
        if ((await toggle.getAttribute("aria-expanded")) !== "true") {
          await page.keyboard.press("Enter");
        }
        await child.waitFor();
        await parent.hover();
        if (parentKey !== rootKey) {
          const title = await box(part(parent, "title-row"));
          expect(title.x + title.width).toBeLessThanOrEqual((await box(toggle)).x);
        }
        const actions = await box(parent.locator(".session-row-actions"));
        expect(actions.x + actions.width).toBeLessThanOrEqual((await box(toggle)).x);
        await toggle.click();
        await expect.poll(() => toggle.getAttribute("aria-expanded")).toBe("false");
        expect(await child.count()).toBe(0);
        await page.keyboard.press("Enter");
        await child.waitFor();
        await expect.poll(() => toggle.getAttribute("aria-expanded")).toBe("true");
      }
      await page.evaluate(() =>
        document.documentElement.style.setProperty("--control-ui-text-scale", "1.4"),
      );
      await expect
        .poll(() =>
          part(row, "details").evaluate(
            (element) =>
              element.previousElementSibling!.getBoundingClientRect().bottom -
              element.getBoundingClientRect().top,
          ),
        )
        .toBeLessThanOrEqual(0.5);
    },
  );
}

// Coarse pointers that can hover activate both shipped media-query branches.
const hybridSuite = createControlUiE2eSuite({
  name: "Control UI two-line sidebar titles with a hovering coarse pointer",
  browserLaunchOptions: {
    args: [
      "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=2,availablePointerTypes=6",
    ],
  },
});
hybridSuite.define(() => {
  it("keeps built two-line titles and nested disclosure controls clear during hover and focus", async () => {
    await expectTwoLineTitleSpace(hybridSuite, "hybrid");
  });
});

suite.define(() => {
  it.each([true, false])(
    "keeps tablet session titles readable with nested actions (touch=%s)",
    async (touch) => {
      await suite.withPage(pageOptions(1024, 1366, touch), async ({ page }) => {
        const parentKey = "agent:main:tablet-planning";
        const childKey = "agent:main:tablet-research";
        const leafKey = "agent:main:tablet-notes";
        await seedSidebarSettings(page, suite.server.baseUrl, {
          navWidth: 320,
          sidebarAgentsMode: "chip",
          themeMode: "dark",
        });
        await page.addInitScript(() =>
          localStorage.setItem("openclaw:sidebar:sessions:show-preview", "false"),
        );
        const gateway = await installMockGateway(page, {
          sessionKey: parentKey,
          sessions: [
            sessionRow(parentKey, "Plan the next release", 3, { childSessions: [childKey] }),
            sessionRow(childKey, "Investigate tablet navigation", 2, {
              spawnedBy: parentKey,
              childSessions: [leafKey],
            }),
            sessionRow(leafKey, "Summarize research notes", 1, { spawnedBy: childKey }),
          ],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, parentKey));
        await waitForSessionRosterHydration(page);
        const parent = page.locator(`[data-session-key="${parentKey}"]`);
        const child = page.locator(`[data-session-key="${childKey}"]`);
        const leaf = page.locator(`[data-session-key="${leafKey}"]`);
        for (const row of [parent, child]) {
          const toggle = row.locator("[data-child-session-toggle]");
          await toggle.waitFor();
          if ((await toggle.getAttribute("aria-expanded")) !== "true") {
            await toggle.click();
          }
        }
        await leaf.waitFor();
        await evaluateControlUiContext(
          page,
          (context, key) =>
            context.sessions.setPullRequestSummary(key, { numbers: [123], state: "open" }),
          parentKey,
        );
        await page.mouse.move(1010, 1350);
        await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          const frame = await takeControlUiScreenshotFrame(
            page,
            page.locator(".shell-nav"),
            [part(parent, "name"), part(child, "name"), part(leaf, "name")],
            { animations: "disabled" },
          );
          await writeFile(path.join(suite.artifactDir, `tablet-touch-${touch}.png`), frame.png);
        }
        for (const row of [parent, child, leaf]) {
          const title = await box(part(row, "name"));
          expect(title.width).toBeGreaterThan(100);
          if (touch) {
            expect(await row.locator("[data-sidebar-session-pin]").isVisible()).toBe(false);
            expect(await row.locator("[data-sidebar-session-archive]").isVisible()).toBe(false);
            const menu = row.locator("[data-sidebar-session-menu]");
            const target = await box(menu);
            expect(target.width).toBe(44);
            expect(target.height).toBe(44);
            expect(title.x + title.width).toBeLessThanOrEqual(target.x);
            const toggle = row.locator("[data-child-session-toggle]");
            if (await toggle.count()) {
              expect(target.x + target.width).toBeLessThanOrEqual((await box(toggle)).x);
            }
          } else {
            await row.hover();
            await expect
              .poll(() => actionOpacity(row.locator("[data-sidebar-session-archive]")))
              .toBe("1");
            expect(await row.locator("[data-sidebar-session-menu]").isVisible()).toBe(false);
          }
        }
        if (touch) {
          const menu = child.locator("[data-sidebar-session-menu]");
          await menu.focus();
          await page.keyboard.press("Enter");
          await menuItem(page, "Archive session").waitFor();
          await page.keyboard.press("Escape");
          await parent.locator("[data-sidebar-session-menu]").tap();
          await menuItem(page, "Pin session").waitFor();
          await menuItem(page, "Archive session").click();
          await page
            .getByRole("button", { name: "Archive only this session", exact: true })
            .click();
          await expect
            .poll(async () =>
              (await gateway.getRequests("sessions.patch")).some((request) => {
                const params = requireRecord(request.params);
                return params.key === parentKey && params.archived === true;
              }),
            )
            .toBe(true);
        }
      });
    },
  );

  it("reveals the full active path after direct navigation and browser history", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 1000 } }, ({ page }) =>
      runActiveSessionRevealScenario(page, suite.server.baseUrl),
    );
  });

  it.each([
    { pointer: "fine", theme: "light" },
    { pointer: "fine", theme: "dark" },
    { pointer: "touch", theme: "dark" },
  ] as const)(
    "keeps two-line titles and nested disclosure controls clear during hover and focus ($pointer, $theme)",
    async ({ pointer, theme }) => {
      await expectTwoLineTitleSpace(suite, pointer, theme);
    },
  );

  it.each(["coarse", "fine"] as const)(
    "keeps shortcut menus, colored session glyphs, and section labels usable in a %s pointer layout",
    async (pointer) => {
      await suite.withPage(pageOptions(390, 844, pointer === "coarse"), async ({ page }) => {
        const pinnedKey = "agent:main:release-plan";
        const groupedKey = "agent:main:review-notes";
        const gateway = await installMockGateway(page, {
          sessionKey: groupedKey,
          sessionGroups: ["Research", "Operations"],
          sessions: [
            sessionRow(pinnedKey, "Release planning", 3, { icon: "📌", color: "blue" }),
            sessionRow(groupedKey, "Review notes", 2, {
              category: "Research",
              icon: "🔬",
              color: "purple",
            }),
            sessionRow("agent:main:follow-up", "Follow-up", 1, { category: "Operations" }),
          ],
          controlUiTabs: [
            { id: "reports", pluginId: "reports", label: "Reports", icon: "chartBar" },
          ],
        });
        // Bind the UI to the same Gateway origin as the seeded preferences.
        await page.addInitScript({ content: createControlUiMockSameOriginGatewayScript() });
        await page.addInitScript(
          ({ key, gatewayUrl, railShortcuts }) => {
            localStorage.setItem(`openclaw.control.currentGateway.v1:${gatewayUrl}`, gatewayUrl);
            localStorage.setItem(key, JSON.stringify({ railShortcuts }));
          },
          {
            key: controlUiBundledSettingsStorageKey(suite.server.baseUrl),
            gatewayUrl: controlUiBundledGatewayUrl(suite.server.baseUrl),
            railShortcuts: ["route:cron", "route:sessions", "plugin:reports/reports"],
          },
        );
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, groupedKey));
        await openDrawer(page);
        const rail = page.locator(".sidebar-rail");
        const pinned = rail.locator('[data-sidebar-entry="route:sessions"]');
        const plugin = rail.locator('[data-sidebar-entry="plugin:reports/reports"]');
        const session = page.locator(
          '.sidebar-session-content .sidebar-recent-session[data-session-key="agent:main:release-plan"]',
        );
        const group = page.locator('[data-session-section="category:Research"]');
        await pinned.locator(".nav-item__icon").waitFor();
        await plugin.locator(".nav-item__icon").waitFor();
        await group.locator(".sidebar-recent-session").waitFor();
        await session.waitFor();
        // Rail pins are flat navigation refs; sessions and their actions stay in Sessions.
        expect(await rail.locator(".sidebar-recent-session").count()).toBe(0);
        for (const width of [320, 390, 768]) {
          await page.setViewportSize({ width, height: 844 });
          expect((await rail.boundingBox())?.width).toBe(49);
          for (const row of [pinned, plugin]) {
            const shortcut = row.getByRole("link");
            await row.hover();
            const [button, glyph] = await Promise.all([
              box(shortcut),
              box(row.locator(".session-glyph, .nav-item__icon").first()),
            ]);
            expect(button.width).toBeGreaterThanOrEqual(32);
            expect(button.height).toBeGreaterThanOrEqual(32);
            expectHorizontalBounds(glyph, button);
            expectVerticalBounds(glyph, button);
          }
          await expectSessionGeometry(session);
        }
        const toggle = group.locator(".sidebar-session-group-toggle");
        await toggle.click();
        await group.locator(".sidebar-recent-session").waitFor({ state: "hidden" });
        await toggle.click();
        await group.locator(".sidebar-recent-session").waitFor();
        expect(await gateway.getRequests("sessions.patch")).toEqual([]);
        expect(await gateway.getRequests("config.patch")).toEqual([]);
      });
    },
  );

  it.each(["coarse", "fine"] as const)(
    "keeps roster mobile menus clear of titles and child toggles with a %s pointer",
    async (pointer) => {
      const key = "agent:main:roster-parent";
      const childKey = "agent:main:roster-child";
      const title = "Investigate the long shared project session title";
      await suite.withPage(pageOptions(390, 650, pointer === "coarse"), async ({ page }) => {
        await seedSidebarSettings(page, suite.server.baseUrl, {
          sidebarAgentsMode: "roster",
          railShortcuts: [`session:${key}`],
        });
        await installMockGateway(page, {
          sessions: [
            sessionRow(key, title, 2, { childSessions: [childKey] }),
            sessionRow(childKey, "Child", 1, { spawnedBy: key }),
          ],
          sessionKey: key,
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
        await openDrawer(page, true);
        const row = page.locator(`[data-session-section="pinned"] [data-session-key="${key}"]`);
        await row.waitFor({ state: "visible" });
        expect(await row.getAttribute("class")).toContain("sidebar-recent-session--team");
        await page.mouse.move(389, 649);
        await expectSessionGeometry(row);
        const menu = row.locator("[data-sidebar-session-menu]");
        const toggle = row.locator("[data-child-session-toggle]");
        const menuBox = await box(menu);
        expect(menuBox.x + menuBox.width).toBeLessThanOrEqual((await box(toggle)).x);
        await (pointer === "coarse" ? menu.tap() : menu.click());
        await page.getByRole("menu", { name: `Actions for ${title}` }).waitFor();
      });
    },
  );

  it.each(["coarse", "fine"] as const)(
    "keeps mobile sidebar titles and menus usable with a %s pointer",
    async (pointer) => {
      const sessionKey = "agent:main:mobile-sidebar-menu";
      const plainKey = "agent:main:mobile-sidebar-long-title";
      const privateKey = "agent:main:mobile-sidebar-private";
      const overflowGroups = Array.from({ length: 24 }, (_, index) => `Team ${index + 1}`);
      await suite.withPage(pageOptions(390, 650, pointer === "coarse"), async ({ page }) => {
        await page.addInitScript(() => {
          localStorage.setItem("openclaw:sidebar:sessions:show-preview", "true");
        });
        await installMockGateway(page, {
          methodResponses: {
            "sessions.list": sessionsListResponse([
              sessionRow(sessionKey, "Mobile sidebar menu", Date.UTC(2026, 7, 19, 3), {
                category: "Research",
                lastMessagePreview: "Keep this second line visible during navigation",
              }),
              sessionRow(plainKey, "Investigate mobile sidebar title readability", 1, {
                category: "Research",
                color: "blue",
              }),
              sessionRow(privateKey, "Private planning and follow-up tasks", 0, {
                category: "Research",
                incognito: true,
              }),
            ]),
          },
          sessionGroups: ["Research", "Operations", "Planning", ...overflowGroups],
          sessionKey,
        });

        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await openDrawer(page, true);

        const row = page.locator(`[data-session-key="${sessionKey}"]`);
        await row.waitFor({ state: "visible" });
        await part(row, "subtitle").waitFor({ state: "visible" });
        expect(await row.getAttribute("class")).not.toContain(
          "sidebar-recent-session--single-line",
        );
        const title = part(row, "name");
        const titleWidth = () => widthOf(title);
        const restingWidth = await titleWidth();
        await page.mouse.move(389, 649);
        // Keep the drawer increase modest; reclaim reading space inside its rows.
        const drawerBox = await page.locator(".shell-nav").boundingBox();
        expect(drawerBox?.width).toBeGreaterThanOrEqual(330);
        expect(drawerBox?.width).toBeLessThanOrEqual(336);
        // Reserve one 36px menu target without starving the title beside the rail.
        expect(restingWidth).toBeGreaterThanOrEqual(180);
        const plainRow = page.locator(`[data-session-key="${plainKey}"]`);
        const plainTitle = part(plainRow, "name");
        await plainTitle.waitFor({ state: "visible" });
        expect(await widthOf(plainTitle)).toBeCloseTo(restingWidth, 1);
        expect(await part(plainRow, "details").isVisible()).toBe(false);
        await page
          .locator(`[data-session-key="${privateKey}"] .session-row-badge--incognito`)
          .waitFor({ state: "visible" });
        if (pointer === "fine") {
          await row.hover();
          expect(await titleWidth()).toBeCloseTo(restingWidth, 1);
          await page.mouse.move(389, 649);
          await part(row, "link").focus();
          expect(await titleWidth()).toBeCloseTo(restingWidth, 1);
        }
        expect(await row.locator("[data-sidebar-session-pin]").isVisible()).toBe(false);
        expect(await row.locator("[data-sidebar-session-archive]").isVisible()).toBe(false);
        const menuButton = row.locator("[data-sidebar-session-menu]");
        // Allow only roundoff from the drawer's translated box coordinates.
        await expectSessionGeometry(row, true);
        const toolbarGlyph = await box(
          page.locator(".sidebar-session-toolbar .sidebar-new-session svg"),
        );
        const toolbarCenter = toolbarGlyph.x + toolbarGlyph.width / 2;
        const groupActions = page.locator(
          '[data-session-section="category:Research"] .sidebar-recent-sessions__head .sidebar-session-group-actions svg',
        );
        for (const glyph of [menuButton.locator("svg"), groupActions.last()]) {
          const target = await box(glyph);
          expect(Math.abs(target.x + target.width / 2 - toolbarCenter)).toBeLessThanOrEqual(1);
        }
        // Empty metadata must not reserve a second row just for the menu.
        expect((await box(plainRow)).height).toBeCloseTo(44, 1);
        expect(
          await plainTitle.evaluate((element) => ({
            clipped: element.scrollWidth > element.clientWidth,
            overflow: getComputedStyle(element).textOverflow,
            fades: getComputedStyle(element).maskImage.includes("linear-gradient"),
          })),
        ).toEqual({ clipped: true, overflow: "clip", fades: true });
        await (pointer === "coarse" ? menuButton.tap() : menuButton.click());

        const menu = page.getByRole("menu", { name: "Actions for Mobile sidebar menu" });
        await menu.waitFor({ state: "visible" });
        await menuItem(page, "Pin session").waitFor();
        await menuItem(page, "Archive session").waitFor();

        await noNestedMenus(page.locator("openclaw-session-menu"));
        await page.getByRole("menuitem", { name: "Move to group" }).click();
        const back = page.getByRole("menuitem", { name: "Back" });
        await back.waitFor({ state: "visible" });
        await page.getByRole("menuitemradio", { name: "Operations" }).waitFor({ state: "visible" });
        await noNestedMenus(page.locator("openclaw-session-menu"));
        const menuBox = await box(menu);
        expectHorizontalBounds(menuBox, { x: 8, width: 374 });
        expectVerticalBounds(menuBox, { y: 8, height: 634 });
        const scroll = await menu.evaluate((element) => {
          element.scrollTop = element.scrollHeight;
          return {
            clientHeight: element.clientHeight,
            scrollHeight: element.scrollHeight,
            scrollTop: element.scrollTop,
          };
        });
        expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
        expect(scroll.scrollTop).toBeGreaterThan(0);
        expectVerticalBounds(await box(back), menuBox);
      });
    },
  );

  it.each([
    [390, 844],
    [1280, 900],
  ])("keeps the scrolled group menu controls reachable at %i×%i", async (width, height) => {
    const mobile = width === 390;
    const key = "agent:main:group-menu-scroll";
    const groups = Array.from(
      { length: 32 },
      (_, i) =>
        "Review stream " +
        String(i + 1).padStart(2, "0") +
        " — release and integration verification",
    );
    await suite.withPage(pageOptions(width, height, mobile), async ({ page }) => {
      await installMockGateway(page, {
        sessionKey: key,
        sessions: [sessionRow(key, "Release checklist", Date.now(), { category: groups[0] })],
        sessionGroups: groups,
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
      if (mobile) await openDrawer(page, true);
      const row = page.locator('openclaw-app-sidebar [data-session-key="' + key + '"]');
      if (mobile) await row.locator("[data-sidebar-session-menu]").tap();
      else await row.click({ button: "right" });
      const move = menuItem(page, "Move to group");
      if (mobile) await move.tap();
      else await move.hover();
      const search = page.locator(".session-menu__group-search input:visible");
      await search.waitFor();
      const menu = search.locator('xpath=ancestor::*[@role="menu"][1]');
      const end = menu.getByRole("menuitemradio", { name: groups.at(-1), exact: true });
      const back = menuItem(menu, "Back");
      await menu.hover();
      await page.mouse.wheel(0, 3000);
      await expect.poll(() => menu.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      const targets = mobile ? [back, search, end] : [search, end];
      await end.scrollIntoViewIfNeeded();
      if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
        const name = "group-menu-scroll-" + width;
        await page.screenshot({
          path: path.join(suite.artifactDir, name + ".png"),
          animations: "disabled",
        });
        const facts = await Promise.all(
          targets.map((target) =>
            target.evaluate((el) => {
              const bounds = el.getBoundingClientRect();
              const winner = document.elementFromPoint(
                bounds.x + bounds.width / 2,
                bounds.y + bounds.height / 2,
              );
              return {
                bounds: bounds.toJSON(),
                hit: el.contains(winner),
                winner: winner?.getAttribute("class"),
              };
            }),
          ),
        );
        await writeFile(
          path.join(suite.artifactDir, name + ".json"),
          JSON.stringify(facts, null, 2),
        );
      }
      for (const target of targets) {
        const hittable = await target.evaluate((el) => {
          const b = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
        });
        expect(hittable, target.toString()).toBe(true);
      }
      if (mobile) {
        await back.tap();
        await move.waitFor();
      } else {
        await search.fill("Review stream 32");
        await end.waitFor();
      }
    });
  });
});
