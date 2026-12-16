import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const PNG_PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const suite = createControlUiE2eSuite({ name: "Attachment failure announcements" });

suite.define(() => {
  it.each(["ordinary", "completed"])(
    "announces a long %s reply's named failure without announcing initial history",
    (flow) =>
      suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
        async ({ page }) => {
          const message = (label: string, id: string, seq: number, timestamp: number) => ({
            role: "assistant",
            timestamp,
            __openclaw: { id, seq },
            content: [
              { type: "text", text: "Here is the requested summary. ".repeat(25) },
              {
                type: "attachment_error",
                attachment: { code: "file-not-found", kind: "document", label },
              },
            ],
          });
          const existing = message("previous.pdf", "existing-reply", 1, 1);
          const gateway = await installMockGateway(page, { historyMessages: [existing] });
          await page.goto(`${suite.server.baseUrl}chat`);
          await page
            .locator(".chat-assistant-attachment-card", { hasText: "previous.pdf" })
            .waitFor();
          const announcement = page.locator(".chat-transcript-announcement");
          expect(await announcement.getAttribute("role")).toBe("status");
          expect(await announcement.getAttribute("aria-live")).toBe("polite");
          expect(await announcement.getAttribute("aria-atomic")).toBe("true");
          expect(await announcement.textContent()).toBe("");
          let runId: string | undefined;
          if (flow === "completed") {
            await page
              .locator(".agent-chat__composer-combobox textarea")
              .fill("Send the summary PDF");
            await page.getByRole("button", { name: "Send message" }).click();
            const request = await gateway.waitForRequest("chat.send");
            expect(request.params).toMatchObject({
              sessionKey: "agent:main:main",
              message: "Send the summary PDF",
              deliver: false,
              idempotencyKey: expect.any(String),
            });
            runId = (request.params as { idempotencyKey: string }).idempotencyKey;
          }
          const reply = {
            ...message("missing.pdf", "appended-reply", 3, Date.now()),
            ...(runId ? { runId, phase: "final_answer" } : {}),
          };
          await gateway.setHistoryMessages([existing, reply]);
          await gateway.emitGatewayEvent(runId ? "chat" : "session.message", {
            message: reply,
            sessionKey: "agent:main:main",
            ...(runId
              ? { runId, state: "final" }
              : {
                  messageId: "appended-reply",
                  messageSeq: 3,
                  activeRunIds: [],
                  hasActiveRun: false,
                }),
          });
          const card = page.locator(".chat-assistant-attachment-card", { hasText: "missing.pdf" });
          await card.waitFor();
          await card.scrollIntoViewIfNeeded();
          const cardText = await card.textContent();
          expect(cardText).toContain("Not sent");
          expect(cardText).toContain("File not found. Check the path and try again.");
          await expect.poll(() => announcement.textContent()).not.toBe("");
          const text = (await announcement.textContent()) ?? "";
          expect(text).toContain(
            "missing.pdf: Not sent. File not found. Check the path and try again.",
          );
          expect(text).toContain("Here is the requested summary.");
          expect(text.length).toBe(500);
        },
      ),
  );

  it("announces a delivered attachment by name, once, after its reply was spoken", () =>
    suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const existing = {
          role: "assistant",
          timestamp: 1,
          __openclaw: { id: "existing-reply", seq: 1 },
          content: [{ type: "text", text: "Earlier answer." }],
        };
        const gateway = await installMockGateway(page, { historyMessages: [existing] });
        await page.goto(`${suite.server.baseUrl}chat`);
        await page.getByText("Earlier answer.").waitFor();
        const announcement = page.locator(".chat-transcript-announcement");
        expect(await announcement.textContent()).toBe("");
        const publish = async (content: unknown[], seq: number) => {
          const reply = {
            role: "assistant",
            timestamp: Date.now(),
            __openclaw: { id: "report-reply", seq },
            content,
          };
          await gateway.setHistoryMessages([existing, reply]);
          await gateway.emitGatewayEvent("session.message", {
            message: reply,
            sessionKey: "agent:main:main",
            messageId: "report-reply",
            messageSeq: seq,
            activeRunIds: [],
            hasActiveRun: false,
          });
        };
        await publish([{ type: "text", text: "Here is the report.\nMEDIA:/tmp/report.pdf" }], 2);
        await expect.poll(() => announcement.textContent()).not.toBe("");
        expect(await announcement.textContent()).toBe(
          "Attached file: report.pdf Here is the report.",
        );
        await publish(
          [
            { type: "text", text: "Here is the report." },
            {
              type: "attachment",
              attachment: { url: "/media/summary.pdf", kind: "document", label: "summary.pdf" },
            },
          ],
          2,
        );
        await page.locator(".chat-assistant-attachment-card", { hasText: "summary.pdf" }).waitFor();
        await expect.poll(() => announcement.textContent()).toBe("Attached file: summary.pdf");
      },
    ));
  it("names an image reply once and stays on it when delivery replaces the directive", () =>
    suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const existing = {
          role: "assistant",
          timestamp: 1,
          __openclaw: { id: "existing-reply", seq: 1 },
          content: [{ type: "text", text: "Earlier answer." }],
        };
        const gateway = await installMockGateway(page, { historyMessages: [existing] });
        await page.goto(`${suite.server.baseUrl}chat`);
        await page.getByText("Earlier answer.").waitFor();
        // Record every non-empty live-region update, as a screen reader would hear them.
        await page.locator(".chat-transcript-announcement").evaluate((region) => {
          const spoken: string[] = [];
          Object.assign(window, { spoken });
          new MutationObserver(() => {
            if (region.textContent) {
              spoken.push(region.textContent);
            }
          }).observe(region, { childList: true, characterData: true, subtree: true });
        });
        const spoken = () =>
          page.evaluate(() => (window as unknown as { spoken: string[] }).spoken);
        const publish = async (content: unknown[]) => {
          const reply = {
            role: "assistant",
            timestamp: Date.now(),
            __openclaw: { id: "chart-reply", seq: 2 },
            content,
          };
          await gateway.setHistoryMessages([existing, reply]);
          await gateway.emitGatewayEvent("session.message", {
            message: reply,
            sessionKey: "agent:main:main",
            messageId: "chart-reply",
            messageSeq: 2,
            activeRunIds: [],
            hasActiveRun: false,
          });
        };
        await publish([{ type: "text", text: "MEDIA:/tmp/report.png" }]);
        await expect.poll(spoken).toEqual(["Attached file: report.png"]);
        await publish([
          { type: "image", data: PNG_PIXEL, mimeType: "image/png", alt: "report.png" },
        ]);
        await page
          .locator('[data-entry-id="chart-reply"] img[src^="data:image/png"]')
          .evaluate((image: HTMLImageElement) => image.decode());
        await page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              requestAnimationFrame(() => resolve());
            }),
        );
        expect(await spoken()).toEqual(["Attached file: report.png"]);
      },
    ));
});
