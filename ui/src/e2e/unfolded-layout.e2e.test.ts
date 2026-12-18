import { expect, it } from "vitest";
import { waitForLayoutSettled } from "../pages/chat/chat-layout.browser.test-support.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { seedChatSettings } from "./chat-layout-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Unfolded layout" });

suite.define(() => {
  it("keeps the session sidebar beside a readable conversation on roomy touch landscape screens", async () => {
    const unfolded = { width: 867, height: 560 };
    await suite.withPage(
      { viewport: unfolded, hasTouch: true, isMobile: true, colorScheme: "dark" },
      async ({ page }) => {
        const dir = createControlUiE2eArtifactDir("unfolded");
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
        await page.setViewportSize({ width: 1280, height: 900 });
        await edge.waitFor();
        await expect.poll(async () => (await composer.boundingBox())?.width).toBe(329);
        await page.setViewportSize(unfolded);
        await checkPane();
        await page.goto(`${suite.server.baseUrl}new`);
        await composer.waitFor();
        await checkPane();
        await page.screenshot({ path: `${dir}/new.png`, animations: "disabled" });
        await page.locator(".new-session-page__message").fill("Check the layout.");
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
});
