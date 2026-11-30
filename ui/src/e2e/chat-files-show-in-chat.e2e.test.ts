import { expect, it } from "vitest";
import { chatFixture, composer } from "./chat-flow-fixtures.test-support.ts";
import {
  controlUiSessionUrl,
  createChatFlowE2eSuite,
  exactButton,
} from "./chat-flow.test-support.ts";
import { polledClipboard, polledCount } from "./chat-presentation.test-support.ts";
import { openChatSidePanelType } from "./chat-side-panel.test-support.ts";

const suite = createChatFlowE2eSuite();
const sessionKey = "agent:main:dashboard:museum-preparation";
const firstText = "Use the attached checklist for the gallery opening.";
const secondText = "Here is the floor plan for the north gallery.";
const upload = (seq: number, content: string, fileName: string) => ({
  role: "user",
  content,
  timestamp: 1_800_000_000_000 + seq * 60_000,
  __openclaw: {
    id: `upload-${seq}`,
    seq,
    media: [
      {
        url: "data:application/pdf;base64,JVBERi0xLjQKJSVFT0YK",
        kind: "file",
        fileName,
        contentType: "application/pdf",
      },
    ],
  },
});

suite.define(() => {
  it("reveals and copies the selected upload from Files despite a transcript filter", async () => {
    const { page, gateway, context } = await chatFixture(
      suite,
      {
        sessionKey,
        sessions: [
          {
            key: sessionKey,
            kind: "direct",
            label: "Gallery opening",
            modelProvider: "openai",
            model: "gpt-4.1",
            updatedAt: 1_800_000_120_000,
          },
        ],
        historyMessages: [
          upload(1, firstText, "checklist.pdf"),
          upload(2, secondText, "floor-plan.pdf"),
          {
            role: "assistant",
            content: "The inventory is ready for review.",
            timestamp: 1_800_000_180_000,
            __openclaw: { id: "inventory", seq: 3 },
          },
        ],
      },
      { viewport: { width: 1360, height: 820 }, reducedMotion: "reduce" },
    );
    const url = controlUiSessionUrl(suite.server.baseUrl, sessionKey);
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: new URL(url).origin,
    });
    await page.goto(url);
    await page.getByText(firstText, { exact: true }).waitFor();
    await openChatSidePanelType(page, "Files");
    const search = page.getByRole("textbox", { name: "Search loaded messages", exact: true });
    await composer(page).focus();
    await page.keyboard.press(
      await page.evaluate(() =>
        /Mac|iPhone|iPad|iPod/.test(navigator.platform) ? "Meta+f" : "Control+f",
      ),
    );
    await search.fill("inventory");
    const bubble = (seq: number) => page.locator(`.chat-bubble[data-entry-id="upload-${seq}"]`);
    await polledCount(bubble(1)).toBe(0);
    const show = (name: string) => exactButton(page, `Show ${name} in chat`);
    for (const [seq, name, text] of [
      [1, "checklist.pdf", firstText],
      [2, "floor-plan.pdf", secondText],
    ] as const) {
      await show(name).click();
      await polledCount(search).toBe(0);
      await page.locator(`.chat-bubble--reply-target[data-entry-id="upload-${seq}"]`).waitFor();
      await bubble(seq).getByText(text, { exact: true }).click({ button: "right" });
      await page.getByRole("menuitem", { name: "Copy as markdown", exact: true }).click();
      await polledClipboard(page).toBe(text);
    }
    expect(page.url()).toBe(url);
    expect(await gateway.getRequests("chat.send")).toHaveLength(0);
  });

  it("pages to the catalog message and never substitutes another upload for a missing one", async () => {
    const older = upload(1, firstText, "checklist.pdf");
    const missing = upload(2, "Not in history.", "missing.pdf");
    const messages = Array.from({ length: 32 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: `Gallery note ${i + 1}.`,
      timestamp: 1_800_000_180_000 + i,
      __openclaw: { seq: i + 3, id: `note-${i + 1}` },
    }));
    const sessionId = "gallery-session";
    const tail = {
      sessionId,
      messages,
      hasMore: true,
      olderCursor: "older-gallery",
      totalMessages: 33,
    };
    const { page, gateway } = await chatFixture(suite, {
      sessionKey,
      sessions: [{ key: sessionKey, sessionId }],
      historyMessages: messages,
      methodResponses: {
        "chat.startup": tail,
        "chat.history": {
          cases: [
            {
              match: { cursor: "older-gallery" },
              response: { sessionId, messages: [older], hasMore: false, totalMessages: 33 },
            },
            { response: tail },
          ],
        },
        "artifacts.list": { artifacts: [], attachments: { sessionId, messages: [older, missing] } },
      },
    });
    const url = controlUiSessionUrl(suite.server.baseUrl, sessionKey);
    await page.goto(url);
    await page.getByText("Gallery note 32.", { exact: true }).waitFor();
    await openChatSidePanelType(page, "Files");
    const historyReads = () => gateway.getRequests("chat.history", { cursor: "older-gallery" });
    expect(await historyReads()).toHaveLength(0);
    await exactButton(page, "Show checklist.pdf in chat").click();
    const target = page.locator('.chat-bubble--reply-target[data-entry-id="upload-1"]');
    await target.waitFor();
    expect(await target.textContent()).toContain(firstText);
    await expect
      .poll(() =>
        target.evaluate((node) => {
          const rect = node.getBoundingClientRect();
          return node.contains(
            document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
          );
        }),
      )
      .toBe(true);
    expect(await historyReads()).toHaveLength(1);
    await target.waitFor({ state: "detached" });
    await exactButton(page, "Show missing.pdf in chat").click();
    await page.getByText("The original message is unavailable.", { exact: true }).waitFor();
    expect(await page.locator(".chat-bubble--reply-target").count()).toBe(0);
    expect(page.url()).toBe(url);
  });
});
