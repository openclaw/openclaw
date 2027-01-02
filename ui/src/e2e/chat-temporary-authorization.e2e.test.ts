import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it } from "vitest";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Temporary sign-in recovery" });
const sessionKey = "agent:main:main";
const sessionId = "sign-in-recovery-fixture";
const description = "Wait a moment, then try again.";
const question = "Review the observatory notes.";

suite.define(() => {
  it.each([
    ["legacy", "OpenClaw couldn't check your sign-in.", "MCP_AUTHORIZATION_UNAVAILABLE"],
    ["legacy", "Another sign-in is still in progress.", "refresh_contention"],
    ["live", "OpenClaw couldn't check your sign-in.", "MCP_AUTHORIZATION_UNAVAILABLE"],
    ["live", "Another sign-in is still in progress.", "refresh_contention"],
  ] as const)("keeps %s recovery for %s", async (mode, title, code) => {
    const summary = title + " " + description;
    const updatedAt = Date.now();
    const historyFor = (runId: string) => ({
      sessionId,
      sessionInfo: {
        key: sessionKey,
        kind: "direct" as const,
        updatedAt,
        endedAt: updatedAt,
        status: "failed" as const,
        hasActiveRun: false,
        activeRunIds: [],
        lastRunId: runId,
        lastRunError: summary,
      },
      messages: [
        { role: "user", content: question, timestamp: updatedAt },
        {
          role: "custom",
          customType: "run-failed-before-reply",
          content: summary,
          openclawRunError: {
            runId,
            summary,
            summaryAsTitle: true,
            cause: { provider: "openai" },
            presentation: { title, description, recoveries: ["retry"] },
          },
        },
      ],
    });
    await suite.withPage({ viewport: { width: 1280, height: 800 } }, async ({ page }) => {
      let runId = "saved-auth-failure";
      const saved = historyFor(runId);
      const gateway = await installMockGateway(page, {
        sessionKey,
        ...(mode === "legacy" && {
          sessions: [saved.sessionInfo],
          historyMessages: saved.messages,
          methodResponses: { "chat.history": saved },
        }),
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      if (mode === "live") {
        await page.locator(".agent-chat__input textarea").fill(question);
        await page.getByRole("button", { name: "Send message" }).click();
        const { params } = await gateway.waitForRequest("chat.send");
        assert(isRecord(params) && typeof params.idempotencyKey === "string");
        runId = params.idempotencyKey;
        await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
        const history = historyFor(runId);
        await gateway.setSessionsListResponse({ sessions: [history.sessionInfo] });
        await gateway.setHistoryMessages(history.messages);
        await gateway.setMethodResponse("chat.history", history);
        await gateway.emitGatewayEvent("chat", {
          sessionKey,
          runId,
          state: "error",
          errorMessage: summary,
          errorDetail: {
            provider: "openai",
            providerErrorCode: code,
            providerRuntimeFailureKind:
              code === "MCP_AUTHORIZATION_UNAVAILABLE" ? "auth_unavailable" : "refresh_contention",
          },
        });
      }
      const row = page.locator(".chat-run-failure-row");
      const card = row.locator(".chat-run-failure");
      await card.getByText(title, { exact: true }).waitFor();
      await card.locator(".chat-run-failure__description").getByText(description).waitFor();
      const retry = card.getByRole("button", { name: "Try again", exact: true });
      await retry.waitFor();
      if (mode === "legacy" && process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        for (const width of [1280, 320]) {
          await page.setViewportSize({ width, height: 800 });
          await page.screenshot({
            path: path.join(suite.artifactDir, `${code}-${width}.png`),
            animations: "disabled",
          });
        }
        await page.setViewportSize({ width: 1280, height: 800 });
      }
      expect(await card.getByRole("button").count()).toBe(1);
      expect(await card.getByRole("link").count()).toBe(0);
      expect(await page.locator(".agent-chat__composer-notices .chat-error").count()).toBe(0);
      const originalRequests = mode === "live" ? 1 : 0;
      expect(await gateway.getRequests("chat.send")).toHaveLength(originalRequests);
      await retry.click();
      const send = await gateway.waitForRequest("chat.send", { after: originalRequests });
      expect(send.params).toMatchObject({
        idempotencyKey: "retry:" + runId,
        message:
          "Continue from where you stopped. Check which actions already completed before retrying anything.",
      });
      expect(await gateway.getRequests("chat.send")).toHaveLength(originalRequests + 1);
      await row.waitFor({ state: "detached" });
    });
  });
});
