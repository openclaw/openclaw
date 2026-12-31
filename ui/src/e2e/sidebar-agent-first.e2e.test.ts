import type { Page } from "playwright";
import { expect, it } from "vitest";
import type { AgentsListResult, GatewaySessionRow } from "../api/types.ts";
import {
  controlUiBundledSettingsStorageKey,
  installMockGateway,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import type { ControlUiSessionFixture } from "../test-helpers/control-ui-session-fixtures.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { expectText, seedStorage } from "./sidebar-assertions.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Agent-first sidebar geometry" });
const agentsList: AgentsListResult = {
  defaultId: "main",
  mainKey: "main",
  scope: "per-sender",
  agents: [
    { id: "main", name: "Engineering" },
    { id: "research", name: "Research and competitive intelligence" },
    { id: "writing", name: "Writing" },
    ...Array.from({ length: 30 }, (_, index) => ({
      id: `archive-${index}`,
      name: `Zeta archive ${index}`,
    })),
  ],
};
const rows: Array<GatewaySessionRow & ControlUiSessionFixture> = [
  {
    key: "agent:main:failure",
    kind: "direct",
    updatedAt: 1,
    status: "failed",
    lastRunError: "agent tool caller authority is no longer active",
    lastAssistantMessage: {
      text: "The template still needs a final review before sharing with the team.",
      timestamp: 1,
    },
  },
  {
    key: "agent:research:main",
    agentId: "research",
    isMain: true,
    kind: "direct",
    updatedAt: 2,
    unread: true,
  },
];

async function openRoster(page: Page, mode: "dark" | "light", width: number, sessions = rows) {
  await seedStorage(page, {
    [controlUiBundledSettingsStorageKey(suite.server.baseUrl)]: JSON.stringify({
      sidebarAgentsMode: "roster",
      railShortcuts: ["route:sessions", "route:systems"],
      navWidth: width,
      themeMode: mode,
    }),
  });
  await installMockGateway(page, {
    sessions,
    methodResponses: {
      "agents.list": agentsList,
      "agent.identity.get": {
        cases: agentsList.agents.map(({ id, name }) => ({
          match: { agentId: id },
          response: { agentId: id, name },
        })),
      },
    },
  });
  await page.goto(`${suite.server.baseUrl}chat`);
  await waitForControlUiRoute(page, { routeId: "chat" });
  return page.locator("openclaw-app-sidebar");
}

suite.define(() => {
  it.each([
    { mode: "dark", width: 258, touch: false },
    { mode: "light", width: 334, touch: true },
  ] as const)("lays out agent rows ($mode, $width px, touch=$touch)", ({ mode, width, touch }) =>
    suite.withPage(
      {
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { width: 1280, height: 900 },
        colorScheme: mode,
        hasTouch: touch,
      },
      async ({ page }) => {
        const sidebar = await openRoster(page, mode, width);
        const main = sidebar.locator('[data-agent-group="main"]');
        const roster = (part: string) => main.locator(`.sidebar-agent-roster__${part}`);
        const row = roster("row");
        const attention = roster('signals [data-session-attention="error"]');
        await main.waitFor({ state: "visible" });
        await expectText(roster("preview"), "The template still needs a final review");
        expect(
          await page.locator(".shell-nav").evaluate((el) => el.getBoundingClientRect().width),
        ).toBe(width + 52);

        const headerLocator = roster("header");
        const right = (box: { x: number; width: number }) => box.x + box.width;
        const center = (box: { y: number; height: number }) => box.y + box.height / 2;
        await page.mouse.move(640, 880);
        const restingHeader = (await headerLocator.boundingBox())!;
        const restingIcon = (await attention.boundingBox())!;
        const copy = (await roster("copy").boundingBox())!;
        expect(restingHeader.height).toBe(46);
        expect(Math.abs(center(restingIcon) - center(restingHeader))).toBeLessThanOrEqual(1);
        expect(restingIcon.x).toBeGreaterThanOrEqual(right(copy));
        expect(right(restingIcon)).toBeLessThanOrEqual(right(restingHeader));

        if (!touch) {
          await attention.hover();
          const tooltip = main.locator(".tooltip-surface[popover]:popover-open");
          await expectText(tooltip, "caller authority is no longer active");
          const icon = (await attention.boundingBox())!;
          const surface = (await tooltip.boundingBox())!;
          expect(surface.x).toBeGreaterThanOrEqual(right(icon));
          expect(surface.y).toBeLessThan(center(icon));
          expect(surface.y + surface.height).toBeGreaterThan(center(icon));
          await page.mouse.move(640, 880);
          await tooltip.waitFor({ state: "hidden" });
        }

        const researchRow = sidebar.locator(
          '[data-agent-group="research"] .sidebar-agent-roster__row',
        );
        const unreadHeader = sidebar.locator(
          '[data-agent-group="research"] .sidebar-agent-roster__header',
        );
        const followingHeader = sidebar.locator(
          '[data-agent-group="writing"] .sidebar-agent-roster__header',
        );
        await expect
          .poll(() => unreadHeader.getByRole("img", { name: "Unread", exact: true }).count())
          .toBe(1);
        await followingHeader.waitFor();
        await expect
          .poll(async () => {
            const unread = (await unreadHeader.boundingBox())!;
            return (await followingHeader.boundingBox())!.y - unread.y - unread.height;
          })
          .toBeGreaterThanOrEqual(0);
        const expectPadding = async (target: typeof row, value: string) =>
          expect(await target.evaluate((el) => getComputedStyle(el).paddingRight)).toBe(value);
        await expectPadding(researchRow, touch ? "32px" : "0px");
        expect(await headerLocator.getByRole("button", { name: /sessions for/i }).isVisible()).toBe(
          true,
        );
        await expectPadding(row, touch ? "0px" : "64px");
        if (!touch) {
          await researchRow.hover();
          await expectPadding(researchRow, "32px");
          await headerLocator.hover();
          await expectPadding(row, "0px");
        }
        const header = (await headerLocator.boundingBox())!;
        const actions = (await roster("actions").boundingBox())!;
        const icon = (await attention.boundingBox())!;
        expect(right(actions)).toBeLessThanOrEqual(right(header));
        expect(right(icon)).toBeLessThanOrEqual(actions.x);
        expect(Math.abs(center(icon) - center(header))).toBeLessThanOrEqual(1);
      },
    ),
  );
  it("restores a long agent window after contextual navigation", () =>
    suite.withPage(
      { viewport: { width: 1280, height: 900 }, colorScheme: "light", hasTouch: true },
      async ({ page }) => {
        const sidebar = await openRoster(
          page,
          "light",
          334,
          rows.filter((row) => row.isMain),
        );
        await sidebar.locator('[data-agent-group="research"] .session-unread-dot').waitFor();
        const scroller = sidebar.locator(".sidebar-shell__body");
        const savedScroll = await scroller.evaluate(async (element) => {
          element.scrollTop = element.scrollHeight;
          await new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          });
          return element.scrollTop;
        });
        expect(savedScroll).toBeGreaterThan(500);
        await sidebar.locator('[data-sidebar-entry="route:systems"] a').click();
        await waitForControlUiRoute(page, { routeId: "systems" });
        await page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            }),
        );
        await sidebar.locator('[data-sidebar-entry="route:sessions"] a').click();
        await waitForControlUiRoute(page, { routeId: "sessions" });
        await expect
          .poll(() => scroller.evaluate((element) => element.scrollTop))
          .toBe(savedScroll);
      },
    ));
});
