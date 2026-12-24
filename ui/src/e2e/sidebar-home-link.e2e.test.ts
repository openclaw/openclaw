import { expect, it } from "vitest";
import {
  controlUiBundledSettingsStorageKey,
  installMockGateway,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { seedStorage } from "./sidebar-assertions.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Sidebar Home link" });
const main = "agent:main:main";
const notes = "agent:main:notes";

suite.define(() =>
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
  ),
);
