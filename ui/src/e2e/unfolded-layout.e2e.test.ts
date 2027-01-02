import { expect, it } from "vitest";
import { waitForLayoutSettled } from "../pages/chat/chat-layout.browser.test-support.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { seedChatSettings } from "./chat-layout-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { cloudWorkspaceResponses } from "./new-session-startup-family.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Unfolded layout" });

suite.define(() => {
  it("keeps the full canvas when rotation leaves a negative visual viewport offset", async () => {
    const viewport = { width: 867, height: 669 };
    await suite.withPage(
      { viewport, hasTouch: true, isMobile: true, colorScheme: "dark" },
      async ({ page }) => {
        const dir = createControlUiE2eArtifactDir("duo-rotation");
        const sessionKey = "agent:main:rotation";
        await installMockGateway(page, {
          sessionKey,
          historyMessages: [{ role: "assistant", content: "Ready to continue." }],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await page.getByText("Ready to continue.").first().waitFor();
        await page.addStyleTag({ content: ":root { --safe-area-bottom: 34px; }" });
        const shell = page.locator(".shell");
        for (const offset of [0, -82, 0]) {
          await page.evaluate((value) => {
            const visual = window.visualViewport!;
            Object.defineProperty(visual, "offsetTop", { configurable: true, value });
            visual.dispatchEvent(new Event("resize"));
          }, offset);
          await waitForLayoutSettled(page, ".shell, .agent-chat__composer-shell");
          if (offset < 0) {
            await page.screenshot({ path: `${dir}/landscape.png`, animations: "disabled" });
          }
          expect((await shell.boundingBox())!.height).toBe(viewport.height - 34);
        }
      },
    );
  });

  it("keeps the session sidebar beside a readable conversation on roomy touch landscape screens", async () => {
    const unfolded = { width: 867, height: 560 };
    await suite.withPage(
      { viewport: unfolded, hasTouch: true, isMobile: true, colorScheme: "dark" },
      async ({ page }) => {
        const dir = createControlUiE2eArtifactDir("unfolded");
        await page.clock.install();
        const sessionKey = "agent:main:layout";
        const text =
          "The release notes are ready for review. I checked the desktop and mobile layouts and confirmed that the changes work in both orientations.";
        await installMockGateway(page, {
          sessionKey,
          historyMessages: [{ role: "assistant", content: text }],
        });
        await seedChatSettings(page, suite.server.baseUrl, { chatMessageMaxWidth: "329px" });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await page.getByText(text).first().waitFor();
        const composer = page.locator(".agent-chat__composer-shell");
        const edge = page.locator(".agent-chat__composer-width-edge");
        const checkPane = async () => {
          await waitForLayoutSettled(page, ".agent-chat__composer-shell");
          await composer.hover();
          await edge.waitFor({ state: "attached" });
          expect(await edge.isVisible()).toBe(false);
          const nav = (await page.locator(".shell-nav").boundingBox())!;
          const box = (await composer.boundingBox())!;
          expect(nav.x).toBeGreaterThanOrEqual(0);
          expect(nav.width).toBeGreaterThan(200);
          expect(box.x - (nav.x + nav.width)).toBeGreaterThanOrEqual(12);
          expect(box.width).toBeGreaterThan(480);
          expect(box.x + box.width).toBeLessThanOrEqual(unfolded.width);
        };
        await checkPane();
        expect(
          (await page.locator(".chat-thread-inner").first().boundingBox())!.width,
        ).toBeGreaterThan(480);
        await page.screenshot({ path: `${dir}/chat.png`, animations: "disabled" });
        for (const viewport of [
          { width: 669, height: 867 },
          { width: 382, height: 580 },
          { width: 844, height: 390 },
        ]) {
          await page.setViewportSize(viewport);
          await page.locator(".shell--mobile-nav").waitFor();
          await waitForLayoutSettled(page, ".agent-chat__composer-shell");
          const box = (await composer.boundingBox())!;
          expect(box.width).toBeGreaterThan(viewport.width - 100);
          expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
          await page.screenshot({ path: `${dir}/${viewport.width}.png`, animations: "disabled" });
        }
        const portrait = { width: 844, height: 1046 };
        await page.setViewportSize(portrait);
        const editor = page.locator(".agent-chat__composer-combobox textarea");
        await editor.tap();
        const protocol = await page.context().newCDPSession(page);
        for (const height of [540, portrait.height]) {
          await protocol.send("Emulation.setDeviceMetricsOverride", {
            width: portrait.width,
            height,
            screenWidth: portrait.width,
            screenHeight: portrait.height,
            screenOrientation: { type: "portraitPrimary", angle: 0 },
            mobile: true,
            deviceScaleFactor: 1,
          });
          await waitForLayoutSettled(page, ".shell, .agent-chat__composer-shell");
          expect((await composer.boundingBox())!.width).toBeGreaterThan(portrait.width - 100);
          if (height === 540) {
            expect(await page.locator(".shell--nav-drawer-open").count()).toBe(0);
            expect(await editor.evaluate((element) => element === document.activeElement)).toBe(
              true,
            );
            await page.locator(".mobile-nav-toggle:visible").first().tap();
          }
          await page.locator(".shell--nav-drawer-open").waitFor();
        }
        await page.touchscreen.tap(740, 280);
        await page.locator(".shell--nav-drawer-open").waitFor({ state: "detached" });
        await protocol.detach();
        await page.setViewportSize({ width: portrait.width, height: 858 });
        await editor.tap();
        await page.setViewportSize({ width: portrait.width, height: 540 });
        await waitForLayoutSettled(page, ".shell, .agent-chat__composer-shell");
        await page.locator(".mobile-nav-toggle:visible").first().tap();
        const drawer = page.locator(".shell--nav-drawer-open");
        await drawer.waitFor();
        for (const height of [820, 858]) {
          await page.setViewportSize({ width: portrait.width, height });
          if (height === 820) {
            await page.clock.fastForward(1_000);
          }
          await waitForLayoutSettled(page, ".shell");
          expect(await drawer.isVisible()).toBe(true);
        }
        await page.touchscreen.tap(740, 280);
        await drawer.waitFor({ state: "detached" });
        for (const [before, after] of [
          [965, 600],
          [858, 820],
        ] as const) {
          await page.setViewportSize({ width: portrait.width, height: before });
          await editor.tap();
          await page.setViewportSize({ width: portrait.width, height: after });
          await waitForLayoutSettled(page, ".shell, .agent-chat__composer-shell");
          if (after === 600) {
            expect((await composer.boundingBox())!.width).toBeGreaterThan(portrait.width - 100);
          } else {
            await checkPane();
          }
          await editor.blur();
          await page.locator(".chat-pane__crumbs:visible").first().waitFor();
          await checkPane();
        }
        await page.setViewportSize({ width: portrait.width, height: 965 });
        await page.evaluate(() => {
          Object.defineProperty(screen, "orientation", { configurable: true, value: undefined });
        });
        await editor.tap();
        const keyboard = { width: portrait.width, height: 540 };
        for (const viewport of [keyboard, unfolded, keyboard]) {
          await page.setViewportSize(viewport);
          await waitForLayoutSettled(page, ".shell, .agent-chat__composer-shell");
          expect(await editor.evaluate((element) => element === document.activeElement)).toBe(true);
          if (viewport === unfolded) {
            await checkPane();
          } else {
            expect((await composer.boundingBox())!.width).toBeGreaterThan(portrait.width - 100);
            expect(await page.locator(".mobile-nav-toggle:visible").first().isVisible()).toBe(true);
          }
        }
        await page.setViewportSize({ width: 1280, height: 900 });
        await edge.waitFor();
        await expect.poll(async () => (await composer.boundingBox())?.width).toBe(329);
        await page.setViewportSize(unfolded);
        await checkPane();
        await page.goto(`${suite.server.baseUrl}new`);
        await composer.waitFor();
        await checkPane();
        await page.screenshot({ path: `${dir}/new.png`, animations: "disabled" });
        const draftEditor = page.locator(".new-session-page__message");
        await page.setViewportSize({ width: portrait.width, height: 965 });
        await draftEditor.tap();
        await page.setViewportSize({ width: portrait.width, height: 600 });
        await checkPane();
        await draftEditor.blur();
        await checkPane();
        await page.setViewportSize(unfolded);
        await draftEditor.fill("Check the layout.");
        await page.evaluate(() => {
          Object.defineProperty(window.visualViewport!, "height", {
            configurable: true,
            value: 280,
          });
          window.visualViewport!.dispatchEvent(new Event("resize"));
        });
        await waitForLayoutSettled(page, ".new-session-page__composer");
        const draft = (await composer.boundingBox())!;
        expect(draft.y).toBeGreaterThanOrEqual(0);
        expect(draft.y + draft.height).toBeLessThanOrEqual(280);
        await page.screenshot({ path: `${dir}/keyboard.png`, animations: "disabled" });
      },
    );
  });

  it("tracks focused portrait growth without carrying chat navigation into session creation", async () => {
    const width = 844;
    await suite.withPage(
      { viewport: { width, height: 858 }, hasTouch: true, isMobile: true },
      async ({ page }) => {
        const sessionKey = "agent:cloud:layout";
        const gateway = await installMockGateway(page, {
          sessionKey,
          workspaceGit: true,
          methodResponses: cloudWorkspaceResponses(),
          historyMessages: [{ role: "assistant", content: "Ready to continue." }],
          heldMethods: ["sessions.create"],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await page.getByText("Ready to continue.").first().waitFor();
        const editor = page
          .locator("openclaw-chat-pane .agent-chat__composer-combobox textarea")
          .first();
        await editor.tap();
        for (const height of [965, 820, 600]) {
          await page.setViewportSize({ width, height });
          await waitForLayoutSettled(page, ".shell, .agent-chat__composer-shell");
          expect(await editor.evaluate((element) => document.activeElement === element)).toBe(true);
          expect.soft(await page.locator(".shell--mobile-nav").isVisible()).toBe(true);
        }
        await page.evaluate((url) => {
          history.pushState(null, "", url);
          window.dispatchEvent(new PopStateEvent("popstate"));
        }, `${suite.server.baseUrl}new`);
        const draft = page.locator(".new-session-page__message");
        await draft.waitFor();
        await page.locator(".shell:not(.shell--mobile-nav) .shell-nav").waitFor();
        await gateway.waitForRequest("environments.list");
        await page.locator("#new-session-where-trigger").click();
        await page.locator('[data-value="cloud:aws"]').click();
        await draft.fill("Check the creation layout.");
        await page.getByRole("button", { name: "Start session", exact: true }).click();
        await gateway.waitForRequest("sessions.create");
        const followup = page.locator(".creation-composer .agent-chat__composer-shell");
        await followup.waitFor();
        expect(await followup.getAttribute("data-mobile-composer")).toBeNull();
      },
    );
  });
});
