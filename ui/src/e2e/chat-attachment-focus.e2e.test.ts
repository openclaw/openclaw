import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  attachmentBrowser,
  attachmentOption,
  installAttachmentBrowserIdentity,
} from "./chat-attachment-menu.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Attachment opening focus" });

suite.define(() => {
  it("keeps the keyboard focus outline inside the attachment menu's scrollport", async () => {
    await suite.withPage({ viewport: { width: 390, height: 844 } }, async ({ page }) => {
      await installMockGateway(page);
      await page.goto(suite.server.baseUrl + "chat");
      const trigger = page.getByRole("button", { name: "Add attachment", exact: true });
      const skills = page.getByRole("menuitem", { name: "Skills", exact: true });
      await trigger.click();
      await skills.waitFor();
      await page.keyboard.press("Escape");
      await skills.waitFor({ state: "hidden" });
      await trigger.press("Enter");
      await expect.poll(() => skills.evaluate((row) => row.matches(":focus-visible"))).toBe(true);

      const outline = await skills.evaluate((row) => {
        const style = getComputedStyle(row);
        const bounds = row.getBoundingClientRect();
        const clip = row.closest(".chat-plugin-menu-scroll")!.getBoundingClientRect();
        const width = Number.parseFloat(style.outlineWidth);
        return {
          width,
          outset: width + Number.parseFloat(style.outlineOffset),
          gutter: Math.min(
            bounds.left - clip.left,
            clip.right - bounds.right,
            bounds.top - clip.top,
            clip.bottom - bounds.bottom,
          ),
        };
      });
      expect(outline.width).toBeGreaterThan(0);
      expect(outline.outset).toBeLessThanOrEqual(outline.gutter);
    });
  });

  it.each(["file", "media"] as const)(
    "keeps native %s selection across the real opening animation",
    async (kind) => {
      const fixture = attachmentBrowser("Android Chrome");
      await suite.withPage(
        {
          userAgent: fixture.userAgent,
          hasTouch: true,
          viewport: { width: 1024, height: 768 },
          reducedMotion: "no-preference",
        },
        async ({ page }) => {
          await installAttachmentBrowserIdentity(page, fixture);
          await installMockGateway(page);
          // Arm interception before raw keyboard input can open a chooser.
          page.on("filechooser", () => {});
          await page.goto(suite.server.baseUrl + "chat");
          const trigger = page.getByRole("button", { name: "Add attachment", exact: true });
          const menu = page.locator(".agent-chat__attach-menu .oc-menu");
          await menu.waitFor({ state: "attached" });
          await menu.evaluate((element) => {
            element.style.setProperty("--oc-overlay-show-duration", "10s");
          });
          await trigger.press("Enter");
          const animationCount = await menu.evaluate((element) => {
            const animations = element.getAnimations();
            for (const animation of animations) {
              animation.pause();
            }
            return animations.length;
          });
          expect(animationCount).toBeGreaterThan(0);
          expect(await menu.getAttribute("data-phase")).toBe("opening");
          await attachmentOption(page, kind).focus();
          await menu.evaluate(async (element) => {
            const animations = element.getAnimations();
            const shown = new Promise<void>((resolve) => {
              element.addEventListener("overlay-after-show", () => resolve(), { once: true });
            });
            for (const animation of animations) {
              await animation.ready;
              animation.finish();
            }
            await shown;
          });
          expect(
            await page.evaluate(() => document.activeElement?.getAttribute("data-value")),
          ).toBe(kind);
          const pending = page.waitForEvent("filechooser");
          await page.keyboard.press("Enter");
          const chooser = await pending;
          expect(await chooser.element().getAttribute("class")).toBe(`agent-chat__${kind}-input`);
          expect(await chooser.element().getAttribute("capture")).toBeNull();
          expect(chooser.isMultiple()).toBe(true);
          await chooser.setFiles([]);
          expect(await page.locator(".chat-attachment-thumb").count()).toBe(0);
          // Keep the second opening in flight while selecting from retained rows.
          await trigger.press("Enter");
          await menu.evaluate((element) => {
            for (const animation of element.getAnimations()) {
              animation.pause();
            }
          });
          expect(await menu.getAttribute("data-phase")).toBe("opening");
          await attachmentOption(page, kind).focus();
          expect(
            await page.evaluate(() => document.activeElement?.getAttribute("data-value")),
          ).toBe(kind);
          const reopened = page.waitForEvent("filechooser");
          await page.keyboard.press("Enter");
          const next = await reopened;
          expect(await next.element().getAttribute("class")).toBe(`agent-chat__${kind}-input`);
          await next.setFiles([]);
        },
      );
    },
  );
});
