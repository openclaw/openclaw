import { expect, it } from "vitest";
import { installMockGateway, waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
import { computedStyles } from "./config-composer-fixtures.test-support.ts";
import {
  captureSidebarUiProof,
  createSidebarCustomizationSuite,
} from "./sidebar-customization.test-support.ts";
import {
  chooseSidebarMenuOption,
  closeSidebarMenu,
  openSidebarMenu,
} from "./sidebar-session-menu.test-support.ts";

const suite = createSidebarCustomizationSuite("Project custom groups");

suite.define(() => {
  it("optionally splits each project by existing custom group and remembers the choice", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 1280, height: 820 } },
      async ({ page }) => {
        const groups = ["PRs", "PRS"];
        await installMockGateway(page, {
          sessionGroups: groups,
          sessions: [
            { key: "agent:main:main", label: "Home" },
            {
              key: "agent:main:release-checks",
              label: "Release checks",
              category: groups[0],
              spawnedWorkspaceDir: "/workspace/OpenClaw",
            },
            {
              key: "agent:main:sidebar-polish",
              label: "Sidebar polish",
              category: groups[1],
              spawnedWorkspaceDir: "/workspace/OpenClaw",
            },
            {
              key: "agent:main:triage-notes",
              label: "Triage notes",
              spawnedWorkspaceDir: "/workspace/OpenClaw",
            },
            {
              key: "agent:main:box-proof",
              label: "Verify screenshot capture",
              category: groups[0],
              spawnedWorkspaceDir: "/workspace/Crabbox",
            },
          ],
        });
        await page.goto(new URL("chat", suite.server.baseUrl).href);
        await waitForControlUiRoute(page, { routeId: "chat" });
        const sidebar = page.locator("openclaw-app-sidebar:visible");
        await chooseSidebarMenuOption(page, "Group by", "Custom groups");
        await closeSidebarMenu(page);
        for (const group of groups) {
          const label = sidebar
            .locator(`[data-session-section="category:${group}"]`)
            .getByRole("button", { name: group, exact: true })
            .locator(".sidebar-recent-sessions__label-text");
          await label.waitFor();
          expect(await computedStyles(label, ["text-transform"])).toEqual({
            "text-transform": "none",
          });
        }
        await captureSidebarUiProof(suite, page, "category-case-distinct.png");

        const openclaw = sidebar.locator('[data-session-section="project:/workspace/OpenClaw"]');
        const crabbox = sidebar.locator('[data-session-section="project:/workspace/Crabbox"]');
        const openclawGroups = groups.map((group) =>
          openclaw.getByRole("button", { name: group, exact: true }),
        );
        const crabboxGroup = crabbox.getByRole("button", { name: groups[0], exact: true });
        const openclawChat = openclaw.getByRole("link", { name: "Release checks" });
        const crabboxChat = crabbox.getByRole("link", { name: "Verify screenshot capture" });
        const toggle = page.getByRole("switch", { name: "Nest custom groups" });
        await chooseSidebarMenuOption(page, "Group by", "Project");
        await closeSidebarMenu(page);
        await openclawChat.waitFor();
        await crabboxChat.waitFor();
        for (const openclawGroup of openclawGroups) {
          expect(await openclawGroup.count()).toBe(0);
        }
        await captureSidebarUiProof(suite, page, "project-flat.png");

        await openSidebarMenu(page);
        await toggle.click({ timeout: 5000 });
        await closeSidebarMenu(page);
        for (const openclawGroup of openclawGroups) {
          await openclawGroup.waitFor();
          const label = openclawGroup.locator(".sidebar-recent-sessions__label-text");
          expect(await computedStyles(label, ["text-transform"])).toEqual({
            "text-transform": "none",
          });
        }
        await crabboxGroup.waitFor();
        await openclaw.getByRole("link", { name: "Triage notes" }).waitFor();
        await captureSidebarUiProof(suite, page, "project-nested-case-distinct.png");
        await openSidebarMenu(page);
        await captureSidebarUiProof(suite, page, "project-toggle.png");
        await closeSidebarMenu(page);

        await openclawGroups[0].click();
        await openclawChat.waitFor({ state: "hidden" });
        expect(await crabboxChat.isVisible()).toBe(true);
        await openclawGroups[0].click();
        await openclawChat.waitFor();
        await page.reload();
        for (const openclawGroup of openclawGroups) {
          await openclawGroup.waitFor();
        }
        await crabboxGroup.waitFor();
        await openSidebarMenu(page);
        expect(await toggle.getAttribute("aria-checked")).toBe("true");
        await toggle.click();
        await closeSidebarMenu(page);
        for (const openclawGroup of openclawGroups) {
          await openclawGroup.waitFor({ state: "detached" });
        }
        await openclawChat.waitFor();
      },
    );
  });
});
