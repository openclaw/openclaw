import { expect, it } from "vitest";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import {
  captureUiProof,
  sessionsListResponse,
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
          visibleSidebarParentKey: null,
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
        await page.getByRole("menuitem", { name: "Move under session…", exact: true }).waitFor();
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
  it("keeps the previous placement when a touch move is refused", async () => {
    await suite.withPage(
      {
        viewport: { width: 400, height: 820 },
        hasTouch: true,
        isMobile: true,
        serviceWorkers: "block",
      },
      async ({ page }) => {
        const parent = sessionRow("agent:main:dashboard:planning", "Release planning", 1);
        const child = sessionRow("agent:main:dashboard:social", "Social posts", 2);
        const gateway = await installMockGateway(page, {
          sessions: [child, parent],
          sessionKey: child.key,
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, child.key));
        await navigationDrawerToggle(page).tap();
        const row = page.locator(`.sidebar-recent-session[data-session-key="${child.key}"]`);
        await row.locator("[data-sidebar-session-menu]").tap();
        await page.getByRole("menuitem", { name: "Move under session…", exact: true }).tap();
        const target = page
          .locator(".session-parent-picker")
          .getByRole("button", { name: "Release planning", exact: true });
        await target.waitFor();
        await captureUiProof(suite, page, "mobile-picker.png");
        await gateway.deferNext("sessions.patch", { key: child.key, sidebarParentKey: parent.key });
        await target.tap();
        await gateway.waitForRequest("sessions.patch", {
          match: { key: child.key, sidebarParentKey: parent.key },
        });
        await gateway.rejectDeferred("sessions.patch", {
          code: "INVALID_REQUEST",
          message: "Move refused",
        });
        await page
          .getByText(/Move refused/)
          .first()
          .waitFor();
        expect(
          await row.evaluate((el) => el.classList.contains("sidebar-recent-session--child")),
        ).toBe(false);
        await captureUiProof(suite, page, "mobile-refusal.png");
      },
    );
  });
  it("removes a promoted chat's parent breadcrumb after confirmation and on reload", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const parent = sessionRow("agent:main:dashboard:notes", "Release notes", 1);
        const source = sessionRow("agent:main:dashboard:social", "Social posts", 2, {
          parentSessionKey: parent.key,
          parentSessionId: parent.sessionId,
        });
        const gateway = await installMockGateway(page, {
          sessions: [source, { ...parent, childSessions: [source.key] }],
          sessionKey: source.key,
          sessionInfo: source,
        });
        const row = page.locator(`.sidebar-recent-session[data-session-key="${source.key}"]`);
        const crumb = page.locator(
          ".chat-pane-cache__pane--visible .chat-pane__header .chat-pane__parent-session",
        );
        const header = page.locator(".chat-pane-cache__pane--visible .chat-pane__header");
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, source.key));
        await crumb.getByText("Release notes", { exact: true }).waitFor();
        await captureUiProof(suite, page, "nested-before.png");
        await gateway.deferNext("sessions.patch", { key: source.key, sidebarRoot: true });
        await row.click({ button: "right" });
        await page.getByRole("menuitem", { name: "Move to top level", exact: true }).click();
        await gateway.waitForRequest("sessions.patch", {
          match: { key: source.key, sidebarRoot: true },
        });
        expect(await crumb.isVisible()).toBe(true);
        const promoted = { ...source, sidebarRoot: true };
        await gateway.setSessionsListResponse(sessionsListResponse([promoted, parent]));
        await gateway.resolveDeferred("sessions.patch", {
          ok: true,
          key: source.key,
          entry: promoted,
        });
        await crumb.waitFor({ state: "hidden" });
        await header.getByText("Social posts", { exact: true }).waitFor();
        await captureUiProof(suite, page, "promoted-after.png");
        await page.reload();
        await header.getByText("Social posts", { exact: true }).waitFor();
        await row.waitFor();
        expect(
          await row.evaluate((el) => el.classList.contains("sidebar-recent-session--child")),
        ).toBe(false);
        expect(await crumb.count()).toBe(0);
      },
    );
  });
  it.each(["drag", "menu", "between parents"] as const)(
    "places a chat under an existing session via %s and offers Undo",
    async (via) => {
      await suite.withPage(
        { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
        async ({ page }) => {
          const destination = sessionRow("agent:main:dashboard:planning", "Release planning", 5);
          const origin = sessionRow("agent:main:dashboard:notes", "Release notes", 1);
          const source = sessionRow(
            "agent:main:dashboard:social",
            "Social posts",
            2,
            via === "between parents"
              ? { parentSessionKey: origin.key, parentSessionId: origin.sessionId }
              : {},
          );
          const originRows =
            via === "between parents" ? [{ ...origin, childSessions: [source.key] }] : [];
          const gateway = await installMockGateway(page, {
            sessions: [source, destination, ...originRows],
            sessionKey: source.key,
            sessionInfo: source,
          });
          const row = (key: string) =>
            page.locator(`.sidebar-recent-session[data-session-key="${key}"]`);
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, source.key));
          await row(source.key).waitFor();
          await row(destination.key).waitFor();
          await gateway.deferNext("sessions.patch", {
            key: source.key,
            sidebarParentKey: destination.key,
          });
          if (via !== "menu") {
            await captureUiProof(suite, page, "before-move.png");
            await row(source.key).dragTo(row(destination.key));
          } else {
            await row(source.key).click({ button: "right" });
            await page.getByRole("menuitem", { name: "Move under session…", exact: true }).click();
            const picker = page.locator(".session-parent-picker");
            await picker.getByRole("searchbox").fill("planning");
            const button = picker.getByRole("button", { name: "Release planning", exact: true });
            await button.waitFor();
            await captureUiProof(suite, page, "move-picker.png");
            await button.click();
          }
          await gateway.waitForRequest("sessions.patch", {
            match: {
              key: source.key,
              sidebarParentKey: destination.key,
              expectedSessionId: source.sessionId,
            },
          });
          const moved = { ...source, sidebarParentKey: destination.key, sidebarRoot: false };
          await gateway.setSessionsListResponse(
            sessionsListResponse([
              moved,
              { ...destination, sidebarChildSessions: [source.key] },
              ...originRows,
            ]),
          );
          await gateway.resolveDeferred("sessions.patch", {
            ok: true,
            key: source.key,
            entry: moved,
          });
          const nested = page.locator(
            `.sidebar-recent-session--child[data-session-key="${source.key}"]`,
          );
          await nested.waitFor();
          await page
            .locator(".chat-pane__parent-session")
            .getByText("Release planning", { exact: true })
            .waitFor();
          await captureUiProof(suite, page, `after-move-${via}.png`);
          await gateway.deferNext("sessions.patch", { key: source.key, sidebarParentKey: null });
          await page.getByRole("button", { name: "Undo", exact: true }).click();
          await gateway.waitForRequest("sessions.patch", {
            match: {
              key: source.key,
              sidebarParentKey: null,
              expectedSidebarParentKey: destination.key,
            },
          });
          await gateway.setSessionsListResponse(
            sessionsListResponse([source, destination, ...originRows]),
          );
          await gateway.resolveDeferred("sessions.patch", {
            ok: true,
            key: source.key,
            entry: source,
          });
          if (via === "between parents") {
            await page
              .locator(".chat-pane__parent-session")
              .getByText("Release notes", { exact: true })
              .waitFor();
          } else {
            await nested.waitFor({ state: "hidden" });
            await row(source.key).waitFor();
            await page.locator(".chat-pane__parent-session").waitFor({ state: "hidden" });
          }
        },
      );
    },
  );
  it.each(["default", "session owner"] as const)(
    "keeps the drag source still during native promotion as %s",
    async (access) => {
      const parentKey = "agent:main:promotion-parent";
      const childKey = "agent:main:promotion-child";
      const child = sessionRow(childKey, "Independent follow-up", 2, {
        parentSessionKey: parentKey,
        spawnedBy: parentKey,
        ...(access === "session owner" ? { sharingRole: "owner" as const } : {}),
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
        if (access === "session owner") {
          await row.click({ button: "right" });
          const promote = page.getByRole("menuitem", { name: "Move to top level" });
          await promote.waitFor();
          expect(await promote.isEnabled()).toBe(true);
          await page.keyboard.press("Escape");
          await promote.waitFor({ state: "hidden" });
        }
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
