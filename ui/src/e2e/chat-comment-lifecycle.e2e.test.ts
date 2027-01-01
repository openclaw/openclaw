import type { Locator, Page, Request } from "playwright";
import { expect, it } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { mediaTicketPayload } from "../test-helpers/control-ui-attachment-fixtures.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { scrollChatThreadToTop, waitForChatScrollIdle } from "./chat-flow.test-support.ts";
import { auditMarkdownTable } from "./chat-markdown-table-layout.test-support.ts";
import { selectTextAndReleasePointer } from "./chat-presentation.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI comment lifecycle" });
const passage = "Review the deployment checklist.";
const pageOptions = {
  viewport: { width: 1440, height: 900 },
  reducedMotion: "reduce",
  locale: "en-US",
} as const;

const focused = (locator: Locator) =>
  locator.evaluate((element) => element === document.activeElement);
const expectFocus = (locator: Locator) => expect.poll(() => focused(locator)).toBe(true);
const button = (scope: Page | Locator, name: string | RegExp) =>
  scope.getByRole("button", { name, exact: true });

async function sendComment(page: Page, gateway: Awaited<ReturnType<typeof installMockGateway>>) {
  await button(page, "Send message").click();
  const { params } = await gateway.waitForRequest("chat.send");
  const sent = params as {
    message: string;
    idempotencyKey: string;
    sessionKey: string;
    attachments?: unknown[];
  };
  expect(sent.attachments ?? []).toHaveLength(0);
  return sent;
}

async function sendWithoutComments(
  page: Page,
  gateway: Awaited<ReturnType<typeof installMockGateway>>,
) {
  await button(page, "Send message").click();
  const request = await gateway.waitForRequest("chat.send");
  expect((request.params as { attachments?: unknown[] }).attachments ?? []).toHaveLength(0);
}

async function openChat(page: Page, content = passage, historyMessages?: unknown[]) {
  const gateway = await installMockGateway(page, {
    historyMessages: historyMessages ?? [{ role: "assistant", content }],
  });
  await page.goto(`${suite.server.baseUrl}chat`);
  const editor = page.getByRole("dialog", { name: "Comment", exact: true });
  return {
    gateway,
    editor,
    input: editor.getByRole("textbox"),
    composer: page.locator(".agent-chat__composer-shell textarea"),
    source: page.locator(".chat-bubble .chat-text p").filter({ hasText: passage }),
    chip: page.locator(".chat-selection-annotations__chip"),
    preview: page.getByRole("region", { name: "Comments", exact: true }),
  };
}

async function addComment(page: Page, source: Locator, comment: string) {
  await selectTextAndReleasePointer(source);
  await button(page.getByRole("toolbar", { name: "Selection actions" }), "Add to chat").click();
  const editor = page.getByRole("dialog", { name: "Comment", exact: true });
  await editor.getByRole("textbox").fill(comment);
  await editor.getByRole("textbox").press("Enter");
}

