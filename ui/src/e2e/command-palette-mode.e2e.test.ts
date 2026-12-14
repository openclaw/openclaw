import { expect, it } from "vitest";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  desktopSafari,
  emulateDesktopSafariTouch,
  pressOriginalActionCenter,
} from "./browser-dictation-phone-proof.test-support.ts";
import {
  foregroundKey,
  foregroundDraft,
  scenario,
  openFromForeground,
  expectForegroundUnchanged,
} from "./command-palette.test-support.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import {
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "command palette mode and submit" });

suite.define(() => {
  it("keeps the physical-right iPad accessory clearance when the compose editor blurs", async () => {
    await suite.withPage(
      { viewport: { width: 900, height: 1000 }, hasTouch: true, userAgent: desktopSafari },
      async ({ page }) => {
        await emulateDesktopSafariTouch(page);
        const gateway = await installMockGateway(page, scenario());
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, foregroundKey));
        await page.locator(".agent-chat__composer-combobox textarea:visible").waitFor();
        await page.keyboard.press("Meta+K");
        const palette = page.locator("openclaw-command-palette");
        const input = palette.locator(".cmd-palette__input");
        await palette.getByRole("tab", { name: "Compose", exact: true }).click();
        const footer = palette.locator(".agent-chat__composer-footer");
        const right = () =>
          footer.evaluate((el) => Number.parseFloat(getComputedStyle(el).paddingRight));
        await footer.waitFor();
        await input.focus();
        expect(
          await page.locator("html[data-ipad-browser]:not([data-shell-keyboard])").count(),
        ).toBe(1);
        await expect.poll(right).toBeGreaterThanOrEqual(36);
        await page.evaluate(() => (document.documentElement.dir = "rtl"));
        await expect.poll(right).toBeGreaterThanOrEqual(36);
        await input.blur();
        await expect.poll(right).toBeGreaterThanOrEqual(36);
        await page.evaluate(() => (document.documentElement.dir = "ltr"));
        const draft = "Review the agenda in the background.";
        await input.fill(draft);
        await expect.poll(right).toBeGreaterThanOrEqual(36);
        await pressOriginalActionCenter(palette.locator(".cmd-palette__create"));
        expect((await gateway.waitForRequest("sessions.create")).params).toMatchObject({
          message: draft,
        });
        expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
      },
    );
  });
  it("applies each mode's writing policy and remembers only explicit mode choices", async () => {
    await suite.withPage({}, async ({ page }) => {
      await installMockGateway(page, scenario());
      const { palette, input } = await openFromForeground(page, suite.server.baseUrl);
      const selected = (name: string) =>
        palette.getByRole("tab", { name, exact: true }).getAttribute("aria-selected");
      const expectWritingPolicy = async (field: typeof input, spellcheck: boolean) => {
        expect(
          await field.evaluate((element: HTMLTextAreaElement) => ({
            autocorrect: element.getAttribute("autocorrect"),
            autocapitalize: element.getAttribute("autocapitalize"),
            writingsuggestions: element.getAttribute("writingsuggestions"),
            spellcheck: element.spellcheck,
          })),
        ).toEqual({
          autocorrect: "off",
          autocapitalize: "off",
          writingsuggestions: "false",
          spellcheck,
        });
      };
      await expectWritingPolicy(input, false);
      await input.pressSequentially("test");
      await input.press("Tab");
      await expect.poll(() => selected("Compose")).toBe("true");
      await expectWritingPolicy(input, true);
      expect(await input.inputValue()).toBe("test");
      await input.press("Escape");
      await input.waitFor({ state: "hidden" });
      await page.keyboard.press("ControlOrMeta+K");
      await input.waitFor({ state: "visible" });
      expect(await input.inputValue()).toBe("test");
      await page.reload();
      await page.locator(".agent-chat__composer-combobox textarea:visible").waitFor();
      const held = await holdModuleResponse(
        page,
        controlUiE2eBuiltModuleRequest("ui/src/components/command-palette.tsx"),
      );
      try {
        await page.keyboard.press("ControlOrMeta+K");
        await held.request;
        const cold = page.locator(".cmd-palette-stack");
        await expect
          .poll(() =>
            cold.getByRole("tab", { name: "Compose", exact: true }).getAttribute("aria-selected"),
          )
          .toBe("true");
        await expectWritingPolicy(cold.locator(".cmd-palette__input"), true);
        held.release();
        await input.waitFor({ state: "visible" });
        await expect.poll(() => selected("Compose")).toBe("true");
        await expectWritingPolicy(input, true);
        await palette.getByRole("tab", { name: "Search", exact: true }).click();
        await expect.poll(() => selected("Search")).toBe("true");
        await expectWritingPolicy(input, false);
        await input.fill(
          "A long prompt that automatically moves into Compose without changing the chosen Search preference.",
        );
        await expect.poll(() => selected("Compose")).toBe("true");
        await page.reload();
        await page.locator(".agent-chat__composer-combobox textarea:visible").waitFor();
        await page.keyboard.press("ControlOrMeta+K");
        await input.waitFor({ state: "visible" });
        await expect.poll(() => selected("Search")).toBe("true");
      } finally {
        held.release();
      }
    });
  });

  it.each([
    { platform: "MacIntel", modifier: "Meta", cold: false },
    { platform: "Linux x86_64", modifier: "Control", cold: true },
  ])(
    "starts a background session from Search on $platform (cold: $cold)",
    async ({ platform, modifier, cold }) => {
      await suite.withPage({}, async ({ page }) => {
        await page.addInitScript(
          (value) => Object.defineProperty(navigator, "platform", { get: () => value }),
          platform,
        );
        const key = "agent:main:dashboard:search-shortcut-created";
        const gateway = await installMockGateway(
          page,
          scenario({ "sessions.create": { key, runStarted: true } }),
        );
        const held = cold
          ? await holdModuleResponse(
              page,
              controlUiE2eBuiltModuleRequest("ui/src/components/command-palette.tsx"),
            )
          : undefined;
        try {
          // Keep the same foreground draft/focus contract for the cold launcher too.
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, foregroundKey));
          const composer = page.locator(".agent-chat__composer-combobox textarea:visible");
          await composer.fill(foregroundDraft);
          await composer.evaluate((element: HTMLTextAreaElement) =>
            element.setSelectionRange(10, 10),
          );
          const url = page.url();
          await page.keyboard.press(modifier + "+K");
          const input = page.locator(".cmd-palette__input");
          await input.waitFor({ state: "visible" });
          if (held) {
            await held.request;
          } else {
            await page.locator("openclaw-command-palette .cmd-palette__input").waitFor();
          }
          const prompt = "Summarize this";
          await input.fill(prompt);
          await expect
            .poll(() =>
              page.getByRole("tab", { name: "Search", exact: true }).getAttribute("aria-selected"),
            )
            .toBe("true");
          // IME is not submission, even with the primary modifier.
          await input.dispatchEvent("keydown", {
            key: "Enter",
            code: "Enter",
            [modifier === "Meta" ? "metaKey" : "ctrlKey"]: true,
            isComposing: true,
          });
          expect(await gateway.getRequests("sessions.create")).toEqual([]);
          await gateway.deferNext("sessions.create");
          await input.press(modifier + "+Enter");
          held?.release();
          const create = await gateway.waitForRequest("sessions.create");
          expect(create.params).toMatchObject({ message: prompt });
          await input.waitFor({ state: "hidden" });
          await expectForegroundUnchanged(page, composer, url);
          await page.keyboard.press(modifier + "+K");
          await input.waitFor({ state: "visible" });
          await expect
            .poll(() =>
              page.getByRole("tab", { name: "Search", exact: true }).getAttribute("aria-selected"),
            )
            .toBe("true");
          expect(await input.inputValue()).toBe("");
          await input.press(modifier + "+Enter");
          expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
          await gateway.resolveDeferred("sessions.create");
        } finally {
          held?.release();
        }
      });
    },
  );
});
