import { expect, it } from "vitest";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import {
  controlUiSessionUrl,
  createSessionManagementE2eSuite,
  installMockGateway,
  requireRecord,
  waitForPatch,
} from "./session-management.test-support.ts";

const suite = createSessionManagementE2eSuite();

suite.define(() => {
  it("detaches a visible chat from a private parent without sending its key", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const source = sessionRow("agent:main:dashboard:survivor", "Social posts", 42, {
          sidebarParentHidden: true,
          sharingRole: "owner",
        });
        const gateway = await installMockGateway(page, {
          sessions: [source],
          sessionKey: source.key,
          sessionInfo: source,
          operatorScopes: ["operator.sessions.read", "operator.sessions.write"],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, source.key));
        const row = page.locator(`.sidebar-recent-session[data-session-key="${source.key}"]`);
        await row.click({ button: "right" });
        const action = page.getByRole("menuitem", { name: "Move to top level", exact: true });
        await page.getByRole("menuitem").first().waitFor();
        expect(await action.count()).toBe(1);
        await action.click();
        const patch = await waitForPatch(
          gateway,
          (params) => params.key === source.key && params.sidebarRoot === true,
        );
        expect(patch.params).toMatchObject({
          expectedSidebarParentKey: { hiddenAt: source.updatedAt },
        });
        expect(patch.params).not.toHaveProperty("sidebarParentKey");
      },
    );
  });

  it("nests an existing session by dropping it on another row", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const child = sessionRow("agent:main:dashboard:draft", "Draft", 2);
        const parent = sessionRow("agent:main:dashboard:plan", "Plan", 1);
        const gateway = await installMockGateway(page, {
          sessions: [child, parent],
          sessionKey: child.key,
          sessionInfo: child,
        });
        const row = (key: string) =>
          page.locator(`.sidebar-recent-session[data-session-key="${key}"]`);
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, child.key));
        await row(child.key).dragTo(row(parent.key));
        const patch = await waitForPatch(gateway, (params) => params.key === child.key);
        expect(patch.params).toMatchObject({
          expectedSessionId: child.sessionId,
          sidebarParentKey: parent.key,
          expectedSidebarParentKey: null,
          expectedSidebarRoot: false,
        });
      },
    );
  });
  it.each(["admin", "session owner"])(
    "keeps the drag source still while promoting a nested conversation with a native pointer (%s)",
    async (access) => {
      const parentKey = "agent:main:promotion-parent";
      const childKey = "agent:main:promotion-child";
      const child = sessionRow(childKey, "Independent follow-up", 2, {
        sharingRole: "owner",
        parentSessionKey: parentKey,
        spawnedBy: parentKey,
      });
      const parent = sessionRow(parentKey, "Project discussion", 1, { childSessions: [childKey] });
      const context = await suite.browser.newContext({
        viewport: { width: 1280, height: 900 },
        serviceWorkers: "block",
      });
      const page = await context.newPage();
      const gateway = await installMockGateway(page, {
        sessions: [parent, child],
        ...(access === "session owner"
          ? { operatorScopes: ["operator.sessions.read", "operator.sessions.write"] }
          : {}),
        sessionKey: parentKey,
      });
      try {
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, parentKey));
        await page.locator('[data-child-session-toggle="' + parentKey + '"]').click();
        const row = page.locator('.sidebar-recent-session[data-session-key="' + childKey + '"]');
        await row.waitFor({ state: "visible" });
        expect(await row.getAttribute("draggable")).toBe("true");
        await page.evaluate(() => document.fonts.ready);
        const before = await row.boundingBox();
        expect(before).not.toBeNull();
        await page.mouse.move(before!.x + before!.width / 2, before!.y + before!.height / 2);
        await page.mouse.down();
        await page.mouse.move(before!.x + before!.width / 2 + 12, before!.y + before!.height / 2, {
          steps: 3,
        });
        const target = page.locator("[data-session-root-drop]");
        await target.waitFor({ state: "visible" });
        expect(await row.boundingBox()).toEqual(before);
        const destination = await target.boundingBox();
        expect(destination).not.toBeNull();
        await page.mouse.move(
          destination!.x + destination!.width / 2,
          destination!.y + destination!.height / 2,
          { steps: 5 },
        );
        await page.mouse.up();
        const patch = await waitForPatch(
          gateway,
          (params) => params.key === childKey && params.sidebarRoot === true,
        );
        expect(requireRecord(patch.params)).toMatchObject({
          key: childKey,
          expectedSessionId: child.sessionId,
          sidebarRoot: true,
        });
      } finally {
        await page.mouse.up();
        await context.close();
      }
    },
  );
});
