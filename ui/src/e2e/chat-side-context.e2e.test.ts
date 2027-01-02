import { expect, it } from "vitest";
import { controlUiSessionPath, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { visibleChats } from "./chat-side-fork.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Side chat context" });

suite.define(() => {
  it.each([true, false])("opens an untitled Side chat (copied history: %s)", async (copied) => {
    await suite.withPage({ viewport: { width: 1120, height: 680 } }, async ({ page }) => {
      const key = "agent:main:dashboard:draft";
      await installMockGateway(page, {
        sessionKey: key,
        sessions: [
          {
            key,
            createdVia: "operator",
            createdSurface: "side-chat",
            titlePending: true,
            kind: "direct",
            updatedAt: Date.now(),
          },
        ],
        historyMessages: [
          {
            role: "assistant",
            content: "Original plan",
            __openclaw: {
              id: "one",
              seq: 1,
              transcriptPosition: {
                source: "example",
                rawSeq: 1,
                ...(copied ? { inherited: true } : {}),
              },
            },
          },
        ],
      });
      await page.goto(new URL(controlUiSessionPath(key), suite.server.baseUrl).href);
      await expect
        .poll(() => page.locator(".chat-pane__session-title-text").textContent())
        .toBe("Side chat");
      const show = page.getByRole("button", { name: "Show context", exact: true });
      const original = page.getByText("Original plan", { exact: false }).first();
      if (copied) {
        await show.click();
        await original.waitFor();
        await page.getByRole("button", { name: "Hide context", exact: true }).click();
        await show.waitFor();
        expect(await original.isVisible()).toBe(false);
      } else {
        await original.waitFor();
        expect(await show.count()).toBe(0);
      }
    });
  });

  it.each([true, false])(
    "keeps the original conversation available (Side chat: %s)",
    async (side) => {
      await suite.withPage({ viewport: { width: 1120, height: 680 } }, async ({ page }) => {
        const key = "agent:main:review";
        const original = "Start with 5% of traffic.";
        const question = "Who decides whether to pause?";
        await installMockGateway(page, {
          sessionKey: key,
          sessions: [
            {
              key,
              label: "Release review",
              createdVia: "operator",
              ...(side ? { createdSurface: "side-chat" } : {}),
              forkedFromParent: true,
              parentSessionKey: "agent:main:plan",
              kind: "direct",
              updatedAt: Date.now(),
            },
          ],
          historyMessages: [
            {
              role: "assistant",
              content: original,
              __openclaw: {
                id: "copy",
                seq: 1,
                transcriptPosition: { source: "example", rawSeq: 1, inherited: true },
              },
            },
            { role: "user", content: question },
          ],
        });
        await page.goto(new URL(controlUiSessionPath(key), suite.server.baseUrl).href);
        const chat = visibleChats(page).last();
        await chat.getByText(question, { exact: false }).first().waitFor();
        const show = chat.getByRole("button", { name: "Show context", exact: true });
        const message = chat.getByText(original, { exact: false }).first();
        await expect
          .poll(() => chat.locator(".chat-pane__session-title-text").textContent())
          .toBe(side ? "Side chat · Release review" : "Release review");
        if (!side) {
          await message.waitFor();
          expect(await show.count()).toBe(0);
          return;
        }
        await show.waitFor();
        expect(await message.isVisible()).toBe(false);
        const bubble = chat.locator(".chat-group.user .chat-bubble").filter({ hasText: question });
        const showBottom = await show.evaluate((el) => el.getBoundingClientRect().bottom);
        const bubbleTop = await bubble.first().evaluate((el) => el.getBoundingClientRect().top);
        expect(bubbleTop - showBottom).toBeGreaterThanOrEqual(12);
        await show.click();
        await message.waitFor();
        await chat.getByRole("button", { name: "Hide context", exact: true }).click();
        await show.waitFor();
        expect(await message.isVisible()).toBe(false);
        await chat.getByText(question, { exact: false }).first().waitFor();
      });
    },
  );
});
