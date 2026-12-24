import { expect, it } from "vitest";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import {
  captureUiProof,
  controlUiSessionUrl,
  createSessionManagementE2eSuite,
  installMockGateway,
  openSessionMenuSubmenu,
  waitForPatch,
} from "./session-management.test-support.ts";
import { chooseSidebarMenuOption, closeSidebarMenu } from "./sidebar-session-menu.test-support.ts";

const suite = createSessionManagementE2eSuite(true);
suite.define(() =>
  it("snoozes a nested conversation and wakes it without moving its parent", () =>
    suite.withPage(
      { viewport: { width: 1200, height: 800 }, colorScheme: "light", reducedMotion: "reduce" },
      async ({ page }) => {
        const parent = "agent:main:release-plan";
        const child = "agent:main:release-notes";
        const now = Date.now();
        const gateway = await installMockGateway(page, {
          sessionKey: parent,
          sessions: [
            sessionRow(parent, "Plan the release", now, { childSessions: [child] }),
            sessionRow(child, "Review release notes", now - 1000, {
              spawnedBy: parent,
              parentSessionKey: parent,
            }),
          ],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, parent));
        const row = (key: string) => page.locator('[data-session-key="' + key + '"]');
        await row(parent).locator("[data-child-session-toggle]").click();
        const openMenu = () =>
          row(child).locator(".sidebar-recent-session__link").click({ button: "right" });
        await openMenu();
        await page.getByRole("menuitem", { name: "Rename", exact: false }).first().waitFor();
        await captureUiProof(suite, page, "nested-session-menu.png");
        expect(await page.getByRole("menuitem", { name: "Snooze", exact: true }).count()).toBe(1);
        await openSessionMenuSubmenu(page, "Snooze");
        await page.getByRole("menuitem", { name: /^In 1 hour/ }).click();
        await waitForPatch(gateway, (p) => p.key === child && typeof p.snoozedUntil === "number");
        await expect.poll(() => row(child).count()).toBe(0);
        expect(await row(parent).isVisible()).toBe(true);
        await chooseSidebarMenuOption(page, "Status", "Snoozed");
        await closeSidebarMenu(page);
        await openMenu();
        await page.getByRole("menuitem", { name: /^Wake session/ }).click();
        await waitForPatch(gateway, (p) => p.key === child && p.snoozedUntil === null);
        await expect.poll(() => row(child).count()).toBe(0);
        await chooseSidebarMenuOption(page, "Status", "Active");
        await closeSidebarMenu(page);
        const toggle = row(parent).locator("[data-child-session-toggle]");
        if ((await toggle.getAttribute("aria-expanded")) === "false") {
          await toggle.click();
        }
        await row(child).waitFor();
        expect(await row(child).getAttribute("class")).toContain("sidebar-recent-session--child");
      },
    )),
);
