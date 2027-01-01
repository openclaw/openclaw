import { expect as expectBrowser } from "playwright/test";
import { expect, it } from "vitest";
import { SIDEBAR_SESSION_ROSTER_LIMIT } from "../../../src/shared/session-list-limits.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { ownerRoster, sessionsList } from "./session-ownership-fixtures.test-support.ts";
import { selectAllSidebarSessions } from "./sidebar-navigation.test-support.ts";
import { seedSidebarOwnerFilter } from "./sidebar-session-menu.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI owner-first session roster" });
const rosterMatch = { includeGlobal: true, ownerFirst: true };
const mineMatch = { includeGlobal: true, ownerId: "profile-ada" };
const rosterParams = { ownerFirst: true, limit: SIDEBAR_SESSION_ROSTER_LIMIT };

suite.define(() => {
  it("hydrates the owner-first roster separately from the event subscription", async () => {
    const context = await suite.browser.newContext({ viewport: { height: 800, width: 1200 } });
    const page = await context.newPage();
    await seedSidebarOwnerFilter(
      page,
      suite.server?.baseUrl ?? "",
      "profile-ada",
      "owner:profile-ada",
    );
    const rosterResponse = sessionsList(undefined, false, { categories: false });
    const gateway = await installMockGateway(page, {
      heldRequests: [
        { method: "sessions.list", match: rosterMatch },
        { method: "sessions.list", match: mineMatch },
      ],
      presenceUsers: [{ self: true, id: "profile-ada", name: "Ada" }],
      sessionKey: "agent:main:ada",
      methodResponses: { "sessions.list": rosterResponse },
    });

    try {
      await page.goto(`${suite.server?.baseUrl ?? ""}chat/main/~key/ada`);
      expect((await gateway.waitForRequest("sessions.subscribe")).params).toEqual({});
      const roster = await gateway.waitForRequest("sessions.list", { match: rosterMatch });
      expect(roster.params).toMatchObject(rosterParams);
      const adaRow = page.locator('.sidebar-recent-session[data-session-key="agent:main:ada"]');
      const bobSelector = '.sidebar-recent-session[data-session-key="agent:main:bob"]';
      const bobRow = page.locator(bobSelector);
      await expect.poll(() => adaRow.count()).toBe(1);
      await expect.poll(() => bobRow.count()).toBe(0);
      expect(await gateway.getRequests("sessions.list", rosterMatch)).toHaveLength(1);

      const sawBob = await page.evaluateHandle((selector) => {
        let appeared = false;
        const observer = new MutationObserver(() => {
          if (document.querySelector(selector)) {
            appeared = true;
            observer.disconnect();
          }
        });
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributeFilter: ["data-session-key"],
        });
        return () => {
          observer.disconnect();
          return appeared;
        };
      }, bobSelector);
      await gateway.resolveDeferred("sessions.list", undefined, { match: rosterMatch });
      const mineRoster = await gateway.waitForRequest("sessions.list", { match: mineMatch });
      expect(mineRoster.params).not.toHaveProperty("ownerFirst");
      expect(mineRoster.params).toMatchObject({ limit: SIDEBAR_SESSION_ROSTER_LIMIT });
      await gateway.resolveDeferred(
        "sessions.list",
        ownerRoster([{ ...rosterResponse.sessions[0], label: "Ada notes" }], rosterResponse.owners),
        { match: mineMatch },
      );
      await expectBrowser(adaRow.filter({ hasText: "Ada notes" })).toBeVisible();
      expect(await sawBob.evaluate((finish) => finish())).toBe(false);
      expect(await bobRow.count()).toBe(0);
      expect(await gateway.getRequests("sessions.list", rosterMatch)).toHaveLength(1);
      expect(await gateway.getRequests("sessions.list", mineMatch)).toHaveLength(1);
      expect(await gateway.getRequests("sessions.list", { includeGlobal: true })).toHaveLength(2);
      await selectAllSidebarSessions(page);
      const allRoster = await gateway.waitForRequest("sessions.list", {
        after: 1,
        match: rosterMatch,
      });
      expect(allRoster.params).toMatchObject(rosterParams);
      expect(allRoster.params).not.toHaveProperty("ownerId");
      await expectBrowser(bobRow.filter({ hasText: "Bob operations" })).toBeVisible();
      await expectBrowser(adaRow.filter({ hasText: "Ada research" })).toBeVisible();
      expect(await gateway.getRequests("sessions.list", rosterMatch)).toHaveLength(2);
      expect(await gateway.getRequests("sessions.list", mineMatch)).toHaveLength(1);
      expect(await gateway.getRequests("sessions.list", { includeGlobal: true })).toHaveLength(3);
    } finally {
      await context.close();
    }
  });
});
