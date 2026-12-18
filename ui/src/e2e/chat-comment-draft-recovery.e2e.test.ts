import type { Page } from "playwright";
import { expect, it } from "vitest";
import { storedChatOutboxScopeKey } from "../lib/chat/outbox-store.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  captureUiProof,
  chatSessionListResponse,
  waitForChatScrollIdle,
} from "./chat-flow.test-support.ts";
import { selectTextAndReleasePointer } from "./chat-presentation.test-support.ts";
import { sideForkResponse, sideForkKey, chatInputs } from "./chat-side-fork.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { waitForCommittedComposerDraft } from "./settle.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Unsent highlight comment recovery" });
const passage = "Review the deployment checklist before the release.";

async function reloadAfterCommentSave(page: Page, text: string | null) {
  await waitForCommittedComposerDraft(
    page,
    `chat:v3:${storedChatOutboxScopeKey({ agentId: "main", sessionKey: sideForkKey })}`,
    text,
    0,
  );
  const navigated = page.waitForEvent("framenavigated", (frame) => frame === page.mainFrame());
  await page.reload();
  await navigated;
}

suite.define(() => {
  it("restores a comment-only side-chat draft after reloading and preserves edits and removal", async () => {
    await suite.withPage(
      { viewport: { width: 1440, height: 900 }, locale: "en-US" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          methodResponses: sideForkResponse,
          historyMessages: [{ role: "assistant", content: passage }],
        });
        await page.goto(suite.server.baseUrl + "chat");
        const source = page
          .locator(".chat-group.assistant .chat-text p")
          .filter({ hasText: passage });
        await source.waitFor();
        await waitForChatScrollIdle(page);
        await selectTextAndReleasePointer(source);
        const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
        await toolbar.getByRole("button", { name: "Ask in side chat", exact: true }).click();
        const input = page
          .getByRole("dialog", { name: "Comment", exact: true })
          .getByRole("textbox");
        await input.fill("Confirm the checklist owner.");
        await input.press("Enter");
        const child = chatInputs(page).last();
        const draft = `> Review the deployment checklist before the release\\.\n\nConfirm the checklist owner.`;
        await expect.poll(() => child.inputValue()).toBe(draft);
        await gateway.setSessionsListResponse(
          chatSessionListResponse(
            ["agent:main:main", sideForkKey].map((key) => ({
              key,
              label: key,
              kind: "direct",
              updatedAt: 1,
            })),
          ),
        );
        await reloadAfterCommentSave(page, draft);
        await expect.poll(() => child.inputValue()).toBe(draft);
        const edited = draft.replace("checklist owner", "revised checklist owner");
        await child.fill(edited);
        await reloadAfterCommentSave(page, edited);
        await expect.poll(() => child.inputValue()).toBe(edited);
        await child.fill("");
        await reloadAfterCommentSave(page, null);
        await expect.poll(() => child.inputValue()).toBe("");
      },
    );
  });
  it("restores main-chat selection comments as visible inline pins with the same highlighted source", async () => {
    await suite.withPage(
      { viewport: { width: 1440, height: 900 }, locale: "en-US" },
      async ({ page }) => {
        await installMockGateway(page, {
          historyMessages: [{ role: "assistant", content: passage }],
        });
        await page.goto(suite.server.baseUrl + "chat");
        const source = page
          .locator(".chat-group.assistant .chat-text p")
          .filter({ hasText: passage });
        await source.waitFor();
        await waitForChatScrollIdle(page);
        await selectTextAndReleasePointer(source);
        await page
          .getByRole("toolbar", { name: "Selection actions" })
          .getByRole("button", { name: "Add to chat", exact: true })
          .click();
        const editor = page.getByRole("dialog", { name: "Comment", exact: true });
        const comment = "Keep this main-chat inline comment.";
        await editor.getByRole("textbox").fill(comment);
        await editor.getByRole("textbox").press("Enter");
        await editor.waitFor({ state: "hidden" });
        const pin = page.locator(".chat-thread .chat-comment-pin");
        await pin.waitFor({ state: "visible" });
        expect(await pin.count()).toBe(1);
        await pin.click();
        await editor.waitFor({ state: "visible" });
        expect(await editor.getByRole("textbox").inputValue()).toBe(comment);
        const highlight = () =>
          page.evaluate(() =>
            Array.from(CSS.highlights.get("openclaw-comment") ?? [], (highlighted) => {
              const range = document.createRange();
              range.setStart(highlighted.startContainer, highlighted.startOffset);
              range.setEnd(highlighted.endContainer, highlighted.endOffset);
              return range.toString();
            }),
          );
        expect(await highlight()).toEqual([passage]);
        await captureUiProof(suite, page, "main-inline", "before-document-reload.png");
        await page.keyboard.press("Escape");
        await editor.waitFor({ state: "hidden" });
        await page.reload();
        await pin.waitFor({ state: "visible" });
        expect(await pin.count()).toBe(1);
        await pin.click();
        await editor.waitFor({ state: "visible" });
        expect(await editor.getByRole("textbox").inputValue()).toBe(comment);
        expect(await highlight()).toEqual([passage]);
      },
    );
  });
});
