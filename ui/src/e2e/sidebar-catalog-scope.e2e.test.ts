import path from "node:path";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import {
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { waitForMobileSidebarDrawerOpen } from "./session-management.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Sidebar catalog scope" });
const captureUiProof = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";

suite.define(() => {
  it.each([
    { width: 390, height: 844 },
    { width: 1280, height: 900 },
  ])("opens the final catalog session from its title at $width pixels", async (viewport) => {
    const mobile = viewport.width === 390;
    await suite.withPage(
      { viewport, hasTouch: mobile, locale: "en-US", reducedMotion: "reduce" },
      async ({ page }) => {
        const home = createControlUiSessionRow("agent:main:main", "Release planning", Date.now());
        const transcript = "Synthetic documentation review notes";
        const sessions = Array.from({ length: 21 }, (_, index) => ({
          threadId: "documentation-" + (index + 1),
          name:
            "Review " +
            (index + 1) +
            " · Documentation preview and contributor onboarding validation",
          status: "idle",
          archived: false,
          canContinue: true,
          canArchive: false,
          updatedAt: Date.now() - index * 60_000,
        }));
        const last = sessions.at(-1)!;
        const gateway = await installMockGateway(page, {
          sessions: [home],
          sessionKey: home.key,
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "sessions.catalog.list",
            "sessions.catalog.read",
          ],
          methodResponses: {
            "sessions.catalog.list": {
              catalogs: [
                {
                  id: "claude",
                  label: "Documentation review",
                  capabilities: { continueSession: true, archive: false },
                  hosts: [
                    {
                      hostId: "gateway:local",
                      kind: "gateway",
                      label: "Local catalog",
                      connected: true,
                      sessions,
                    },
                  ],
                },
              ],
            },
            "sessions.catalog.read": {
              hostId: "gateway:local",
              threadId: last.threadId,
              items: [{ type: "userMessage", text: transcript }],
            },
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, home.key));
        if (mobile) {
          await navigationDrawerToggle(page).tap();
          await waitForMobileSidebarDrawerOpen(page);
        }
        const list = page.locator(".sidebar-shell__body");
        const section = list.locator('[data-session-section="catalog:claude"]');
        await section.getByRole("button", { name: "Show more", exact: true }).click();
        await list.hover({ position: { x: 100, y: 200 } });
        await page.mouse.wheel(0, 5_000);
        await expect
          .poll(() => list.evaluate((el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 1))
          .toBe(true);
        const row = section.locator("[data-catalog-session-key]").filter({ hasText: last.name });
        const link = row.locator(".sidebar-recent-session__link");
        const label = row.locator(".sidebar-recent-session__name");
        const action = row.locator("[data-catalog-session-menu]");
        if (!mobile) {
          await link.hover();
        }
        const target = (await label.boundingBox())!;
        const x = mobile ? target.x + target.width - 4 : target.x + target.width / 2;
        const y = target.y + target.height / 2;
        if (captureUiProof) {
          await page.screenshot({
            path: path.join(suite.artifactDir, "catalog-title-" + viewport.width + ".png"),
            animations: "disabled",
          });
        }
        const menu = page.getByRole("menu", { name: "External session actions", exact: true });
        // The title is already painted; use a raw coordinate tap, not Playwright's retrying actionability.
        if (mobile) {
          await page.touchscreen.tap(x, y);
        } else {
          await page.mouse.click(x, y);
        }
        expect(
          await menu.isVisible(),
          "tapping the visible catalog title must not open its row menu",
        ).toBe(false);
        await expect.poll(() => new URL(page.url()).searchParams.get("thread")).toBe(last.threadId);
        await page.getByText(transcript, { exact: true }).waitFor();
        await gateway.waitForRequest("sessions.catalog.read", {
          match: { catalogId: "claude", threadId: last.threadId },
        });
        if (mobile) {
          await navigationDrawerToggle(page).tap();
          await waitForMobileSidebarDrawerOpen(page);
        }
        await action.scrollIntoViewIfNeeded();
        if (mobile) {
          await action.tap();
        } else {
          await action.click();
        }
        await menu.getByRole("menuitem", { name: "Open in OpenClaw", exact: true }).waitFor();
      },
    );
  });
  it("discovers and opens ordinary guest sessions without requesting the external catalog", async () => {
    const artifactDir = captureUiProof
      ? createControlUiE2eArtifactDir("sidebar-catalog-scope")
      : undefined;
    const viewport = { width: 1440, height: 900 };
    const context = await suite.newBrowserContext({
      viewport,
      ...(artifactDir ? { recordVideo: { dir: artifactDir, size: viewport } } : {}),
    });
    const page = await context.newPage();
    try {
      const key = "agent:main:visitor-notes";
      const gateway = await installMockGateway(page, {
        sessionKey: key,
        operatorScopes: ["operator.sessions.write"],
        featureMethods: [...defaultControlUiFeatureMethods, "sessions.catalog.list"],
        sessions: [createControlUiSessionRow(key, "Visitor notes", Date.now())],
        historyMessages: [
          { role: "assistant", content: [{ type: "text", text: "Welcome back." }] },
        ],
        methodResponses: {
          "sessions.catalog.list": {
            __mockError: { code: "INVALID_REQUEST", message: "missing scope: operator.read" },
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}new`);
      const sidebar = page.locator("openclaw-app-sidebar");
      const session = sidebar.locator(`[data-session-key="${key}"]`).first();
      await session.waitFor({ state: "visible" });
      if (artifactDir) {
        await page.screenshot({ path: path.join(artifactDir, "sidebar.png") });
      }
      expect((await gateway.getRequests("sessions.list")).length).toBeGreaterThan(0);
      expect(await gateway.getRequests("sessions.catalog.list")).toEqual([]);
      expect(await sidebar.getByRole("alert").count()).toBe(0);
      await session.click();
      await page.getByText("Welcome back.", { exact: true }).waitFor();
      expect(await gateway.getRequests("sessions.catalog.list")).toEqual([]);
      expect(await sidebar.getByRole("alert").count()).toBe(0);
      if (artifactDir) {
        await page.screenshot({ path: path.join(artifactDir, "opened-session.png") });
      }
    } finally {
      await suite.closeBrowserContext(context);
    }
  });
});
