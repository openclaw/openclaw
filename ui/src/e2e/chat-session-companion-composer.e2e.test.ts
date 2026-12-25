import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import type { ChatSendShortcut } from "../app/settings.ts";
import {
  controlUiBundledSettingsStorageKey,
  installMockGateway,
  type MockGatewayControls,
} from "../test-helpers/control-ui-e2e.ts";
import { confirmIme } from "./chat-flow.test-support.ts";
import {
  chatInputs,
  openSideDraft,
  sideDraftPane,
  sideForkResponse,
  visibleChats,
} from "./chat-side-fork.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "side-chat composer" });
type SideChatRun = (gateway: MockGatewayControls, composer: Locator, page: Page) => Promise<void>;
const ask = "sessions.create";
const fork = { fork: true, surface: "side-chat" };
async function withSideChat(run: SideChatRun, chatSendShortcut: ChatSendShortcut = "enter") {
  await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
    await page.addInitScript(
      ({ key, shortcut }) => {
        localStorage.setItem(key, JSON.stringify({ chatSendShortcut: shortcut }));
      },
      { key: controlUiBundledSettingsStorageKey(suite.server.baseUrl), shortcut: chatSendShortcut },
    );
    const gateway = await installMockGateway(page, {
      methodResponses: sideForkResponse,
    });
    await page.goto(`${suite.server.baseUrl}chat`);
    await run(gateway, await openSideDraft(page), page);
  });
}

async function dropSideChatImage(
  composer: Locator,
  fileName: string,
  image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/woAAn8B9FD5fHAAAAAASUVORK5CYII=",
) {
  await composer.evaluate(
    (element, file) => {
      const dataTransfer = new DataTransfer();
      const bytes = Uint8Array.from(atob(file.content), (c) => c.charCodeAt(0));
      dataTransfer.items.add(new File([bytes], file.name, { type: "image/png" }));
      for (const type of ["dragenter", "dragover", "drop"]) {
        element.dispatchEvent(
          new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }),
        );
      }
    },
    { content: image, name: fileName },
  );
  const side = sideDraftPane(composer.page());
  const preview = side.locator('.chat-attachment-thumb[aria-busy="false"] img');
  await preview.waitFor();
  await preview.evaluate((element) => (element as HTMLImageElement).decode());
  await expect.poll(() => side.locator(".chat-send-btn--send").isEnabled()).toBe(true);
  return image;
}

function composerHeight(composer: Locator) {
  return composer.evaluate((element) => element.getBoundingClientRect().height);
}

suite.define(() => {
  it("sends a picked image without a written question", async () => {
    await withSideChat(async (gateway, composer, page) => {
      const side = sideDraftPane(page);
      const fileName = "image-only.png";
      const image =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/woAAn8B9FD5fHAAAAAASUVORK5CYII=";
      await side.locator(".agent-chat__photo-input").setInputFiles({
        name: fileName,
        mimeType: "image/png",
        buffer: Buffer.from(image, "base64"),
      });
      await side.locator('.chat-attachment-thumb[aria-busy="false"] img').waitFor();
      expect(await composer.inputValue()).toBe("");
      const send = side.locator(".chat-send-btn--send");
      await expect.poll(() => send.isEnabled()).toBe(true);
      await send.click();
      const request = await gateway.waitForRequest(ask);
      expect(request.params).toMatchObject({
        ...fork,
        attachments: [{ mimeType: "image/png", fileName, content: image }],
      });
      expect(request.params).not.toHaveProperty("message");
      expect(await gateway.getRequests(ask)).toHaveLength(1);
    });
  });

  it("keeps a dropped image in the fork and sends it with its question", async () => {
    await withSideChat(async (gateway, composer, page) => {
      const fileName = "side.png";
      const image = await dropSideChatImage(composer, fileName);
      expect(await visibleChats(page).first().locator(".chat-attachment-thumb").count()).toBe(0);
      await composer.fill("Describe this");
      await composer.press("Enter");
      expect((await gateway.waitForRequest(ask)).params).toMatchObject({
        ...fork,
        message: "Describe this",
        attachments: [{ mimeType: "image/png", fileName, content: image }],
      });
    });
  });

  it.each(["Enter", "Control+Enter", "Meta+Enter"])(
    "preserves newlines and sends with the configured %s shortcut",
    async (shortcut) => {
      const plain = shortcut === "Enter";
      await withSideChat(
        async (gateway, composer, page) => {
          const empty = plain ? await composerHeight(composer) : null;
          const initial = plain
            ? "Explain the next step and remaining checks. ".repeat(6).trim()
            : "Explain the next step.";
          const continuation = plain ? "Include the final verification." : "Include the checks.";
          await composer.fill(initial);
          if (empty !== null) {
            expect(await composer.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
            expect(await composerHeight(composer)).toBeGreaterThan(empty);
            await composer.press("End");
          }
          await composer.press(plain ? "Shift+Enter" : "Enter");
          await page.keyboard.type(continuation);
          const question = `${initial}\n${continuation}`;
          expect(await composer.inputValue()).toBe(question);
          expect(await gateway.getRequests(ask)).toHaveLength(0);
          if (plain) {
            const confirmationConsumed = await confirmIme(composer, "");
            expect(confirmationConsumed).toBe(false);
            expect(await composer.inputValue()).toBe(question);
            expect(await gateway.getRequests(ask)).toHaveLength(0);
            await composer.dispatchEvent("keyup", { key: "Enter" });
          }
          await composer.press(shortcut);
          const request = await gateway.waitForRequest(ask);
          expect(request.params).toMatchObject({ ...fork, message: question });
          await expect.poll(() => sideDraftPane(page).count()).toBe(0);
          await expect.poll(() => chatInputs(page).count()).toBe(2);
          const created = chatInputs(page).last();
          await expect.poll(() => created.inputValue()).toBe("");
          if (empty !== null) {
            await expect.poll(() => composerHeight(created)).toBe(empty);
          }
        },
        plain ? "enter" : "modifier-enter",
      );
    },
  );
});
