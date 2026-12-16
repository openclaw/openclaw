import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import {
  createSessionManagementE2eSuite,
  controlUiSessionUrl,
  installMockGateway,
  sessionsListResponse,
} from "./session-management.test-support.ts";
import { chooseSidebarOwner } from "./sidebar-session-menu.test-support.ts";

const suite = createSessionManagementE2eSuite();
const key = "agent:main:reliability";

suite.define(() => {
  it.for([
    { scope: "operator.admin", offPage: false },
    { scope: "operator.sessions.read", offPage: false },
    { scope: "operator.sessions.read", offPage: true },
  ])(
    "moves personal pins without changing rail shortcuts or shared groups ($scope; off-page: $offPage)",
    async ({ scope, offPage }) => {
      await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
        const keys = [key, "agent:main:release", "agent:main:research"];
        const pins = keys.map((sessionKey, index) =>
          createControlUiSessionRow(
            sessionKey,
            ["Reliability Tracker", "Release checklist", "Research notes"][index]!,
            Date.now() - index * 1000,
          ),
        );
        const selected = offPage
          ? createControlUiSessionRow("agent:main:selected", "Selected chat", Date.now())
          : pins[0]!;
        const gateway = await installMockGateway(page, {
          sessionKey: selected.key,
          operatorScopes: [scope],
          sessions: offPage ? [selected, ...pins] : pins,
          methodResponses: {
            "sessions.list": sessionsListResponse(offPage ? [selected] : pins),
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, selected.key));
        if (offPage) {
          // Seed saved references through their owner; their rows are absent from sessions.list.
          await evaluateControlUiContext(
            page,
            ({ navigation }, entries) => navigation.update({ sidebarEntries: entries }),
            keys.map((sessionKey) => `session:${sessionKey}`),
          );
        }
        const sidebar = page.locator("openclaw-app-sidebar");
        const row = (sessionKey: string) =>
          sidebar.locator(`.sidebar-recent-session[data-session-key="${sessionKey}"]`);
        if (!offPage) {
          for (const sessionKey of keys) {
            await row(sessionKey).hover();
            await row(sessionKey).getByRole("button", { name: "Pin session", exact: true }).click();
            await row(sessionKey)
              .getByRole("button", { name: "Unpin session", exact: true })
              .waitFor();
          }
        }
        const pinned = sidebar.locator('[data-session-section="pinned"]');
        const pinOrder = () =>
          pinned
            .locator(".sidebar-recent-session")
            .evaluateAll((rows) => rows.map((element) => element.getAttribute("data-session-key")));
        await expect.poll(pinOrder).toEqual(keys);
        const rail = sidebar.locator(".sidebar-rail__pins");
        await row(key).dragTo(rail);
        const shortcut = rail.locator(`[data-sidebar-entry="session-rail:${key}"]`);
        await shortcut.waitFor();
        await row(keys[2]!).dragTo(row(key), { targetPosition: { x: 80, y: 4 } });
        await expect.poll(pinOrder).toEqual([keys[2], key, keys[1]]);
        const target = row(keys[1]!);
        const height = await target.evaluate((element) => element.getBoundingClientRect().height);
        await row(key).dragTo(target, { targetPosition: { x: 80, y: height - 4 } });
        const expected = [keys[2], keys[1], key];
        await expect.poll(pinOrder).toEqual(expected);
        // Dropping on itself must not bubble to a container and append the pin.
        await row(keys[2]!).dragTo(row(keys[2]!), { targetPosition: { x: 80, y: 4 } });
        expect(await pinOrder()).toEqual(expected);
        await page.reload();
        await expect.poll(pinOrder).toEqual(expected);
        if (offPage) {
          await row(key).dragTo(
            sidebar.locator('[data-session-section="ungrouped"] .sidebar-recent-sessions__head'),
          );
          await expect.poll(pinOrder).toEqual([keys[2], keys[1]]);
        }
        expect(await shortcut.count()).toBe(1);
        expect(await gateway.getRequests("sessions.patch")).toEqual([]);
        expect(await gateway.getRequests("sessions.groups.put")).toEqual([]);
      });
    },
  );
  it("opens an off-page pin in its saved Dashboard view on a phone", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, hasTouch: true },
      async ({ page }) => {
        const pin = createControlUiSessionRow(
          "agent:main:dashboard:764afcea-290c-4f4a-9f1f-c210b7631827",
          "Release checklist",
          1,
          { boardFace: "dashboard" },
        );
        const current = createControlUiSessionRow(key, "Current conversation", 2);
        await installMockGateway(page, {
          sessionKey: current.key,
          sessions: [current, pin],
          methodResponses: { "sessions.list": sessionsListResponse([current]) },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, current.key));
        await evaluateControlUiContext(
          page,
          ({ navigation }, entry) => navigation.update({ sidebarEntries: [entry] }),
          `session:${pin.key}`,
        );
        await navigationDrawerToggle(page).tap();
        const link = page.locator(
          `[data-session-section="pinned"] [data-session-key="${pin.key}"] a`,
        );
        await link.waitFor();
        const href = await link.getAttribute("href");
        expect(href).toMatch(/^\/dashboard\/main\//);
        await link.tap();
        await page.waitForURL(
          (url) => url.pathname.split("/").pop() === href?.split("/").pop() && !url.search,
        );
        expect(new URL(page.url()).pathname).toBe(href);
      },
    );
  });

  const scopes = ["operator.read", "operator.write"];
  it.for(scopes)("keeps excluded Involving me chats pinned (%s)", async (scope) => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const viewer = { type: "human", id: "viewer", label: "Viewer" } as const;
      const owner = { type: "human", id: "owner", label: "Owner" } as const;
      const current = createControlUiSessionRow("agent:main:current", "My chat", 2, {
        owner: { actor: viewer },
      });
      const pin = createControlUiSessionRow(key, "Readable chat", 1, {
        owner: { actor: owner },
        hiddenFromInvolvingMe: false,
        participants: [],
      });
      const gateway = await installMockGateway(page, {
        sessionKey: current.key,
        operatorScopes: [scope],
        sessions: [current, pin],
        presenceUsers: [{ id: viewer.id, name: viewer.label, self: true }],
        methodResponses: {
          "sessions.list": { ...sessionsListResponse([current]), owners: [viewer, owner] },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, current.key));
      await chooseSidebarOwner(page, "involving-me");
      await gateway.waitForRequest("sessions.list", { match: { involvingMe: true } });
      await evaluateControlUiContext(
        page,
        ({ navigation }, entry) => navigation.update({ sidebarEntries: [entry] }),
        `session:${key}`,
      );
      const pinned = page.locator(`[data-session-section="pinned"] [data-session-key="${key}"]`);
      await pinned.dragTo(
        page.locator('[data-session-section="ungrouped"] .sidebar-recent-sessions__head'),
      );
      await page.reload();
      await pinned.waitFor();
    });
  });
});
