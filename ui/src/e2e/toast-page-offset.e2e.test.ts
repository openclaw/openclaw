import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect as expectBrowser } from "playwright/test";
import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { takeControlUiViewportScreenshot } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { closeChatDetails, openChatDetails } from "./chat-details.test-support.ts";
import {
  controlUiSessionUrl,
  createSessionManagementE2eSuite,
  installMockGateway,
} from "./session-management.test-support.ts";
import { createUpdateRunFixture } from "./update-run.test-support.ts";

const suite = createSessionManagementE2eSuite(true);

suite.define(() => {
  it("keeps session notices in the top right when Details opens", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 800 }, reducedMotion: "reduce", colorScheme: "dark" },
      async ({ page }) => {
        await installMockGateway(page, {
          methodResponses: {
            "progressCard.get": {
              card: {
                sessionKey: "agent:main:main",
                revision: 1,
                updatedAt: 1,
                markdown:
                  "Checked the release notes and verified the links. The draft is ready for review.",
              },
            },
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, "agent:main:main"));
        await openChatDetails(page);
        await page.evaluate(`(async () => {
          const { showToast } = await import("/src/lib/toast.ts");
          showToast({
            placement: "top-right",
            severity: "success",
            durationMs: 60_000,
            avatar: { id: "main", name: "Assistant" },
            message: "Review the release checklist and update the project notes",
            actionLabel: "Open session",
            actionHref: "/chat/main/review",
            onAction: () => {},
          });
        })()`);
        const toast = page.locator(".app-toast-lane--top-right > .app-toast");
        await expectBrowser(toast).toBeVisible();
        const right = () =>
          toast.evaluate((element) => window.innerWidth - element.getBoundingClientRect().right);
        await expect.poll(right).toBeCloseTo(20, 0);
        await toast.getByRole("link", { name: "Open session" }).hover();
        await closeChatDetails(page);
        expect(await right()).toBeCloseTo(20, 0);
      },
    );
  });

  it("keeps a running update between phone navigation and the conversation", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, reducedMotion: "reduce", locale: "en-US" },
      async ({ page }) => {
        const initial = createUpdateRunFixture();
        const run = { ...initial, origin: { ...initial.origin, noticeSurface: "app" as const } };
        await installMockGateway(page, {
          historyMessages: [{ role: "assistant", content: "First message" }],
          methodResponses: {
            "update.status": { activeRun: run },
            "update.runs.get": { run },
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, "agent:main:main"));
        const toast = page.locator(".app-toast-lane--top-right > .app-toast");
        await expectBrowser(toast).toContainText("Updating OpenClaw…");
        const bounds = await toast.boundingBox();
        expect(bounds?.x).toBeCloseTo(12, 0);
        expect(bounds?.width).toBeCloseTo(366, 0);
        const message = page.getByText("First message", { exact: true }).first();
        await expectBrowser(message).toBeVisible();
        expect((await message.boundingBox())?.y).toBeGreaterThanOrEqual(bounds!.y + bounds!.height);
        await evaluateControlUiContext(page, (context) => context.navigate("new-session"));
        await expectBrowser(page.locator(".new-session-page")).toBeVisible();
        await page.getByRole("button", { name: "Expand sidebar" }).click({ trial: true });
        await page.setViewportSize({ width: 820, height: 1000 });
        await page.getByRole("button", { name: "Search", exact: true }).click({ trial: true });
        await expectBrowser(toast).toContainText("Staging");
      },
    );
  });

  it.each([390, 1200])("only reserves the session toolbar on session pages at %ipx", (width) =>
    suite.withPage(
      { viewport: { width, height: 844 }, reducedMotion: "reduce" },
      async ({ page }) => {
        const gateway = await installMockGateway(page);
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, "agent:main:main"));
        await gateway.waitForRequest("sessions.list");
        for (const session of [true, false]) {
          if (!session) {
            await evaluateControlUiContext(page, (context) => context.navigate("new-session"));
            await expectBrowser(page.locator(".new-session-page")).toBeVisible();
          }
          const shell = page.locator(".shell--chat");
          await expectBrowser(shell).toBeVisible();
          await page.evaluate(`(async () => {
          const { showToast } = await import("/src/lib/toast.ts");
          showToast({ message: "Section removed. Sessions are unchanged.", durationMs: 60_000 });
        })()`);
          const toast = page.locator(".app-toast-lane--top-center > .app-toast");
          await expectBrowser(toast).toHaveText(/Section removed/);
          const expectedTop = await shell.evaluate(
            (element, { session: isSession, width: viewportWidth }) => {
              const style = getComputedStyle(element);
              const px = (name: string) => Number.parseFloat(style.getPropertyValue(name)) || 0;
              return (
                px("--safe-area-top") +
                (isSession
                  ? viewportWidth <= 768
                    ? px("--shell-topbar-height") + px("--chat-mobile-pane-header-height") + 20
                    : px("--rail-header-height") + 12
                  : 20)
              );
            },
            { session, width },
          );
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            const directory = suite.artifactDir;
            console.log("Toast proof: " + directory);
            await writeFile(
              path.join(directory, (session ? "session" : "new") + "-" + width + ".png"),
              await takeControlUiViewportScreenshot(page, shell, [toast]),
            );
          }
          const bounds = await toast.boundingBox();
          expect(bounds?.y).toBeCloseTo(expectedTop, 0);
          await toast.hover();
          await toast.getByRole("button", { name: "Dismiss", exact: true }).click();
          await expectBrowser(toast).toHaveCount(0);
        }
      },
    ),
  );
});
