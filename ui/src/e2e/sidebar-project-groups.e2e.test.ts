import { expect, it } from "vitest";
import { installMockGateway, waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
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
        const group = "Review queue";
        await installMockGateway(page, {
          sessionGroups: [group],
          sessions: [
            { key: "agent:main:main", label: "Home" },
            {
              key: "agent:main:release-checks",
              label: "Release checks",
              category: group,
              spawnedWorkspaceDir: "/workspace/OpenClaw",
            },
            {
              key: "agent:main:sidebar-polish",
              label: "Sidebar polish",
              category: group,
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
              category: group,
              spawnedWorkspaceDir: "/workspace/Crabbox",
            },
          ],
        });
        await page.goto(new URL("chat", suite.server.baseUrl).href);
        await waitForControlUiRoute(page, { routeId: "chat" });
        const sidebar = page.locator("openclaw-app-sidebar:visible");
        const openclaw = sidebar.locator('[data-session-section="project:/workspace/OpenClaw"]');
        const crabbox = sidebar.locator('[data-session-section="project:/workspace/Crabbox"]');
        const openclawGroup = openclaw.getByRole("button", { name: group, exact: true });
        const crabboxGroup = crabbox.getByRole("button", { name: group, exact: true });
        const openclawChat = openclaw.getByRole("link", { name: "Release checks" });
        const crabboxChat = crabbox.getByRole("link", { name: "Verify screenshot capture" });
        const toggle = page.getByRole("switch", { name: "Nest custom groups" });
        await chooseSidebarMenuOption(page, "Group by", "Project");
        await closeSidebarMenu(page);
        await openclawChat.waitFor();
        await crabboxChat.waitFor();
        expect(await openclawGroup.count()).toBe(0);
        await captureSidebarUiProof(suite, page, "project-flat.png");

        await openSidebarMenu(page);
        await toggle.click({ timeout: 5000 });
        await closeSidebarMenu(page);
        await openclawGroup.waitFor();
        await crabboxGroup.waitFor();
        await openclaw.getByRole("link", { name: "Triage notes" }).waitFor();
        await captureSidebarUiProof(suite, page, "project-nested.png");
        await openSidebarMenu(page);
        await captureSidebarUiProof(suite, page, "project-toggle.png");
        await closeSidebarMenu(page);

        await openclawGroup.click();
        await openclawChat.waitFor({ state: "hidden" });
        expect(await crabboxChat.isVisible()).toBe(true);
        await openclawGroup.click();
        await openclawChat.waitFor();
        await page.reload();
        await openclawGroup.waitFor();
        await crabboxGroup.waitFor();
        await openSidebarMenu(page);
        expect(await toggle.getAttribute("aria-checked")).toBe("true");
        await toggle.click();
        await closeSidebarMenu(page);
        await openclawGroup.waitFor({ state: "detached" });
        await openclawChat.waitFor();
      },
    );
  });
});
