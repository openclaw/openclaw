import { expect, it } from "vitest";
import {
  waitForControlUiGatewayReady,
  waitForControlUiGatewayReconnecting,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import {
  controlUiBundledSettingsStorageKey,
  controlUiSessionUrl,
  installMockGateway,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { seedStorage } from "./sidebar-assertions.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Sidebar Home link" });
const main = "agent:main:main";
const notes = "agent:main:notes";

suite.define(() => {
  it.each(["chat", "dashboard"] as const)(
    "opens the main session's saved %s view with a click and in a new tab",
    (face) =>
      suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
        async ({ page }) => {
          await seedStorage(page, {
            [controlUiBundledSettingsStorageKey(suite.server.baseUrl)]: JSON.stringify({
              sidebarAgentsMode: "chip",
            }),
          });
          await installMockGateway(page, {
            sessions: [
              { key: main, kind: "direct", boardFace: face, updatedAt: 1 },
              { key: notes, kind: "direct", label: "Meeting notes", updatedAt: 2 },
            ],
          });
          await page.goto(`${suite.server.baseUrl}chat`);
          await waitForControlUiRoute(page, { routeId: "chat" });

          const sidebar = page.locator("openclaw-app-sidebar");
          const row = sidebar.locator(`[data-session-key="${notes}"] a`);
          await row.click();
          await sidebar.locator(`[data-session-key="${notes}"] a[aria-current="page"]`).waitFor();

          const home = sidebar.locator(".sidebar-home-link a");
          expect(await home.getAttribute("aria-current")).toBeNull();
          const newTab = new URL((await home.getAttribute("href"))!, page.url());
          await home.click();
          await sidebar.locator('.sidebar-home-link a[aria-current="page"]').waitFor();
          expect(await row.getAttribute("aria-current")).toBeNull();
          expect(new URL(page.url()).pathname).toBe(newTab.pathname);
          expect(newTab.pathname.split("/")).toContain(face);
        },
      ),
  );

  it.each(["active", "archived"] as const)(
    "opens the main session from the cached %s list while the Gateway reconnects",
    (filter) =>
      suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
        async ({ page }) => {
          await seedStorage(page, {
            [controlUiBundledSettingsStorageKey(suite.server.baseUrl)]: JSON.stringify({
              sidebarAgentsMode: "chip",
            }),
            "openclaw:sidebar:sessions:status-filter": filter,
          });
          const gateway = await installMockGateway(page, {
            sessionKey: notes,
            sessionArchiveFiltering: true,
            sessions: [
              { key: main, kind: "direct", updatedAt: 1 },
              {
                key: notes,
                kind: "direct",
                label: "Meeting notes",
                archived: filter === "archived",
                updatedAt: 2,
              },
            ],
          });
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, notes));
          await waitForControlUiGatewayReady(page);
          const home = page.locator("openclaw-app-sidebar .sidebar-home-link a");
          await home.waitFor();
          await gateway.setOnline(false);
          await waitForControlUiGatewayReconnecting(page);
          const newTab = new URL((await home.getAttribute("href"))!, page.url());
          await home.click();
          await expect.poll(() => new URL(page.url()).pathname).toBe(newTab.pathname);
          await page.locator('.sidebar-home-link a[aria-current="page"]').waitFor();
          expect(newTab.search).toBe("");
        },
      ),
  );
});
