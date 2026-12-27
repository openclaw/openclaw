import type { Locator } from "playwright";
import { expect, it } from "vitest";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { openSideDraft, visibleChats } from "./chat-side-fork.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { themeConfigResponse } from "./theme-typography.test-support.ts";

const suite = createControlUiE2eSuite({ name: "side-chat typography" });
const questionText = "What changed?";
const question = `${questionText}\n\n\`\`\`text\none\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n\`\`\``;
const answerCode = `const detail = "${"A long line in a narrow side chat. ".repeat(6)}";`;
const answerText = "The same readable answer in both conversations.";
const answer = `${answerText}\n\n\`\`\`ts\n${answerCode}\n\`\`\``;

function typography(element: Locator) {
  return element.evaluate((node) => {
    const style = getComputedStyle(node);
    return {
      family: style.fontFamily,
      size: style.fontSize,
      lineHeight: style.lineHeight,
      weight: style.fontWeight,
      smoothing: style.getPropertyValue("-webkit-font-smoothing"),
    };
  });
}

suite.define(() => {
  it.each([1440, 390])("matches typography and code controls at %ipx", async (width) => {
    const permissions = ["clipboard-read", "clipboard-write"];
    await suite.withPage({ viewport: { width, height: 900 }, permissions }, async ({ page }) => {
      const sessionKey = "agent:main:side-chat-typography";
      await installMockGateway(page, {
        sessionKey,
        historyMessages: [
          { role: "user", content: question },
          { role: "assistant", content: answer },
        ],
        methodResponses: {
          "config.get": themeConfigResponse("dash", "dark"),
          "sessions.create": { key: "agent:main:side-type-fork" },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const main = page.locator(".chat-thread").first();
      await main.getByText(answerText).waitFor();
      await page.evaluate(() => document.fonts.ready);
      const textStyle = (surface: Locator, text: string) =>
        typography(surface.getByText(text, { exact: true }));
      const expectedStyles = await Promise.all(
        [questionText, answerText].map((text) => textStyle(main, text)),
      );
      const scale = (value: string) =>
        page.evaluate(
          (size) => document.documentElement.style.setProperty("--control-ui-text-scale", size),
          value,
        );
      await scale("1.25");
      const scaled = await textStyle(main, questionText);
      const mainInput = await typography(
        page.getByRole("textbox", { name: "Chat composer", exact: true }),
      );
      await scale("1");
      const openSide = () => page.keyboard.press("ControlOrMeta+Shift+S");
      if (width > 1000) {
        const draft = await openSideDraft(page, openSide);
        await draft.fill("Side question");
        await draft.press("Enter");
      } else {
        await openSide();
      }
      await expect.poll(() => page.url()).toContain("side-type-fork");
      const pane = visibleChats(page).last();
      const side = pane.locator(".chat-thread");
      await side.getByText(answerText).waitFor();
      for (const [index, text] of [questionText, answerText].entries()) {
        const expected = expectedStyles[index]!;
        expect(expected.family).toContain("Fraunces");
        expect(await textStyle(side, text)).toEqual(expected);
      }
      await scale("1.25");
      expect(await textStyle(side, questionText)).toEqual(scaled);
      const sideInput = await typography(
        pane.getByRole("textbox", { name: "Chat composer", exact: true }),
      );
      if (width === 390) {
        expect(mainInput.size).toBe("17.5px");
        expect(sideInput).toMatchObject({
          family: mainInput.family,
          size: mainInput.size,
          weight: mainInput.weight,
          smoothing: mainInput.smoothing,
        });
        for (const input of [mainInput, sideInput]) {
          expect(Number.parseFloat(input.lineHeight)).toBeGreaterThanOrEqual(
            Number.parseFloat(input.size),
          );
        }
      } else {
        expect(sideInput).toEqual(mainInput);
      }
      await side.getByRole("button", { name: "Copy code", exact: true }).click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(answerCode);
      const assistant = side.locator(".chat-group.assistant");
      const wrap = assistant.locator(".code-block-wrap");
      await expect.poll(() => wrap.isVisible()).toBe(true);
      await wrap.click();
      expect(await wrap.getAttribute("aria-pressed")).toBe("true");
      const code = assistant.locator(".code-block-viewport code");
      expect(await code.evaluate((node) => getComputedStyle(node).whiteSpace)).toBe("pre-wrap");
      for (const surface of width === 390 ? [side] : [main, side]) {
        const user = surface.locator(".chat-group.user");
        expect(
          await user
            .locator(".code-block-copy, .code-block-expand, .code-block-json-modes")
            .count(),
        ).toBe(0);
        expect(await user.locator(".code-block-wrap").isVisible()).toBe(false);
        expect(await user.locator("pre code").textContent()).toContain("eight");
      }
      const overflow = await side.evaluate((node) => node.scrollWidth - node.clientWidth);
      expect(overflow).toBeLessThanOrEqual(1);
    });
  });
});
