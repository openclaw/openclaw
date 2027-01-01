import { expect, it } from "vitest";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { twoFrames } from "./chat-presentation.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Chat privacy on reconnect and denial" });
const privateChat = createControlUiSessionRow(
  "agent:main:chat:11111111-1111-4111-8111-111111111111",
  "Synthetic private roster title",
  2,
);
const otherChat = createControlUiSessionRow(
  "agent:main:chat:22222222-2222-4222-8222-222222222222",
  "Synthetic authorized roster title",
  1,
);
const privateBody = "Synthetic private transcript";
const otherBody = "Synthetic authorized transcript";
const denial = "Synthetic access denied";
const history = (content: string) => ({
  messages: [{ role: "assistant", content, __openclaw: { id: content, seq: 1 } }],
});

suite.define(() => {
  it("does not show stale transcript or roster while reconnect reads are held", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          sessionKey: privateChat.key,
          sessions: [privateChat, otherChat],
          sessionTranscripts: {
            [privateChat.key]: history(privateBody),
            [otherChat.key]: history(otherBody),
          },
          subscriptionInitialHistory: false,
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, privateChat.key));
        await page.getByText(privateBody, { exact: true }).waitFor({ state: "visible" });
        const sidebar = page.locator("openclaw-app-sidebar");
        const oldRow = sidebar.locator(`[data-session-key="${privateChat.key}"]`);
        await oldRow.waitFor({ state: "visible" });
        expect(await page.locator(".chat-pane__session-title-text").textContent()).toBe(
          privateChat.label,
        );
        await gateway.setMethodDelay("sessions.describe", "forever");
        const startupAfter = await gateway.deferNext("chat.startup", {
          sessionKey: privateChat.key,
        });
        const rosterAfter = await gateway.deferNext("sessions.list");
        await gateway.setOnline(false);
        await gateway.setSessionsListResponse({ sessions: [otherChat] });
        await gateway.setOnline(true);
        await gateway.waitForRequest("chat.startup", {
          after: startupAfter,
          match: { sessionKey: privateChat.key },
        });
        await gateway.waitForRequest("sessions.list", { after: rosterAfter });
        await twoFrames(page);
        await page.screenshot({ path: `${suite.artifactDir}/reconnect-pending.png` });
        const header = page.locator(".chat-pane-cache__pane--active .chat-pane__header");
        expect(await header.textContent()).not.toContain(privateChat.label);
        expect(await page.title()).not.toContain(privateChat.label);
        expect(await page.getByText(privateBody, { exact: true }).isVisible()).toBe(false);
        expect((await oldRow.textContent())?.trim()).toBe("chat:…1111");
        expect(await sidebar.textContent()).not.toContain(privateChat.label);
        expect(await sidebar.textContent()).not.toContain(otherChat.label);
        expect(
          await page
            .locator(
              ".loading-skeleton, .chat-pane__connection-state, .chat-thread :is(openclaw-panel-loading-skeleton, .lazy-view-state--loading)",
            )
            .count(),
        ).toBeGreaterThan(0);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        await gateway.rejectDeferred(
          "chat.startup",
          { code: "FORBIDDEN", message: denial },
          { match: { sessionKey: privateChat.key } },
        );
        await gateway.resolveDeferred("sessions.list");
        await sidebar
          .locator(`[data-session-key="${otherChat.key}"]`)
          .waitFor({ state: "visible" });
        expect(await sidebar.textContent()).not.toContain(privateChat.label);
        expect(await header.textContent()).not.toContain(privateChat.label);
        await sidebar
          .locator(`[data-session-key="${otherChat.key}"] a.sidebar-recent-session__link`)
          .click();
        await page.getByText(otherBody, { exact: true }).waitFor({ state: "visible" });
        expect(await oldRow.isVisible()).toBe(false);
        expect(await header.textContent()).toContain(otherChat.label);
        expect(await page.getByText(privateBody, { exact: true }).isVisible()).toBe(false);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
      },
    );
  });

  it("removes a mounted transcript after access denial without affecting another chat", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          sessionKey: privateChat.key,
          sessions: [privateChat, otherChat],
          sessionTranscripts: {
            [privateChat.key]: history(privateBody),
            [otherChat.key]: history(otherBody),
          },
          subscriptionInitialHistory: false,
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, privateChat.key));
        await page.getByText(privateBody, { exact: true }).waitFor({ state: "visible" });
        const after = await gateway.deferNext("chat.startup", { sessionKey: privateChat.key });
        await gateway.setMethodDelay("sessions.describe", "forever");
        await gateway.setSessionsListResponse({ sessions: [otherChat] });
        await gateway.setOnline(false);
        await gateway.setOnline(true);
        await gateway.waitForRequest("chat.startup", {
          after,
          match: { sessionKey: privateChat.key },
        });
        await gateway.rejectDeferred(
          "chat.startup",
          { code: "FORBIDDEN", message: denial },
          { match: { sessionKey: privateChat.key } },
        );
        await page.getByText(denial, { exact: false }).first().waitFor({ state: "visible" });
        await page.screenshot({ path: `${suite.artifactDir}/access-denied.png` });
        expect(await page.locator(".chat-pane__header").textContent()).not.toContain(
          privateChat.label,
        );
        expect(await page.title()).not.toContain(privateChat.label);
        expect(await page.getByText(privateBody, { exact: true }).isVisible()).toBe(false);
        await gateway.emitGatewayEvent("chat", {
          sessionKey: privateChat.key,
          runId: "synthetic-denied-run",
          state: "delta",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Synthetic denied stream" }],
          },
        });
        await gateway.emitGatewayEvent("agent", {
          sessionKey: privateChat.key,
          runId: "synthetic-denied-run",
          seq: 1,
          ts: 1000,
          stream: "tool",
          data: {
            phase: "result",
            toolCallId: "synthetic-tool",
            name: "read",
            result: { content: [{ type: "text", text: "Synthetic denied tool result" }] },
          },
        });
        await gateway.emitGatewayEvent("chat", {
          sessionKey: privateChat.key,
          runId: "synthetic-denied-run",
          state: "error",
          errorMessage: "Synthetic denied run error",
        });
        await twoFrames(page);
        for (const text of [
          privateBody,
          "Synthetic denied stream",
          "Synthetic denied tool result",
          "Synthetic denied run error",
        ]) {
          expect(await page.getByText(text, { exact: true }).isVisible(), text).toBe(false);
        }
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        await page
          .locator(
            `openclaw-app-sidebar [data-session-key="${otherChat.key}"] a.sidebar-recent-session__link`,
          )
          .click();
        await page.getByText(otherBody, { exact: true }).waitFor({ state: "visible" });
        expect(await page.getByText(privateBody, { exact: true }).isVisible()).toBe(false);
      },
    );
  });
});
