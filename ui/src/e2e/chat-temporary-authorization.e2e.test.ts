import path from "node:path";
import { expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../../../src/config/runtime-snapshot.js";
import {
  appendSessionTranscriptReport,
  appendTranscriptMessage,
  replaceSessionEntry,
} from "../../../src/config/sessions/session-accessor.js";
import { readChatHistoryPage } from "../../../src/gateway/server-methods/chat-history-pages.js";
import { recordGatewaySessionRunFailure } from "../../../src/sessions/session-run-error.js";
import { withOpenClawTestState } from "../../../src/test-utils/openclaw-test-state.js";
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
    await withOpenClawTestState(
      { layout: "state-only", label: "temporary-authorization" },
      async (state) => {
        setRuntimeConfigSnapshot({});
        const storePath = path.join(state.sessionsDir(), "sessions.json");
        const scope = { agentId: "main", storePath, sessionKey, sessionId };
        const summary = title + " " + description;
        const updatedAt = Date.now();
        const entry = { sessionId, updatedAt };
        await replaceSessionEntry(scope, entry);
        await suite.withPage({ viewport: { width: 1280, height: 800 } }, async ({ page }) => {
          const gateway = await installMockGateway(page, { sessionKey });
          let runId = "saved-auth-failure";
          if (mode === "live") {
            await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
            await page.locator(".agent-chat__input textarea").fill(question);
            await page.getByRole("button", { name: "Send message" }).click();
            const { params } = await gateway.waitForRequest("chat.send");
            if (
              !params ||
              typeof params !== "object" ||
              !("idempotencyKey" in params) ||
              typeof params.idempotencyKey !== "string"
            ) {
              throw new Error("Missing live run id");
            }
            runId = params.idempotencyKey;
            await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
          }
          await appendTranscriptMessage(scope, {
            eventId: "question",
            message: { role: "user", content: question, timestamp: updatedAt },
          });
          if (mode === "legacy") {
            await expect(
              appendSessionTranscriptReport(scope, {
                kind: "custom",
                customTypes: ["run-failed-before-reply"],
                selectReport: () => ({
                  customType: "run-failed-before-reply",
                  content: summary,
                  display: true,
                  excludeFromContext: true,
                  details: {
                    runId,
                    error: "FIXTURE_PRIVATE",
                    summaryAsTitle: true,
                    cause: { provider: "openai" },
                  },
                }),
              }),
            ).resolves.toMatchObject({ ok: true });
          } else {
            await recordGatewaySessionRunFailure({
              target: scope,
              runId,
              error: "FIXTURE_PRIVATE",
              errorObservation: {
                provider: "openai",
                providerErrorCode: code,
                failoverReason: "auth",
              },
            });
          }
          const history = await readChatHistoryPage({
            entry,
            provider: "openai",
            sessionId,
            storePath,
            sessionAgentId: "main",
            canonicalKey: sessionKey,
            max: 20,
            maxHistoryBytes: 1_000_000,
            effectiveMaxChars: 10_000,
            offset: undefined,
            messageId: undefined,
            ignoreCliSessionImports: true,
          });
          expect(history.messages).toHaveLength(2);
          const failed = {
            key: sessionKey,
            kind: "direct" as const,
            updatedAt,
            endedAt: updatedAt,
            status: "failed" as const,
            hasActiveRun: false,
            activeRunIds: [],
            lastRunId: runId,
            lastRunError: summary,
          };
          if (mode === "legacy") {
            await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
          }
          await gateway.setSessionsListResponse({ sessions: [failed] });
          await gateway.setHistoryMessages(history.messages);
          await gateway.setMethodResponse("chat.history", {
            ...history,
            sessionInfo: failed,
            sessionId,
          });
          if (mode === "live") {
            await gateway.emitGatewayEvent("chat", {
              sessionKey,
              runId,
              state: "error",
              errorMessage: summary,
              errorDetail: {
                provider: "openai",
                providerErrorCode: code,
                providerRuntimeFailureKind:
                  code === "MCP_AUTHORIZATION_UNAVAILABLE"
                    ? "auth_unavailable"
                    : "refresh_contention",
              },
            });
          } else {
            await page.reload();
          }
          const row = page.locator(".chat-run-failure-row");
          await row.waitFor();
          if (mode === "legacy") {
            for (const width of [1280, 320]) {
              await page.setViewportSize({ width, height: 800 });
              await page.screenshot({
                path: path.join(suite.artifactDir, `${code}-${width}.png`),
                animations: "disabled",
              });
            }
            await page.setViewportSize({ width: 1280, height: 800 });
          }
          const card = row.locator(".chat-run-failure");
          await card.getByText(title, { exact: true }).waitFor();
          await card.locator(".chat-run-failure__description").getByText(description).waitFor();
          const retry = card.getByRole("button", { name: "Try again", exact: true });
          await retry.waitFor();
          expect(await card.getByRole("button").count()).toBe(1);
          expect(await card.getByRole("link").count()).toBe(0);
          expect(await page.locator(".chat-error--reply").count()).toBe(0);
          expect(await row.textContent()).not.toContain("FIXTURE_PRIVATE");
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
      },
    );
  });
});
