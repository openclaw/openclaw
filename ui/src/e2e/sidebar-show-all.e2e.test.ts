import { expect, it } from "vitest";
import type { AgentsListResult } from "../api/types.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { installMockGateway, waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
import type { ControlUiSessionFixture } from "../test-helpers/control-ui-session-fixtures.ts";
import { polledAttribute, polledCount, polledVisible } from "./chat-presentation.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { captureSidebarUiProof } from "./sidebar-customization.test-support.ts";
import { chooseSidebarOwner } from "./sidebar-session-menu.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Show all agents sidebar navigation" });
const agentsList: AgentsListResult = {
  defaultId: "main",
  mainKey: "main",
  scope: "per-sender",
  agents: [
    { id: "main", name: "Harbor" },
    { id: "research", name: "Research" },
  ],
};

suite.define(() => {
  it("shows regular session rows by agent without leaving the open chat", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, locale: "en-US" },
      async ({ page }) => {
        const sessions: ControlUiSessionFixture[] = [
          {
            key: "agent:main:release",
            kind: "direct",
            displayName: "Release checklist",
            updatedAt: 3,
          },
          {
            key: "agent:research:notes",
            kind: "direct",
            displayName: "Research notes",
            updatedAt: 2,
          },
          {
            key: "agent:main:handoff",
            kind: "direct",
            displayName: "Launch handoff",
            updatedAt: 1,
            participants: [
              { identity: { type: "agent", id: "main" } },
              { identity: { type: "agent", id: "research" } },
            ],
          },
        ];
        await installMockGateway(page, {
          sessions,
          methodResponses: { "agents.list": agentsList },
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        await waitForControlUiRoute(page, { routeId: "chat" });
        const sidebar = page.locator("openclaw-app-sidebar");
        await sidebar.locator(".sidebar-agent-card__main").click();
        await page.getByRole("menuitem", { name: "Show all", exact: true }).click();
        const harbor = sidebar.locator('[data-agent-group="main"]');
        const research = sidebar.locator('[data-agent-group="research"]');
        const multi = sidebar.locator('[data-session-section="agent:multi"]');
        await harbor.getByRole("link", { name: /Release checklist/ }).waitFor();
        const researchRow = research.getByRole("link", { name: /Research notes/ });
        await researchRow.waitFor();
        await multi.getByRole("button", { name: "Multi-agent", exact: true }).waitFor();
        await multi.getByRole("link", { name: /Launch handoff/ }).waitFor();
        await polledCount(sidebar.getByRole("link", { name: /Launch handoff/ })).toBe(1);
        await waitForControlUiRoute(page, { routeId: "chat" });
        await captureSidebarUiProof(suite, page, "show-all-grouped-sessions.png");

        const toggle = research.getByRole("button", { name: "Sessions for Research" });
        await toggle.click();
        await polledVisible(researchRow).toBe(false);
        await toggle.click();
        await researchRow.click();
        await expect
          .poll(() => page.evaluate(() => window.openclawControlUi?.snapshot().sessionKey))
          .toBe("agent:research:notes");
      },
    );
  });
  it("shows all agents from empty My sessions and other panels, including re-selection and reload", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, locale: "en-US" },
      async ({ page }) => {
        await installMockGateway(page, {
          sessions: [],
          presenceUsers: [{ self: true, id: "profile-riley", name: "Riley" }],
          methodResponses: {
            "sessions.list": {
              ts: Date.now(),
              path: "",
              count: 0,
              sessions: [],
              defaults: { model: null, modelProvider: null, contextTokens: null },
              owners: [
                { type: "human", id: "profile-riley", label: "Riley" },
                { type: "human", id: "profile-devon", label: "Devon" },
              ],
            },
            "agents.list": agentsList,
            "chat.startup": {
              agentsList,
              messages: [],
              metadata: { models: [] },
              sessionId: "session:agent:main:main",
              thinkingLevel: null,
            },
          },
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        await waitForControlUiRoute(page, { routeId: "chat" });
        const sidebar = page.locator("openclaw-app-sidebar");
        const switcher = sidebar.locator(
          ".sidebar-agent-card__main, .sidebar-workspace-header__main",
        );
        await switcher.waitFor();
        const ownerTitle = sidebar.locator("#sidebar-session-owner-title");
        const groups = sidebar.locator("[data-agent-group]");
        const sessionTab = sidebar.locator('[data-navigation-view="sessions"]');
        const shellClass = () => polledAttribute(page.locator(".shell"), "class");
        await chooseSidebarOwner(page, "owner:profile-riley");
        await sidebar.getByText("No active sessions match this filter", { exact: true }).waitFor();
        expect(await ownerTitle.textContent()).toContain("My sessions");
        await captureSidebarUiProof(suite, page, "empty-my-sessions.png");
        let routeId: "chat" | "activity" = "chat";
        for (const panel of ["sessions", "online", "collapsed"] as const) {
          if (panel === "online") {
            await sidebar.locator('[data-navigation-view="online"]').click();
            routeId = "activity";
            await waitForControlUiRoute(page, { routeId });
          }
          if (panel === "collapsed") {
            await page.keyboard.press("ControlOrMeta+B");
            await shellClass().toContain("shell--nav-collapsed");
          }
          await switcher.click();
          await page.getByRole("menuitem", { name: "Show all", exact: true }).click();
          await waitForControlUiRoute(page, { routeId });
          await shellClass().not.toContain("shell--nav-collapsed");
          await polledAttribute(sessionTab, "aria-pressed").toBe("true");
          await expect
            .poll(() =>
              groups.evaluateAll((items) =>
                items.map((group) => group.getAttribute("data-agent-group")),
              ),
            )
            .toEqual(["main", "research"]);
          await polledVisible(groups.first()).toBe(true);
          expect(await ownerTitle.textContent()).toContain("My sessions");
          if (panel === "sessions") {
            await captureSidebarUiProof(suite, page, "all-agents-empty-my-sessions.png");
            await page.reload();
            await waitForControlUiRoute(page, { routeId: "chat" });
            await polledCount(groups).toBe(2);
          }
        }
      },
    );
  });
  it("lines agent header actions up with pinned session actions", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, locale: "en-US" },
      async ({ page }) => {
        const sessions: ControlUiSessionFixture[] = [
          { key: "agent:main:pinned", kind: "direct", displayName: "Pinned plan", updatedAt: 2 },
          {
            key: "agent:research:notes",
            kind: "direct",
            displayName: "Research notes",
            updatedAt: 1,
          },
        ];
        await installMockGateway(page, {
          sessions,
          methodResponses: { "agents.list": agentsList },
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        await waitForControlUiRoute(page, { routeId: "chat" });
        await evaluateControlUiContext(
          page,
          ({ navigation }, entries) => navigation.update({ sidebarEntries: entries }),
          ["session:agent:main:pinned"],
        );
        const sidebar = page.locator("openclaw-app-sidebar");
        await sidebar.locator(".sidebar-agent-card__main").click();
        await page.getByRole("menuitem", { name: "Show all", exact: true }).click();
        const pinned = sidebar.locator(
          '[data-session-section="pinned"] .sidebar-recent-session[data-session-key="agent:main:pinned"]',
        );
        await pinned.hover();
        const rowIcons = [/^Unpin session/, /^Archive session/].map((name) =>
          pinned.getByRole("button", { name }).locator("svg"),
        );
        await polledVisible(rowIcons[1]).toBe(true);
        const header = sidebar.locator(
          '[data-agent-group="research"] .sidebar-agent-roster__header',
        );
        const headerIcons = [
          header.getByRole("button", { name: "Options for Research" }).locator("svg"),
          header.getByRole("button", { name: "Sessions for Research" }).locator("svg"),
        ];
        const box = async (locator: typeof header) => (await locator.boundingBox())!;
        const headerBox = await box(header);
        for (const index of [0, 1]) {
          const rowIcon = await box(rowIcons[index]);
          const headerIcon = await box(headerIcons[index]);
          expect(Math.abs(headerIcon.x - rowIcon.x)).toBeLessThanOrEqual(0.5);
          expect(
            Math.abs(headerIcon.y + headerIcon.height / 2 - (headerBox.y + headerBox.height / 2)),
          ).toBeLessThanOrEqual(0.5);
        }
      },
    );
  });
});
