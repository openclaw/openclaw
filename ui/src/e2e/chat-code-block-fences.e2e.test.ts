import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserContextOptions, Page } from "playwright";
import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { chatMessage } from "./chat-flow.test-support.ts";
import { polledAttribute } from "./chat-presentation.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI fenced code blocks",
});
const desktop = {
  locale: "en-US",
  serviceWorkers: "block",
  viewport: { height: 900, width: 1440 },
} satisfies BrowserContextOptions;
const shortFence = `\`\`\`json
{
  "status": "${"ready-for-staging-".repeat(4)}",
  "items": [
    "alpha"
  ]
}
\`\`\``;

const wideFence = `\`\`\`bash
openclaw gateway start ${"--flag value ".repeat(40)}
\`\`\``;

async function setThemeMode(page: Page, mode: "dark" | "light"): Promise<void> {
  await page.emulateMedia({ colorScheme: mode });
  await page.evaluate((nextMode) => {
    const root = document.documentElement;
    root.dataset.themeMode = nextMode;
    root.dataset.themeResolved = nextMode;
    root.style.colorScheme = nextMode;
  }, mode);
}

suite.define(() => {
  it("remembers the signed-in viewer’s chat code wrap choice", async () => {
    await suite.withPage(desktop, async ({ page, context }) => {
      const url = suite.server.baseUrl + "chat";
      const setup = (viewer: Page, id: string) =>
        installMockGateway(viewer, {
          operatorScopes: ["operator.sessions.read"],
          presenceUsers: [{ id, name: id, self: true }],
          historyMessages: [
            chatMessage("assistant", wideFence, {
              __openclaw: { id: "wrap-preference-fence", seq: 1 },
            }),
          ],
        });
      const preference = "ui.chatCodeBlockWrap";
      const stored = (viewer: Page) =>
        evaluateControlUiContext(
          viewer,
          (app, key) => app.gateway.snapshot.client!.request("users.prefs.get", { keys: [key] }),
          preference,
        );
      const gateway = await setup(page, "profile-morgan");
      await page.goto(url);
      const block = page.locator('[data-entry-id="wrap-preference-fence"] .code-block-wrapper');
      const enable = block.getByRole("button", { name: "Enable word wrap", exact: true });
      const disable = block.getByRole("button", { name: "Disable word wrap", exact: true });
      await block.getByRole("button", { name: "Copy code", exact: true }).waitFor();
      await enable.click();
      await disable.waitFor();
      await expect
        .poll(() => stored(page))
        .toEqual({ status: "ok", entries: { [preference]: true } });
      await page.reload();
      await disable.waitFor();
      await page.goto(url + "/main/dashboard/another-wrap-chat");
      await disable.waitFor();

      // The same browser context and origin share browser-local settings, but not the account.
      const other = await context.newPage();
      await setup(other, "profile-casey");
      await other.goto(url);
      await other
        .locator('[data-entry-id="wrap-preference-fence"]')
        .getByRole("button", { name: "Enable word wrap", exact: true })
        .waitFor();
      await expect.poll(() => stored(other)).toEqual({ status: "ok", entries: {} });

      await page.goto(url);
      await disable.click();
      await expect
        .poll(() => stored(page))
        .toEqual({ status: "ok", entries: { [preference]: false } });
      await page.reload();
      await enable.waitFor();
      await expect
        .poll(() => stored(page))
        .toEqual({ status: "ok", entries: { [preference]: false } });
      await page.goto(url + "/main/dashboard/another-wrap-chat");
      await enable.waitFor();
      expect(await gateway.getRequests("config.patch")).toHaveLength(0);
    });
  });

  it("shows a failed wrap save and keeps the last saved choice", async () => {
    await suite.withPage(desktop, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        operatorScopes: ["operator.sessions.read"],
        presenceUsers: [{ id: "profile-morgan", name: "Morgan", self: true }],
        historyMessages: [chatMessage("assistant", wideFence)],
        methodResponses: { "users.prefs.set": { status: "no_durable_identity" } },
      });
      await page.goto(suite.server.baseUrl + "chat");
      const enable = page.getByRole("button", { name: "Enable word wrap", exact: true });
      await enable.click();
      await gateway.waitForRequest("users.prefs.set");
      await page.getByText("Couldn't save word wrap", { exact: true }).waitFor({ timeout: 5000 });
      expect(await enable.getAttribute("aria-pressed")).toBe("false");
    });
  });

  it("keeps collapsed previews and aligned art unwrapped with a saved wrap choice", async () => {
    await suite.withPage(desktop, async ({ page }) => {
      const art = "██  ██  ".repeat(45);
      const lines = ["echo " + "long_argument ".repeat(30), ...Array<string>(7).fill("echo next")];
      await installMockGateway(page, {
        presenceUsers: [{ id: "profile-morgan", name: "Morgan", self: true }],
        methodResponses: {
          "users.prefs.get": { status: "ok", entries: { "ui.chatCodeBlockWrap": true } },
        },
        historyMessages: [
          chatMessage(
            "assistant",
            "```bash\n" + lines.join("\n") + "\n```\n\n```\n" + art + "\n" + art + "\n```",
          ),
        ],
      });
      await page.goto(suite.server.baseUrl + "chat");
      const preview = page.locator(".code-block-wrapper.is-collapsible");
      const code = preview.locator("pre code");
      // The saved choice has arrived, but the hidden count still refers to source lines.
      await expect
        .poll(() => preview.evaluate((el) => el.classList.contains("is-wrapped")))
        .toBe(true);
      expect(await code.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe("pre");
      const reveal = preview.locator(".code-block-expand");
      expect(await reveal.textContent()).toContain("1 hidden line");
      await reveal.click();
      await preview.getByRole("button", { name: "Disable word wrap", exact: true }).waitFor();
      expect(await code.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe("pre-wrap");
      const artCode = page.locator("code.markdown-block-art");
      expect(await artCode.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe("pre");
    });
  });

  it.each([
    { width: 1180, theme: "dark" },
    { width: 390, theme: "light" },
  ] as const)(
    "lets a human fence switch off its default wrap at $width px",
    async ({ width, theme }) => {
      await suite.withPage({ ...desktop, viewport: { width, height: 900 } }, async ({ page }) => {
        const source = [
          "Requested generator: high quality. Keep the composition readable at small sizes and retain the original line breaks.",
          "",
          "The design direction is a chip-die lobster on the back, with clean technical details and a minimal front mark.",
          "",
          "https://example.com/design/" + "reference-".repeat(14),
        ].join("\n");
        const prompt = "```text\n" + source + "\n```";
        const gateway = await installMockGateway(page, {
          featureMethods: ["sessions.create"],
          agentModel: "openai/gpt-4o",
          models: [{ id: "gpt-4o", name: "gpt-4o", provider: "openai" }],
          presenceUsers: [
            {
              id: "profile-morgan",
              name: "Morgan",
              self: true,
              identity: { type: "profile", id: "profile-morgan" },
            },
          ],
          historyMessages: [
            chatMessage("assistant", "Paste the design brief here and I’ll check the layout.", {
              __openclaw: { id: "brief-intro", seq: 1 },
            }),
            chatMessage("user", prompt, {
              __openclaw: {
                id: "user-wrap",
                seq: 2,
                senderId: "profile-casey",
                senderName: "Casey",
                senderIdentity: { type: "profile", id: "profile-casey" },
              },
            }),
            chatMessage("assistant", "Got it. Which size should I check first?", {
              __openclaw: { id: "brief-response", seq: 3 },
            }),
            chatMessage("user", "Start with this one:\n\n```text\nsmall\n```", {
              __openclaw: { id: "user-short", seq: 4 },
            }),
          ],
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        await setThemeMode(page, theme);
        const bubble = page.locator('[data-entry-id="user-wrap"]');
        const code = bubble.locator("pre code");
        const toggle = bubble.locator(".code-block-wrap");
        const viewport = bubble.locator(".code-block-viewport");
        const overflow = () =>
          viewport.evaluate((element) => element.scrollWidth - element.clientWidth);
        const capture = async (stage: string) => {
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF !== "1") {
            return;
          }
          await page.locator(".agent-chat__composer-combobox textarea").click();
          const frame = await takeControlUiScreenshotFrame(page, bubble, [code], {
            animations: "disabled",
          });
          await writeFile(
            path.join(suite.artifactDir, `user-wrap-${stage}-${width}.png`),
            frame.png,
          );
        };

        // Wrapped is the resting state; the toggle shows only where it changes the layout.
        await bubble.getByRole("button", { name: "Disable word wrap", exact: true }).waitFor();
        await polledAttribute(toggle, "aria-pressed").toBe("true");
        expect(await overflow()).toBeLessThanOrEqual(1);
        expect(await code.textContent()).toBe(source + "\n");
        expect(
          await bubble
            .locator(".code-block-copy, .code-block-expand, .code-block-json-modes")
            .count(),
        ).toBe(0);
        expect(
          await page.locator('[data-entry-id="user-short"] .code-block-wrap').isVisible(),
        ).toBe(false);
        // No toolbar row, and no wrapped text under the control.
        const layout = await bubble.locator(".code-block-wrapper").evaluate((block) => {
          const control = block.querySelector(".code-block-wrap")!.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(block.querySelector("code")!);
          const rows = Array.from(range.getClientRects());
          return {
            inset: Math.min(...rows.map((row) => row.top)) - block.getBoundingClientRect().top,
            covered: rows.some(
              (row) =>
                row.width > 0 &&
                row.right > control.left &&
                row.top < control.bottom - 4 &&
                row.bottom > control.top,
            ),
          };
        });
        expect(layout.inset).toBeLessThanOrEqual(12);
        expect(layout.covered).toBe(false);
        await capture("wrapped");

        await toggle.focus();
        await page.keyboard.press("Enter");
        await polledAttribute(toggle, "aria-pressed").toBe("false");
        await bubble.getByRole("button", { name: "Enable word wrap", exact: true }).waitFor();
        expect(await overflow()).toBeGreaterThan(1);
        expect(await code.textContent()).toBe(source + "\n");
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          ),
        ).toBeLessThanOrEqual(1);
        await capture("unwrapped");

        // A scrollable box is not enough: its last character must clear the faded control gutter.
        await viewport.hover();
        await page.mouse.wheel(10_000, 0);
        await expect
          .poll(() =>
            viewport.evaluate(
              (element) => element.scrollWidth - element.clientWidth - element.scrollLeft,
            ),
          )
          .toBeLessThanOrEqual(1);
        const end = await bubble.evaluate((element) => {
          const sourceElement = element.querySelector("code")!;
          const walker = document.createTreeWalker(sourceElement, NodeFilter.SHOW_TEXT);
          let tail = walker.nextNode()!;
          for (let next = walker.nextNode(); next; next = walker.nextNode()) {
            tail = next;
          }
          const range = document.createRange();
          const length = tail.textContent!.trimEnd().length;
          range.setStart(tail, length - 1);
          range.setEnd(tail, length);
          return {
            text: range.getBoundingClientRect().right,
            gutter: element.querySelector(".code-block-wrap")!.getBoundingClientRect().left,
          };
        });
        expect(end.text).toBeLessThanOrEqual(end.gutter);

        await toggle.focus();
        await page.keyboard.press("Space");
        await polledAttribute(toggle, "aria-pressed").toBe("true");
        expect(await overflow()).toBeLessThanOrEqual(1);

        await page.goto(`${suite.server.baseUrl}new`);
        await page.locator(".new-session-page__message").fill(prompt);
        await gateway.deferNext("sessions.create");
        await page.getByRole("button", { name: "Start session", exact: true }).click();
        expect((await gateway.waitForRequest("sessions.create")).params).toMatchObject({
          message: prompt,
        });
        // The pending preview shares Chat's wrapped layout and stays passive until handoff.
        const pending = page.locator(".new-session-page__starting .code-block-wrapper");
        expect(await pending.locator("pre code").textContent()).toBe(source + "\n");
        expect(await pending.locator(".code-block-wrap").isVisible()).toBe(false);
        expect(
          await pending
            .locator(".code-block-viewport")
            .evaluate((element) => element.scrollWidth - element.clientWidth),
        ).toBeLessThanOrEqual(1);
      });
    },
  );

  it.each([
    { key: "Enter", theme: "dark", width: 1440, overflow: true },
    { key: "Space", theme: "light", width: 390, overflow: false },
  ] as const)(
    "keeps native keyboard reading, focus and copying after $key at $width px",
    async ({ key, theme, width, overflow }) => {
      await suite.withPage(
        {
          ...desktop,
          colorScheme: theme,
          viewport: { width, height: 900 },
          permissions: ["clipboard-read", "clipboard-write"],
        },
        async ({ page }) => {
          const source = Array.from({ length: 12 }, (_, index) =>
            overflow
              ? `const deploymentCheck${index} = "${"staging deployment verification ".repeat(6)}";`
              : `const check${index + 1} = true;`,
          ).join("\n");
          await installMockGateway(page, {
            agentModel: "openai/gpt-4o",
            models: [{ id: "gpt-4o", name: "gpt-4o", provider: "openai" }],
            historyMessages: [
              { role: "assistant", content: "```ts\n" + source + "\n```", timestamp: 2000 },
            ],
          });
          await page.goto(`${suite.server.baseUrl}chat`);
          await setThemeMode(page, theme);
          const block = page.locator(".chat-thread .code-block-wrapper");
          const viewport = block.locator(".code-block-viewport");
          const copy = block.getByRole("button", { name: "Copy code", exact: true });
          await copy.focus();
          let before = 0;
          if (overflow) {
            // The overflowing reading surface is a native tab stop before disclosure.
            await page.keyboard.press("Tab");
            expect(await viewport.evaluate((element) => element === document.activeElement)).toBe(
              true,
            );
            // A locator resolves asynchronously; arm the listener before sending the key.
            const scrolled = await viewport.evaluateHandle((element) => ({
              finished: new Promise<void>((resolve) => {
                element.addEventListener("scrollend", () => resolve(), { once: true });
              }),
            }));
            await page.keyboard.press("ArrowRight");
            await scrolled.evaluate((state) => state.finished);
            await scrolled.dispose();
            before = await viewport.evaluate((element) => element.scrollLeft);
            expect(before).toBeGreaterThan(0);
            await page.keyboard.press("Tab");
          } else {
            await page.keyboard.press("Tab");
          }
          const expand = block.locator(".code-block-expand");
          expect(await expand.evaluate((element) => element === document.activeElement)).toBe(true);
          expect(await expand.getAttribute("aria-controls")).toBe(
            await viewport.getAttribute("id"),
          );
          expect(await expand.getAttribute("aria-expanded")).toBe("false");
          await page.keyboard.press(key);
          await expand.waitFor({ state: "hidden" });
          expect(await expand.getAttribute("aria-expanded")).toBe("true");
          expect(await viewport.locator("code").textContent()).toBe(`${source}\n`);
          expect(await viewport.evaluate((element) => element.matches(":focus-visible"))).toBe(
            true,
          );
          expect(await viewport.evaluate((element) => getComputedStyle(element).outlineStyle)).toBe(
            "solid",
          );
          expect(await viewport.evaluate((element) => element === document.activeElement)).toBe(
            true,
          );
          expect(await viewport.evaluate((element) => element.scrollLeft)).toBe(before);
          if (overflow) {
            await page.keyboard.press("ArrowRight");
            await expect
              .poll(() => viewport.evaluate((element) => element.scrollLeft))
              .toBeGreaterThan(before);
          }
          await page.keyboard.press("Shift+Tab");
          expect(await copy.evaluate((element) => element === document.activeElement)).toBe(true);
          await page.keyboard.press("Enter");
          await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(source);
        },
      );
    },
  );

  it.each([8])("clips %i block-art lines to seven rendered rows", async (lineCount) => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const art = Array.from({ length: lineCount }, () => "██  ██  ██").join("\n");
      await installMockGateway(page, {
        historyMessages: [{ role: "assistant", content: "```\n" + art + "\n```", timestamp: 1000 }],
      });
      await page.goto(suite.server.baseUrl + "chat");
      const code = page.locator(".code-block-wrapper.is-collapsible code.markdown-block-art");
      await code.waitFor();
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 900 });
        const geometry = await code.evaluate((element) => ({
          height: element.getBoundingClientRect().height,
          lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
          scrollHeight: element.scrollHeight,
        }));
        // Fractional line boxes are rounded by layout; a whole extra row is not.
        expect(geometry.height).toBeCloseTo(7 * geometry.lineHeight, 0);
        expect(geometry.scrollHeight).toBeGreaterThan(geometry.height);
      }
      const collapsedHeight = await code.evaluate((element) => element.clientHeight);
      await page.locator(".code-block-expand").click();
      expect(await code.evaluate((element) => element.clientHeight)).toBeGreaterThan(
        collapsedHeight,
      );
      expect(await code.textContent()).toBe(art + "\n");
    });
  });

  it.each(["dark", "light"] as const)(
    "keeps code controls correct through disclosure, resize, and virtual remount in %s mode",
    async (theme) => {
      await suite.withPage({ ...desktop, colorScheme: theme }, async ({ page }) => {
        await installMockGateway(page, {
          historyMessages: [
            ...Array.from({ length: 40 }, (_, index) => ({
              role: index % 2 === 0 ? "user" : "assistant",
              content: [{ type: "text", text: `Earlier diagnostic turn ${index}` }],
              timestamp: Date.now() - 40 + index,
              __openclaw: { id: `earlier-diagnostic-${index}`, seq: index + 1 },
            })),
            ...(
              [
                ["user", "Return the deployment receipt.", "user-fence-short"],
                ["assistant", shortFence, "assistant-fence-short"],
                ["user", "Show the launch command.", "user-fence-wide"],
                ["assistant", wideFence, "assistant-fence-wide"],
              ] as const
            ).map(([role, text, id], index) =>
              chatMessage(role, text, {
                timestamp: Date.now() + index,
                __openclaw: { id, seq: 41 + index },
              }),
            ),
          ],
        });

        await page.goto(`${suite.server.baseUrl}chat`);
        await setThemeMode(page, theme);
        const shortBubble = page.locator('[data-entry-id="assistant-fence-short"]');
        const wideBubble = page.locator('[data-entry-id="assistant-fence-wide"]');
        await wideBubble.waitFor({ state: "visible" });

        // JSON starts in Tree; Raw retains the shared fence preview and wrap contract.
        await shortBubble.getByRole("button", { name: "Raw", exact: true }).click();

        // A fence at or under the preview budget stays whole and offers no reveal.
        expect(await shortBubble.locator(".code-block-wrapper.is-collapsible").count()).toBe(0);
        expect(await shortBubble.locator(".code-block-expand").count()).toBe(0);
        expect(await shortBubble.locator("pre code").isVisible()).toBe(true);

        // The wrap control only appears once a line measurably overflows, and it
        // reverses; the transcript itself must never grow a horizontal scrollbar.
        const wideWrapper = wideBubble.locator(".code-block-wrapper");
        await polledAttribute(wideWrapper, "class").toContain("has-horizontal-overflow");
        const wrapButton = wideWrapper.locator(".code-block-wrap");
        expect(await wrapButton.isVisible()).toBe(true);
        await wrapButton.click();
        await polledAttribute(wideWrapper, "class").toContain("is-wrapped");
        expect(
          await wideWrapper
            .locator(".code-block-viewport")
            .evaluate((viewport) => viewport.scrollWidth - viewport.clientWidth),
        ).toBeLessThanOrEqual(1);
        await wrapButton.click();
        await polledAttribute(wideWrapper, "class").not.toContain("is-wrapped");
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
          ),
        ).toBe(true);

        // Resize must update existing code controls without another chat message.
        const shortWrapper = shortBubble.locator(".code-block-wrapper");
        const shortWrap = shortWrapper.locator(".code-block-wrap");
        await shortBubble.scrollIntoViewIfNeeded();
        expect(await shortWrap.isVisible()).toBe(false);
        await page.setViewportSize({ width: 560, height: 900 });
        await shortBubble.scrollIntoViewIfNeeded();
        await expect.poll(() => shortWrap.isVisible()).toBe(true);
        await page.setViewportSize({ width: 1440, height: 900 });
        await shortBubble.scrollIntoViewIfNeeded();
        await expect.poll(() => shortWrap.isVisible()).toBe(false);

        // Virtualization must restore working controls in an otherwise quiet transcript.
        const thread = page.locator(".chat-thread");
        // Focused rows stay mounted offscreen; move focus out of the wrap control first.
        await page.locator(".agent-chat__composer-combobox textarea").click();
        await thread.hover();
        await page.mouse.wheel(0, -100_000);
        await expect.poll(() => thread.evaluate((element) => element.scrollTop)).toBe(0);
        await expect.poll(() => wideBubble.isVisible()).toBe(false);
        await page.mouse.wheel(0, 100_000);
        await wideBubble.waitFor({ state: "visible" });
        await expect.poll(() => wideWrapper.locator(".code-block-wrap").isVisible()).toBe(true);
        expect(await shortWrapper.locator(".code-block-wrap").isVisible()).toBe(false);
      });
    },
  );
});
