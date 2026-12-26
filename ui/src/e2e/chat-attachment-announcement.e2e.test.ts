import { expect, it } from "vitest";
import { controlUiSessionPath, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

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

  it("announces delivered attachments across same-ID updates without reading raw MEDIA directives", () =>
    suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const existing = {
          role: "assistant",
          timestamp: 1,
          __openclaw: { id: "existing-media", seq: 1 },
          content: [
            { type: "text", text: "Existing answer" },
            {
              type: "image",
              alt: "previous.png",
              url: "/api/chat/media/outgoing/agent%3Amain%3Amain/prev-1/full",
            },
          ],
        };
        const gateway = await installMockGateway(page, { historyMessages: [existing] });
        await page.goto(`${suite.server.baseUrl}chat`);
        await page.locator(".chat-text", { hasText: "Existing answer" }).waitFor();

        const announcement = page.locator(".chat-transcript-announcement");
        expect(await announcement.getAttribute("aria-live")).toBe("polite");
        expect(await announcement.textContent()).toBe("");

        await page.evaluate(() => {
          const el = document.querySelector(".chat-transcript-announcement");
          const updates: string[] = [];
          (window as unknown as { recordedAnnouncements?: string[] }).recordedAnnouncements =
            updates;
          if (!el) {
            return;
          }
          const observer = new MutationObserver(() => {
            const text = el.textContent?.trim() ?? "";
            if (text) {
              updates.push(text);
            }
          });
          observer.observe(el, { childList: true, characterData: true, subtree: true });
        });

        // 1. Attachment-only provisional MEDIA: directive -> same-ID delivered managed image.
        const provisionalOnly = {
          role: "assistant",
          timestamp: Date.now(),
          __openclaw: { id: "media-only-reply", seq: 2 },
          content: [{ type: "text", text: "MEDIA:/managed/outbound/report.png" }],
        };
        await gateway.setHistoryMessages([existing, provisionalOnly]);
        await gateway.emitGatewayEvent("session.message", {
          message: provisionalOnly,
          sessionKey: "agent:main:main",
          messageId: "media-only-reply",
          messageSeq: 2,
          activeRunIds: [],
          hasActiveRun: false,
        });
        await expect.poll(() => page.locator(".chat-bubble").count()).toBeGreaterThanOrEqual(2);
        expect(await announcement.textContent()).toBe("");

        const deliveredOnly = {
          role: "assistant",
          timestamp: provisionalOnly.timestamp,
          __openclaw: { id: "media-only-reply", seq: 2 },
          content: [
            {
              type: "image",
              alt: "report.png",
              url: "/api/chat/media/outgoing/agent%3Amain%3Amain/att-1/full",
            },
          ],
        };
        await gateway.setHistoryMessages([existing, deliveredOnly]);
        await gateway.emitGatewayEvent("session.message", {
          message: deliveredOnly,
          sessionKey: "agent:main:main",
          messageId: "media-only-reply",
          messageSeq: 2,
          activeRunIds: [],
          hasActiveRun: false,
        });
        await expect.poll(() => announcement.textContent()).toBe("report.png");

        // 2. Prose + local MEDIA: directive -> same-ID delivered managed document.
        const provisionalMixed = {
          role: "assistant",
          timestamp: Date.now() + 1,
          __openclaw: { id: "mixed-reply", seq: 3 },
          content: [{ type: "text", text: "Your report.\nMEDIA:/managed/outbound/summary.pdf" }],
        };
        await gateway.setHistoryMessages([existing, deliveredOnly, provisionalMixed]);
        await gateway.emitGatewayEvent("session.message", {
          message: provisionalMixed,
          sessionKey: "agent:main:main",
          messageId: "mixed-reply",
          messageSeq: 3,
          activeRunIds: [],
          hasActiveRun: false,
        });
        await expect.poll(() => announcement.textContent()).toBe("Your report.");

        const deliveredMixed = {
          role: "assistant",
          timestamp: provisionalMixed.timestamp,
          __openclaw: { id: "mixed-reply", seq: 3 },
          content: [
            { type: "text", text: "Your report." },
            {
              type: "attachment",
              attachment: {
                kind: "document",
                label: "summary.pdf",
                url: "/api/chat/media/outgoing/agent%3Amain%3Amain/att-2/full",
              },
            },
          ],
        };
        await gateway.setHistoryMessages([existing, deliveredOnly, deliveredMixed]);
        await gateway.emitGatewayEvent("session.message", {
          message: deliveredMixed,
          sessionKey: "agent:main:main",
          messageId: "mixed-reply",
          messageSeq: 3,
          activeRunIds: [],
          hasActiveRun: false,
        });
        await expect.poll(() => announcement.textContent()).toBe("summary.pdf");

        // 3. Injected prose + external MEDIA: image URL.
        const injectedExternal = {
          role: "assistant",
          timestamp: Date.now() + 2,
          __openclaw: { id: "injected-reply", seq: 4 },
          content: [{ type: "text", text: "Your chart.\nMEDIA:https://example.com/chart.png" }],
        };
        await gateway.setHistoryMessages([
          existing,
          deliveredOnly,
          deliveredMixed,
          injectedExternal,
        ]);
        await gateway.emitGatewayEvent("session.message", {
          message: injectedExternal,
          sessionKey: "agent:main:main",
          messageId: "injected-reply",
          messageSeq: 4,
          activeRunIds: [],
          hasActiveRun: false,
        });
        await expect.poll(() => announcement.textContent()).toBe("Your chart. chart.png");

        const updates = await page.evaluate(
          () =>
            (window as unknown as { recordedAnnouncements?: string[] }).recordedAnnouncements ?? [],
        );
        expect(updates).toEqual([
          "report.png",
          "Your report.",
          "summary.pdf",
          "Your chart. chart.png",
        ]);
        for (const update of updates) {
          expect(update).not.toContain("MEDIA:");
          expect(update).not.toContain("/managed/outbound/");
        }
      },
    ));

  it("keeps inherited Side chat attachments quiet when Show context opens", () =>
    suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1120, height: 680 } },
      async ({ page }) => {
        const key = "agent:main:dashboard:side-attachment";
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
              content: [
                {
                  type: "image",
                  alt: "report.png",
                  url: "/api/chat/media/outgoing/agent%3Amain%3Aplan/side-report-1/full",
                },
              ],
              __openclaw: {
                id: "side-inherited-report",
                seq: 1,
                transcriptPosition: {
                  source: "example",
                  rawSeq: 1,
                  inherited: true,
                },
              },
            },
          ],
        });
        await page.goto(new URL(controlUiSessionPath(key), suite.server.baseUrl).href);
        await expect
          .poll(() => page.locator(".chat-pane__session-title-text").textContent())
          .toBe("Side chat");
        const announcement = page.locator(".chat-transcript-announcement");
        expect(await announcement.textContent()).toBe("");
        await page.evaluate(() => {
          const el = document.querySelector(".chat-transcript-announcement");
          const mutations: string[] = [];
          (
            window as unknown as { recordedSideChatMutations?: string[] }
          ).recordedSideChatMutations = mutations;
          if (!el) {
            return;
          }
          new MutationObserver(() => {
            mutations.push(el.textContent ?? "");
          }).observe(el, { childList: true, subtree: true, characterData: true });
        });
        const show = page.getByRole("button", { name: "Show context", exact: true });
        await show.click();
        await page.getByRole("button", { name: "Hide context", exact: true }).waitFor();
        await expect.poll(() => page.locator(".chat-bubble").count()).toBeGreaterThanOrEqual(1);
        await page.waitForTimeout(200);
        const sideChatMutations = await page.evaluate(
          () =>
            (window as unknown as { recordedSideChatMutations?: string[] })
              .recordedSideChatMutations ?? [],
        );
        expect(sideChatMutations).toEqual([]);
        expect(await announcement.textContent()).toBe("");
      },
    ));
});
