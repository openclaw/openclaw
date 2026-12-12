import { expect, it } from "vitest";
import {
  controlUiSessionUrl,
  createChatFlowE2eSuite,
  exactButton,
  installMockGateway,
  requireRecord,
  requireString,
  openAiAuthor,
} from "./chat-flow.test-support.ts";
import { polledAttribute, polledCount, polledText } from "./chat-presentation.test-support.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";

const suite = createChatFlowE2eSuite();
const earlierText = "I am checking the lunar exhibit inventory.";
const finalText = "The lunar exhibit inventory is complete.";

suite.define(() => {
  it.each([
    [
      "visible final answer after replying through transcript search",
      "inventory-final_answer",
      false,
    ],
    ["folded earlier assistant message from a saved reply", "inventory-earlier", false],
    ["deep earlier message in standalone work from a saved reply", "inventory-earlier", true],
  ] as const)("reveals the %s", async (_name, sourceId, deepWork) => {
    const sourceText = sourceId === "inventory-final_answer" ? finalText : earlierText;
    const savedReply = sourceId !== "inventory-final_answer";
    const followup = "Please explain that step in more detail.";
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const sessionKey = `agent:main:dashboard:reply-reveal-${sourceId}`;
      const settledRunId = "museum-inventory-run";
      // Keep enough work to exercise scrolling after the group expands.
      const earlierWork = deepWork
        ? Array.from({ length: 64 }, (_, index) => ({
            role: index % 2 === 0 ? "assistant" : "toolResult",
            ...(index % 2 === 0
              ? { ...openAiAuthor, phase: "commentary" }
              : { toolName: "read", toolCallId: `inventory-read-${index}` }),
            content: `Inspecting museum room ${index + 1}.`,
            timestamp: 1_800_000_000_001 + index,
            __openclaw: { id: `inventory-work-${index}`, seq: index + 2 },
          }))
        : [];
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      const gateway = await installMockGateway(page, {
        sessionKey,
        historyMessages: [
          {
            role: "user",
            content: "Prepare the museum inventory.",
            timestamp: 1_800_000_000_000,
            __openclaw: {
              id: "inventory-prompt",
              seq: 1,
              ...(!deepWork ? { idempotencyKey: `${settledRunId}:user` } : {}),
            },
          },
          ...earlierWork,
          {
            role: "assistant",
            ...(!deepWork ? { runId: settledRunId } : {}),
            ...openAiAuthor,
            phase: "commentary",
            content: earlierText,
            timestamp: 1_800_000_000_001 + earlierWork.length,
            __openclaw: { id: "inventory-earlier", seq: 2 + earlierWork.length },
          },
          {
            role: "assistant",
            phase: "final_answer",
            stopReason: "stop",
            ...(!deepWork ? { runId: settledRunId } : {}),
            ...openAiAuthor,
            content: finalText,
            timestamp: 1_800_000_000_002 + earlierWork.length,
            __openclaw: { id: "inventory-final_answer", seq: 3 + earlierWork.length },
          },
          ...(savedReply
            ? [
                {
                  role: "user",
                  content: followup,
                  timestamp: 1_800_000_000_003 + earlierWork.length,
                  __openclaw: {
                    id: "inventory-saved-reply",
                    seq: 4 + earlierWork.length,
                    replyToId: sourceId,
                  },
                },
              ]
            : []),
        ],
      });
      const pane = page.locator(".chat-pane-cache__pane--active");
      const source = pane.locator(`.chat-bubble[data-entry-id="${sourceId}"]`);
      const earlierMessage = pane.locator('.chat-bubble[data-entry-id="inventory-earlier"]');
      const workToggle = pane.locator(".chat-work-group button");
      // Check the destination rather than a frame during smooth scrolling.
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await polledAttribute(workToggle, "aria-expanded").toBe("false");
      expect(await earlierMessage.count()).toBe(0);

      if (!savedReply) {
        const composer = pane.locator(".agent-chat__composer-combobox textarea");
        await composer.focus();
        const shortcut = await page.evaluate(() =>
          /Mac|iPhone|iPad|iPod/.test(navigator.platform) ? "Meta+f" : "Control+f",
        );
        await page.keyboard.press(shortcut);
        const search = pane.getByRole("textbox", { name: "Search loaded messages", exact: true });
        await search.fill(sourceText);
        await polledCount(pane.locator('.chat-bubble[data-entry-id="inventory-prompt"]')).toBe(0);
        await source.waitFor({ state: "visible" });
        await source.click({ button: "right" });
        await page
          .locator(".chat-reply-context-menu")
          .getByRole("menuitem", { name: "Reply to message", exact: true })
          .click();
        await polledText(pane.locator(".chat-reply-preview__text")).toBe(sourceText);

        await composer.fill(followup);
        await exactButton(pane, "Send message").click();
        const params = requireRecord((await gateway.waitForRequest("chat.send")).params);
        expect(params).toMatchObject({ sessionKey, message: followup, replyToId: sourceId });
        await expect.poll(() => composer.inputValue()).toBe("");
        await exactButton(pane, "Stop").waitFor({ state: "visible" });
        await gateway.emitChatFinal({
          sessionKey,
          runId: requireString(params.idempotencyKey, "reply run ID"),
          text: "Here is more detail about the inventory step.",
        });
        await exactButton(pane, "Close search").click();
      }
      await polledAttribute(workToggle, "aria-expanded").toBe("false");
      expect(await earlierMessage.count()).toBe(0);
      const preview = pane.locator(".chat-reply-attribution--inline");
      await expect.poll(() => preview.getByRole("button").count()).toBe(1);

      await preview.getByRole("button").click();
      await polledCount(
        pane.locator(`[data-entry-id="${sourceId}"].chat-bubble--reply-target`),
      ).toBe(1);
      await expect.poll(() => source.isVisible()).toBe(true);
      await expect
        .poll(() =>
          source.evaluate((element) => {
            const thread = element.closest(".chat-thread");
            if (!thread) {
              throw new Error("Reply target is outside the transcript");
            }
            const target = element.getBoundingClientRect();
            const viewport = thread.getBoundingClientRect();
            return {
              vertical:
                Math.min(target.bottom, viewport.bottom) > Math.max(target.top, viewport.top),
              horizontal:
                Math.min(target.right, viewport.right) > Math.max(target.left, viewport.left),
            };
          }),
        )
        .toEqual({ vertical: true, horizontal: true });
      expect(await source.textContent()).toContain(sourceText);
      expect(await gateway.getRequests("chat.send")).toHaveLength(savedReply ? 0 : 1);
      expect(pageErrors).toEqual([]);
    });
  });
});
