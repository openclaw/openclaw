import { expect as browserExpect } from "playwright/test";
import { expect, it } from "vitest";
import { prepareChatHistoryFixture } from "../test-helpers/chat-activity-fixtures.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "External source message rows" });
const sessionKey = "agent:main:telegram:group:123";

suite.define(() => {
  it("keeps the reply text and the other-destination row, not the confirmed source send", () =>
    suite.withPage(
      { viewport: { width: 1200, height: 900 }, reducedMotion: "reduce" },
      async ({ page }) => {
        const reply = "The itinerary is ready.";
        const final = "That completes the travel update.";
        const sends = [
          { id: "here", target: "telegram:123", message: reply },
          { id: "elsewhere", target: "telegram:456", message: "A separate update." },
        ];
        const history = prepareChatHistoryFixture(
          [
            { role: "user", content: "Send the travel updates." },
            {
              role: "assistant",
              stopReason: "toolUse",
              content: sends.map(({ id, target, message }) => ({
                type: "toolCall",
                id,
                name: "message",
                arguments: { action: "send", final: false, target, message },
              })),
            },
            ...sends.map(({ id, target }) => ({
              role: "toolResult",
              toolName: "message",
              toolCallId: id,
              isError: false,
              content: [{ type: "text", text: "Delivered." }],
              details: {
                channel: "telegram",
                to: target,
                deliveryStatus: "sent",
                ...(id === "here" ? { sourceReplyRoute: "current-source" } : {}),
                messageDelivery: {
                  status: "settled",
                  partialDelivery: false,
                  primaryPlatformMessageId: id,
                  createdThreadIds: [],
                },
              },
            })),
            {
              role: "assistant",
              content: [{ type: "text", text: reply }],
              openclawDeliveryMirror: {
                kind: "message-tool-source-reply",
                final: false,
                toolCallId: "here",
              },
            },
            { role: "assistant", content: final, stopReason: "stop" },
          ].map((message, index) => ({
            ...message,
            runId: "travel-updates",
            timestamp: 1_800_000_000_000 + index * 1000,
          })),
        );
        await installMockGateway(page, {
          sessionKey,
          historyMessages: history.messages,
          methodResponses: { "chat.history": history },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const thread = page.locator(".chat-thread");
        await browserExpect(thread.getByText(reply, { exact: true })).toBeVisible();
        await browserExpect(thread.getByText(final, { exact: true })).toBeVisible();
        const closed = thread.locator('.chat-activity-group__summary[aria-expanded="false"]');
        for (let depth = 0; depth < 4 && (await closed.count()) > 0; depth++) {
          await closed.first().click();
        }
        const labels = await thread.locator(".chat-tool-row__title:visible").allTextContents();
        if (process.env.OPENCLAW_UPDATE_E2E_SCREENSHOTS === "1") {
          await thread.screenshot({
            path: `${suite.artifactDir}/external-source-message-rows.png`,
            animations: "disabled",
          });
        }
        expect(
          labels.filter((label) => /message/i.test(label)),
          JSON.stringify(labels),
        ).toHaveLength(1);
        const calls = history.activity.flatMap((entry) =>
          entry.items.map((item) => item.toolCallId),
        );
        expect(calls).toContain("elsewhere");
        expect(calls).not.toContain("here");
      },
    ));
});