suite.define(() => {
  it("quotes a rendered fraction as one equation when adding a comment", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const equation = String.raw`\(\frac{1}{2}\)`;
      const { gateway } = await openChat(page, `The probability is ${equation} for this outcome.`);
      const sentence = page.locator(".chat-bubble p").filter({ hasText: "The probability is" });
      await sentence.locator(".katex").waitFor();
      await addComment(page, sentence, "Why?");
      expect((await sendComment(page, gateway)).message).toBe(
        `> The probability is ${equation} for this outcome\\.\n\nWhy?`,
      );
    });
  });

  it("keeps a legacy comment-file bubble stable while its attachment is read", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      await page.clock.install({ time: new Date() });
      const comment = "Explain the rollback steps before changing the deployment.";
      const legacyFile = [
        `Selected text:\n${passage}`,
        `User comment:\n${comment}`,
        [
          "Source session: agent:main:main",
          `Selected text UTF-16 length: ${passage.length}`,
          `DOM text UTF-16 range: [0, ${passage.length})`,
        ].join("\n"),
      ].join("\n\n");
      const initialReads: Request[] = [];
      let tickets = 0;
      let renewalStarted = false;
      const reread = createDeferred();
      await page.route("**/__openclaw__/assistant-media?**", async (route) => {
        const params = new URL(route.request().url()).searchParams;
        if (params.has("meta")) {
          const now = await page.evaluate(() => Date.now());
          await route.fulfill({
            json: {
              ...mediaTicketPayload(`annotation-${++tickets}`, 60_000),
              mediaTicketExpiresAt: new Date(now + 60_000).toISOString(),
            },
          });
          return;
        }
        const ticket = params.get("mediaTicket");
        if (ticket === "annotation-1") {
          initialReads.push(route.request());
        } else {
          expect(ticket).toBe("annotation-2");
          renewalStarted = true;
          await reread.promise;
        }
        await route.fulfill({ contentType: "text/plain", body: legacyFile });
      });
      const history = [
        ...Array.from({ length: 160 }, (_, index) => ({
          role: index % 2 === 0 ? "user" : "assistant",
          content: `Deployment checkpoint ${index + 1}. Review the service health before proceeding.`,
        })),
        { role: "assistant", content: passage },
        {
          role: "user",
          content: "",
          __openclaw: {
            id: "legacy-comment",
            seq: 162,
            media: [
              {
                kind: "file",
                url: "media://inbound/selection-comment.txt",
                fileName: "selection-comment.txt",
                contentType: "text/plain",
              },
            ],
          },
        },
        ...Array.from({ length: 30 }, (_, index) => ({
          role: index % 2 === 0 ? "assistant" : "user",
          content: `Deployment follow-up ${index + 1}. Record the result of this step.`,
        })),
      ];
      await openChat(page, passage, history);
      const inlineSelector = ".chat-sent-comments-inline";
      const inline = page.locator(inlineSelector);
      const bubbleHeight = () =>
        page.evaluate(
          (selector) => document.querySelector(selector)?.getBoundingClientRect().height ?? 0,
          inlineSelector,
        );
      const quote = inline.getByRole("button", { name: passage, exact: true });
      const thread = page.locator(".chat-thread");
      const showComment = async () => {
        await thread.evaluate((element) => {
          element.scrollTop = element.scrollHeight;
        });
        await expect
          .poll(async () => {
            if (await inline.count()) {
              return true;
            }
            await thread.evaluate((element) => {
              element.scrollTop -= 600;
            });
            return false;
          })
          .toBe(true);
        await inline.scrollIntoViewIfNeeded();
        await quote.waitFor();
      };
      await showComment();
      await waitForChatScrollIdle(page);
      expect(await inline.textContent()).toContain(comment);
      const readsBeforeRemount = initialReads.length;
      const beforeHeight = await bubbleHeight();
      expect(beforeHeight).toBeGreaterThan(0);
      const observation = await page.evaluateHandle(() => {
        let loading = false;
        const observer = new MutationObserver(() => {
          loading ||= Boolean(
            document.querySelector(".chat-sent-comments-inline")?.textContent?.includes("Loading"),
          );
        });
        observer.observe(document.body, { subtree: true, childList: true, characterData: true });
        return { sawLoading: () => loading, stop: () => observer.disconnect() };
      });
      try {
        for (const renewed of [false, true]) {
          if (renewed) {
            expect(renewalStarted).toBe(false);
            await page.clock.fastForward(31_000);
            await expect.poll(() => renewalStarted).toBe(true);
          }
          await thread.evaluate((element) => {
            element.scrollTop = 0;
          });
          await inline.waitFor({ state: "detached" });
          await showComment();
          expect(await inline.textContent()).toContain(comment);
          expect(await bubbleHeight()).toBe(beforeHeight);
          expect(await observation.evaluate((state) => state.sawLoading())).toBe(false);
          if (!renewed) {
            expect(initialReads).toHaveLength(readsBeforeRemount);
            expect(initialReads.filter((request) => !request.failure())).toHaveLength(1);
          }
        }
      } finally {
        reread.resolve();
        await observation.evaluate((state) => state.stop());
        await observation.dispose();
      }
    });
  });
  it.each([
    { width: 1440, height: 900, theme: "dark" },
    { width: 390, height: 844, theme: "light" },
  ] as const)(
    "renders an annotation-only message as a quoted passage at $width px",
    async ({ width, height, theme }) => {
      await suite.withPage(
        { ...pageOptions, viewport: { width, height }, colorScheme: theme },
        async ({ page }) => {
          await page.clock.setFixedTime(new Date("2026-10-25T09:19:30Z"));
          const prose =
            "# enable_cache = true\n[manual]: https://example.com/manual\nKeep the complete deployment_configuration_review_012345678901234567890123456789 (staging).";
          const code = "enable_cache = True";
          const selected = `${prose}\n\n    ${code}`;
          const comment =
            "Keep all of the selected context.\nExplain the rollback steps before changing the deployment.";
          const { gateway } = await openChat(page, `~~~text\n${selected}\n~~~`);
          await addComment(page, page.locator(".chat-bubble pre code"), comment);
          const params = await sendComment(page, gateway);
          const quoted = [
            String.raw`> \# enable\_cache \= true`,
            String.raw`> &#91;manual\]\: https\:\/\/example\.com\/manual`,
            String.raw`> Keep the complete deployment\_configuration\_review\_012345678901234567890123456789 &#40;staging\)\.`,
          ].join("\n");
          expect(params.message).toBe(`${quoted}\n>\n>     ${code}\n\n${comment}`);
          await gateway.emitChatFinal({
            runId: params.idempotencyKey,
            sessionKey: params.sessionKey,
            text: "I will keep the full context and explain the rollback steps.",
          });
          await page
            .locator(".chat-text")
            .getByText("I will keep the full context and explain the rollback steps.", {
              exact: true,
            })
            .waitFor();
          await waitForChatScrollIdle(page);
          const blockquote = page.locator(".chat-bubble blockquote");
          await blockquote.waitFor();
          expect((await blockquote.locator("p").textContent())?.trim()).toBe(prose);
          expect((await blockquote.locator("pre code").textContent())?.trimEnd()).toBe(code);
          const bubble = page.locator(".chat-bubble").filter({ has: page.locator("blockquote") });
          expect(await bubble.textContent()).toContain(
            "Explain the rollback steps before changing",
          );
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
          ).toBe(false);
          expect(await gateway.getRequests("chat.send")).toHaveLength(1);
        },
      );
    },
  );

  it.each([1600, 390])(
    "keeps transcript and deletion stable with the keyboard at %s px",
    async (width) => {
      await suite.withPage(
        { ...pageOptions, viewport: { width, height: 900 } },
        async ({ page }) => {
          const content = `${auditMarkdownTable}\n\n${passage}`;
          const { gateway, composer, source, preview } = await openChat(page, content);
          await composer.fill("Preserve the draft.");
          const table = page.locator(".chat-group.assistant .markdown-table");
          const geometry = async () =>
            (await Promise.all([table.boundingBox(), source.boundingBox()])).map((box) => ({
              x: box!.x,
              width: box!.width,
            }));
          await Promise.all([table.waitFor(), source.waitFor()]);
          await waitForChatScrollIdle(page);
          const before = await geometry();
          for (const comment of ["First note", "Second note"]) {
            await addComment(page, source, comment);
            await expect.poll(geometry).toEqual(before);
          }
          const chip = page.locator(".chat-attachments-preview .chat-selection-annotations__chip");
          const trigger = chip.getByRole("button", { name: /^\d+ comments?$/ });
          await page.mouse.move(0, 0);
          const restingBounds = await chip.boundingBox();
          await chip.hover();
          await preview.waitFor({ state: "visible" });
          expect(await chip.boundingBox()).toEqual(restingBounds);
          const deletes = button(preview, "Delete comment");
          await deletes.first().click();
          await expect.poll(() => chip.textContent()).toContain("1 comment");
          await expect.poll(geometry).toEqual(before);
          expect(await page.locator("openclaw-toast-host [role=status]").count()).toBe(0);
          await page.waitForTimeout(250);
          expect(await preview.isVisible()).toBe(true);
          await expectFocus(deletes.first());
          expect(await preview.textContent()).not.toContain("First note");
          expect(await button(preview, "Edit comment 1").count()).toBe(1);
          expect(await button(preview, "Edit comment 2").count()).toBe(0);
          await page.keyboard.press("Escape");
          await expect.poll(() => preview.isVisible()).toBe(false);
          await trigger.press("Space");
          await preview.waitFor({ state: "visible" });
          await composer.click();
          await expect.poll(() => preview.isVisible()).toBe(false);
          await trigger.focus();
          await page.keyboard.press("Tab");
          const clear = button(page, "Remove all comments");
          expect(await focused(clear)).toBe(true);
          await page.keyboard.press("Shift+Tab");
          expect(await focused(trigger)).toBe(true);
          await page.keyboard.press("Tab");
          await page.keyboard.press("Enter");
          await chip.waitFor({ state: "detached" });
          await expect.poll(geometry).toEqual(before);
          await expectFocus(composer);
          expect(await composer.inputValue()).toBe("Preserve the draft.");
          expect(await page.locator("openclaw-toast-host [role=status]").count()).toBe(0);
          await sendWithoutComments(page, gateway);
        },
      );
    },
  );

  it("keeps a pin edit when scrolling removes its passage from view", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const history = Array.from({ length: 81 }, (_, i) => ({
        role: i % 2 ? "assistant" : "user",
        content: `Deployment step ${i + 1}.`,
      }));
      const { source, input, composer } = await openChat(page, passage, [
        ...history,
        { role: "assistant", content: passage },
      ]);
      await source.waitFor();
      await waitForChatScrollIdle(page);
      await addComment(page, source, "Check the plan.");
      const pin = button(page, "Edit comment 1");
      await pin.waitFor({ state: "visible" });
      await waitForChatScrollIdle(page);
      await pin.click();
      await input.fill("Check the rollback plan.");
      const thread = page.locator(".chat-thread");
      await scrollChatThreadToTop(page);
      await expect
        .poll(async () => {
          const box = await source.boundingBox();
          const view = (await thread.boundingBox())!;
          return box !== null && box.y < view.y + view.height;
        })
        .toBe(false);
      await pin.waitFor({ state: "hidden" });
      expect(await input.isVisible()).toBe(true);
      expect(await focused(input)).toBe(true);
      await input.press("Enter");
      await expectFocus(composer);
      await thread.evaluate((element) => (element.scrollTop = element.scrollHeight));
      await waitForChatScrollIdle(page);
      await pin.click();
      expect(await input.inputValue()).toBe("Check the rollback plan.");
      await input.fill("Confirm the rollback plan.");
      await input.press("Enter");
      await expectFocus(pin);
    });
  });

  it("opens an offscreen comment from the composer without dismissing its own editor", async () => {
    await suite.withPage(
      { viewport: pageOptions.viewport, reducedMotion: "reduce" },
      async ({ page }) => {
        const filler = Array.from(
          { length: 35 },
          (_, i) => `Deployment context paragraph ${i + 1}.`,
        ).join("\n\n");
        const ui = await openChat(page, `${passage}\n\n${filler}`);
        const { source, input, chip, preview } = ui;
        await source.scrollIntoViewIfNeeded();
        await waitForChatScrollIdle(page);
        await addComment(page, source, "Keep the source context.");
        const thread = page.locator(".chat-thread");
        await thread.evaluate((element) => {
          element.scrollTop = element.scrollHeight;
        });
        await waitForChatScrollIdle(page);
        const sourceBox = await source.boundingBox();
        const threadBox = await thread.boundingBox();
        expect(sourceBox!.y + sourceBox!.height).toBeLessThan(threadBox!.y);
        const trigger = chip.getByRole("button", { name: "1 comment", exact: true });
        await chip.hover();
        await button(preview, "Edit comment 1").click();
        await waitForChatScrollIdle(page);
        await input.fill("Edited from the composer.");
        await button(ui.editor, "Save").click();
        await expectFocus(trigger);
        await chip.hover();
        await preview
          .getByText("Edited from the composer.", { exact: true })
          .waitFor({ state: "visible" });
        await button(preview, "Edit comment 1").click();
        await input.fill("Discard this edit.");
        await input.press("Escape");
        await expectFocus(trigger);
        await trigger.press("Space");
        await button(preview, "Edit comment 1").click();
        await input.fill("Discard after scrolling.");
        await scrollChatThreadToTop(page);
        await button(ui.editor, "Cancel").click();
        await expectFocus(trigger);
        await trigger.press("Space");
        await button(preview, "Edit comment 1").click();
        await input.press("Escape");
        await expectFocus(trigger);
      },
    );
  });
});
