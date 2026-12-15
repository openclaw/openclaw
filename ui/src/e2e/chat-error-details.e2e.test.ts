import { writeFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page, Locator } from "playwright";
import { assert, expect, it } from "vitest";
import { renderFormatErrorCopy } from "../../../src/agents/failover/assistant-request-failure-copy.js";
import { projectChatDisplayMessage } from "../../../src/gateway/chat-display-projection.core.js";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { agentRoster } from "./agent-roster.test-support.ts";
import { exactButton } from "./chat-presentation.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { catalogModel, configAuth } from "./model-catalog-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI chat error details" });
async function captureDiagnosticProof(page: Page, name: string) {
  if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
    await page.screenshot({
      path: path.join(suite.artifactDir, `${name}.png`),
      fullPage: false,
      animations: "disabled",
    });
  }
}

const sessionKey = "agent:main:main";

const diagnosticContext = {
  viewport: { height: 900, width: 1280 },
};

async function sendPrompt(
  page: Page,
  gateway: Awaited<ReturnType<typeof installMockGateway>>,
  prompt: string,
) {
  await page.locator(".agent-chat__input textarea").fill(prompt);
  await page.getByRole("button", { name: "Send message" }).click();
  const { params } = await gateway.waitForRequest("chat.send");
  assert(isRecord(params) && typeof params.idempotencyKey === "string");
  return { params, runId: params.idempotencyKey };
}

async function expectMobileFit(page: Page, alert: Locator) {
  await page.setViewportSize({ width: 393, height: 852 });
  await expect
    .poll(() =>
      page
        .locator(".sidebar")
        .evaluate(
          (node) =>
            !node.checkVisibility({ checkOpacity: true }) ||
            node.getBoundingClientRect().right <= 0,
        ),
    )
    .toBe(true);
  await expect
    .poll(() => alert.evaluate((node) => node.scrollWidth <= node.clientWidth))
    .toBe(true);
}

suite.define(() => {
  it("explains a lost Persistent response chain and offers continuation", async () => {
    const runId = "interrupted-tool-turn";
    const receipt = projectChatDisplayMessage({
      role: "custom",
      customType: "run-failed-before-reply",
      content: "Your request couldn't be completed.",
      display: true,
      details: { runId, cause: { provider: "openai", code: "persistent_chain_lost" } },
      __openclaw: { id: "failure", seq: 2, runId },
      timestamp: 2,
    });
    assert(receipt);
    await suite.withPage(diagnosticContext, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessions: [{ key: sessionKey, status: "failed", lastRunId: runId }],
        historyMessages: [
          {
            role: "user",
            content: "Publish the reviewed changes and verify the result.",
            timestamp: 1,
            __openclaw: { id: "input", seq: 1, runId },
          },
          receipt,
        ],
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const notice = page.locator(".chat-run-failure");
      const retry = notice.getByRole("button", { name: "Try again", exact: true });
      await retry.waitFor();
      expect(await notice.textContent()).toContain("Persistent lost the response chain");
      expect(await notice.textContent()).toContain("completed actions");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      await retry.click();
      const send = await gateway.waitForRequest("chat.send");
      expect(send.params).toMatchObject({
        idempotencyKey: "retry:" + runId,
        message:
          "Continue from where you stopped. Check which actions already completed before retrying anything.",
      });
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
    });
  });

  it("shows restored startup recovery without exposing the diagnostic", async () => {
    await suite.withPage({ viewport: { height: 900, width: 1280 } }, async ({ page }) => {
      const title = "OpenClaw couldn't find the saved conversation data needed to continue.";
      const recovery = "Start a new conversation and send your request again.";
      const content = `${title} ${recovery}`;
      const diagnostic = "thread not loaded";
      await installMockGateway(page, {
        sessionKey,
        historyMessages: [
          {
            role: "custom",
            customType: "run-failed-before-reply",
            content,
            details: { diagnostic },
            openclawRunError: { runId: "failed-run", summary: `${content}\n\n${diagnostic}` },
            __openclaw: { id: "failure-notice", seq: 1, runId: "failed-run" },
          },
        ],
        sessionInfo: {
          key: sessionKey,
          kind: "direct",
          status: "failed",
          hasActiveRun: false,
          lastRunId: "failed-run",
          lastRunError: content,
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const card = page.locator("[data-run-failure]");
      await card.waitFor();
      await expect
        .poll(() => card.locator(".chat-run-failure__description").textContent())
        .toBe(recovery);
      expect(await card.textContent()).toContain(title);
      expect(await card.textContent()).not.toContain(diagnostic);
      expect(await card.getByRole("button", { name: "Try again", exact: true }).count()).toBe(0);
      expect(
        await card.getByRole("button", { name: "Start a new session", exact: true }).count(),
      ).toBe(0);
      await captureDiagnosticProof(page, "restored-startup-recovery");
    });
  });

  it.each([
    [
      "thread not loaded: synthetic-thread",
      "OpenClaw couldn't find the saved conversation data needed to continue.",
      "Start a new conversation and send your request again.",
    ],
    [
      "managed worktree allocation lease core:managed-worktrees:create/capacity was lost",
      "Couldn't finish preparing the code workspace.",
      "Send your request again to retry workspace setup.",
    ],
  ])(
    "shows recovery before opening details for startup failure: %s",
    async (diagnostic, title, _guidance) => {
      await suite.withPage({ viewport: { height: 900, width: 1280 } }, async ({ page }) => {
        const gateway = await installMockGateway(page, { sessionKey });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const input = page.locator(".agent-chat__input textarea");
        await input.fill("Continue the example project");
        await page.getByRole("button", { name: "Send message" }).click();
        const send = await gateway.waitForRequest("chat.send");
        assert(isRecord(send.params) && typeof send.params.idempotencyKey === "string");
        await gateway.emitGatewayEvent("chat", {
          sessionKey,
          runId: send.params.idempotencyKey,
          state: "error",
          errorMessage: diagnostic,
        });
        const alert = page.locator(".chat-error");
        await alert.waitFor();
        await expect.poll(() => alert.locator(".chat-error__recovery").isVisible()).toBe(true);
        await captureDiagnosticProof(
          page,
          title.includes("conversation") ? "startup-context" : "startup-workspace",
        );
        expect(await alert.textContent()).toContain(title);
        await alert.locator("summary").click();
        expect(await alert.getByLabel("Error details", { exact: true }).textContent()).toContain(
          diagnostic,
        );
        await alert.locator("summary").click();
        await expectMobileFit(page, alert);
        await expect.poll(() => alert.locator(".chat-error__recovery").isVisible()).toBe(true);
        await expect
          .poll(() =>
            alert
              .locator(".chat-error__recovery")
              .evaluate((node) => node.scrollWidth <= node.clientWidth),
          )
          .toBe(true);
        expect(await alert.getByLabel("Error details", { exact: true }).isVisible()).toBe(false);
        await captureDiagnosticProof(
          page,
          title.includes("conversation") ? "startup-context-mobile" : "startup-workspace-mobile",
        );
        expect(await alert.getByRole("button", { name: "Refresh", exact: true }).count()).toBe(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      });
    },
  );

  it.each([true, false])(
    "offers card navigation only with Models read access: %s",
    async (canRead) => {
      await suite.withPage(diagnosticContext, async ({ page }) => {
        const runId = "stored-key-rejection";
        const provider = "openai";
        const summary = "The model provider rejected your API key.";
        const gateway = await installMockGateway(page, {
          sessionKey,
          operatorScopes: [canRead ? "operator.read" : "operator.sessions.read"],
          featureMethods: [...defaultControlUiFeatureMethods, "models.authStatus"],
          sessions: [
            { key: sessionKey, status: "failed", lastRunId: runId, lastRunError: summary },
          ],
          models: [catalogModel(provider, "current", "Current model")],
          methodResponses: {
            "models.authStatus": {
              ts: 1,
              providers: [configAuth(provider), configAuth("anthropic")],
            },
          },
          historyMessages: [
            {
              role: "custom",
              customType: "run-failed-before-reply",
              content: summary,
              timestamp: 1,
              __openclaw: { id: "key-rejection", seq: 1, runId },
              openclawRunError: { runId, summary, cause: { provider, code: "api_key_rejected" } },
            },
          ],
        });
        const loadCard = Promise.withResolvers<void>();
        await page.route(
          ({ pathname }) =>
            pathname.startsWith("/assets/chat-failed-reply-") && pathname.endsWith(".js"),
          async (route) => {
            await loadCard.promise;
            await route.continue();
          },
        );
        try {
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey), {
            waitUntil: "domcontentloaded",
          });
          await page.locator(".chat-run-failure-row").getByRole("status").waitFor();
        } finally {
          loadCard.resolve();
        }
        const card = page.locator("[data-run-failure]");
        await card.waitFor();
        const openModels = card.getByRole("button", { name: "Open Models", exact: true });
        expect(await card.locator("a[href]").count()).toBe(0);
        if (canRead) {
          await openModels.waitFor({ timeout: 3_000 });
        }
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          await page.screenshot({
            path: path.join(
              suite.artifactDir,
              canRead ? "models-read-card.png" : "models-unavailable-card.png",
            ),
            animations: "disabled",
          });
        }
        if (canRead) {
          await openModels.click();
          await page.waitForURL((url) => url.pathname.endsWith("/settings/model-providers"));
          expect(new URL(page.url()).search).toBe("?provider=openai");
          const rows = page.locator(".provider-row[data-provider-id]");
          await rows.locator("#provider-detail-openai").waitFor({ state: "attached" });
          await expect.poll(() => rows.count()).toBe(1);
          expect(await page.locator("openclaw-modal-dialog[open]").count()).toBe(0);
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            await page.screenshot({
              path: path.join(suite.artifactDir, "models-read-destination.png"),
              animations: "disabled",
            });
          }
        } else {
          expect(await openModels.count()).toBe(0);
        }
        for (const method of [
          "models.authLogin",
          "models.authSetApiKey",
          "models.authLogout",
          "config.patch",
          "chat.send",
        ]) {
          expect(await gateway.getRequests(method)).toHaveLength(0);
        }
      });
    },
  );

  it("keeps literal provider diagnostics out of the failed-reply DOM while preserving channel Markdown", async () => {
    const diagnostic = String.raw`Service tier fast is not allowed for example/chat-2.1; allowed tiers: default, priority. Path: C:\models\chat_1.`;
    const content = renderFormatErrorCopy(
      JSON.stringify({ error: { type: "invalid_request_error", message: diagnostic } }),
    );
    const runId = "provider-rejection";
    const receipt = projectChatDisplayMessage({
      role: "custom",
      customType: "run-failed-before-reply",
      content,
      display: true,
      details: { runId },
      __openclaw: { id: "failure", seq: 2, runId },
      timestamp: 2,
    });
    assert(receipt);
    await suite.withPage(diagnosticContext, async ({ page }) => {
      await installMockGateway(page, {
        sessionKey,
        historyMessages: [
          {
            role: "user",
            content: "Check the model configuration.",
            timestamp: 1,
            __openclaw: { id: "input", seq: 1, runId },
          },
          receipt,
        ],
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const notice = page.locator(".chat-run-failure");
      await notice.getByText("Couldn’t finish this reply", { exact: true }).waitFor();
      expect(await notice.textContent()).not.toContain("Service tier fast");
      expect(await notice.locator("button, [popover], [tabindex]").count()).toBe(0);
      expect(content).toContain(String.raw`C\:\\`);
    });
  });

  it("does not offer a history refresh for a failed background result", async () => {
    await suite.withPage(diagnosticContext, async ({ page }) => {
      const gateway = await installMockGateway(page, { sessionKey, historyMessages: [] });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const { runId } = await sendPrompt(page, gateway, "Summarize the project notes.");
      const diagnostic = "Error: Invalid background result placement marker";
      await gateway.emitGatewayEvent("chat", {
        sessionKey,
        runId,
        seq: 1,
        state: "error",
        errorMessage: diagnostic,
      });
      const notice = page.locator(".chat-error--reply");
      await notice.getByText(diagnostic, { exact: true }).waitFor();
      expect(await notice.getByRole("button", { name: "Refresh", exact: true }).count()).toBe(0);
      await notice.getByRole("button", { name: "Dismiss error" }).click();
      await notice.waitFor({ state: "hidden" });
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
    });
  });

  it("preserves bounded OAuth facts in the full reply error without disclosure", async () => {
    await suite.withPage(diagnosticContext, async ({ page }) => {
      const gateway = await installMockGateway(page, { sessionKey, historyMessages: [] });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const { runId } = await sendPrompt(page, gateway, "Check the example connection.");
      const message =
        "Your refresh token has already been used to generate a new access token. Please try signing in again.";
      const diagnostic =
        message +
        "\n\nProvider: openai\nHTTP status: 401\nReason: refresh_token_reused\nType: invalid_request_error";
      await gateway.emitGatewayEvent("chat", {
        sessionKey,
        runId,
        seq: 1,
        state: "error",
        errorMessage: message,
        errorDetail: {
          provider: "openai",
          httpStatus: 401,
          failoverReason: "refresh_token_reused",
          providerRuntimeFailureKind: "auth_refresh",
          providerErrorType: "invalid_request_error",
          providerErrorMessagePreview: '{"access_token":"synthetic-oauth-response"}',
        },
      });
      const notice = page.locator(".chat-error--reply");
      const detail = notice.locator(".app-toast__message");
      await detail.waitFor();
      expect(await detail.textContent()).toBe(diagnostic);
      expect(await notice.textContent()).not.toContain("synthetic-oauth-response");
      expect(
        await notice.locator("details, [aria-expanded], .lazy-view-error__detail").count(),
      ).toBe(0);
      await notice.getByRole("button", { name: "Open Models", exact: true }).waitFor();
      expect(await notice.getByRole("button", { name: "Refresh", exact: true }).count()).toBe(0);
      await expectMobileFit(page, notice);
      expect(await detail.textContent()).toBe(diagnostic);
    });
  });

  it.each(["openai", undefined, "unconfigured"])(
    "opens Models for a refresh failure with structured provider %s without choosing an account",
    async (provider) => {
      await suite.withPage(diagnosticContext, async ({ page }) => {
        const key = "agent:writer:dashboard:weekly-review";
        const providers = ["openai", "anthropic"];
        const gateway = await installMockGateway(page, {
          sessionKey: key,
          sessions: [{ key, sessionId: "weekly-review", label: "Weekly review", updatedAt: 1 }],
          featureMethods: [...defaultControlUiFeatureMethods, "models.probe"],
          models: providers.map((id) => catalogModel(id, "current", "Current model")),
          methodResponses: {
            "agents.list": agentRoster({ main: "Main", writer: "Writer" }, "main", "per-sender"),
            "models.authStatus": { ts: 1, providers: providers.map((id) => configAuth(id)) },
            "models.probe": { provider: "openai", status: "ok", results: [] },
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
        const { runId } = await sendPrompt(page, gateway, "Review the weekly notes.");
        await gateway.emitGatewayEvent("chat", {
          sessionKey: key,
          runId,
          seq: 1,
          state: "error",
          errorMessage: "OpenAI sign-in could not be refreshed.",
          errorDetail: { providerRuntimeFailureKind: "auth_refresh", provider },
        });
        await page.getByRole("button", { name: "Open Models", exact: true }).click();
        await page.waitForURL((url) => url.pathname.endsWith("/settings/model-providers"));
        expect(new URL(page.url()).searchParams.get("provider")).toBe(provider ?? null);
        const rows = page.locator(".provider-row[data-provider-id]");
        const filter = page.locator(".model-providers__search input");
        if (provider === "openai") {
          const row = rows.filter({ has: page.locator("#provider-detail-openai") });
          const probe = row.getByRole("button", { name: "Test access: OpenAI", exact: true });
          await probe.waitFor();
          expect(await gateway.getRequests("models.probe")).toHaveLength(0);
          await probe.click();
          expect((await gateway.waitForRequest("models.probe")).params).toEqual({
            provider,
            agentId: "main",
          });
          await row.locator(".provider-row__summary").click();
          await expect.poll(() => probe.count()).toBe(0);
        }
        if (provider) {
          await expect.poll(() => filter.inputValue()).toBe(provider);
          expect(await rows.count()).toBe(provider === "openai" ? 1 : 0);
          await filter.fill("");
        }
        await expect.poll(() => rows.count()).toBe(2);
        expect(await page.locator('.provider-row__summary[aria-expanded="true"]').count()).toBe(0);
        for (const method of [
          "models.authLogin",
          "models.authSetApiKey",
          "models.authLogout",
          "config.patch",
        ]) {
          expect(await gateway.getRequests(method)).toHaveLength(0);
        }
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      });
    },
  );

  it("keeps startup failure guidance visible without inventing recovery activity", async () => {
    await suite.withPage(diagnosticContext, async ({ page }) => {
      const runId = "workspace-startup-failure";
      const summary = "The request was interrupted because OpenClaw storage is busy.";
      await installMockGateway(page, {
        sessionKey,
        historyMessages: [
          {
            role: "user",
            content: "Help me plan today's work.",
            timestamp: 1,
            __openclaw: { id: "startup-user", seq: 1, runId },
          },
          {
            role: "custom",
            customType: "run-failed-before-reply",
            content: "Your request couldn't be completed.",
            display: true,
            timestamp: 2,
            openclawRunError: {
              runId,
              summary: "Your request couldn't be completed.",
              desktopSummary: summary,
            },
            __openclaw: { id: "startup-failure", seq: 2, runId },
          },
        ],
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const notice = page.locator(".chat-run-failure");
      const title = notice.getByText(summary, { exact: true });
      await title.waitFor();
      expect(await notice.locator("button, [popover], [tabindex]").count()).toBe(0);
      expect(await notice.textContent()).not.toContain("Check any completed work");
      expect(await notice.textContent()).not.toContain("Automatic recovery has stopped");
      await page.reload();
      await title.waitFor();
      expect(await notice.locator("button, [popover], [tabindex]").count()).toBe(0);
    });
  });

  it("keeps archived child failures out of the composer while paging past tool activity", async () => {
    await suite.withPage(diagnosticContext, async ({ page }) => {
      const childKey = "agent:main:dashboard:archived-child";
      const row = {
        key: childKey,
        sessionId: "archived-child",
        kind: "direct",
        label: "Prototype grouped commands",
        parentSessionKey: sessionKey,
        archived: true,
        archivedAt: 2,
        updatedAt: 2,
        status: "failed",
        hasActiveRun: false,
        lastRunId: "failed-child-run",
        lastRunError: "Synthetic provider interrupted the reply.",
      };
      const activity = Array.from({ length: 3 }, (_, index) => [
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: `read-${index}`,
              name: "read",
              arguments: { path: "example.txt" },
            },
          ],
          __openclaw: { id: `call-${index}`, seq: 2 + index * 2 },
        },
        {
          role: "toolResult",
          toolName: "read",
          toolCallId: `read-${index}`,
          content: "Synthetic file contents",
          __openclaw: { id: `result-${index}`, seq: 3 + index * 2 },
        },
      ]).flat();
      const gateway = await installMockGateway(page, {
        sessionKey: childKey,
        sessions: [row],
        deferredRequests: [{ method: "chat.history", match: { cursor: "older-child" } }],
        methodResponses: {
          "chat.startup": {
            sessionId: row.sessionId,
            sessionInfo: row,
            messages: activity,
            hasMore: true,
            olderCursor: "older-child",
          },
          "chat.history": {
            sessionId: row.sessionId,
            sessionInfo: row,
            hasMore: false,
            messages: [
              {
                role: "user",
                content: "Please prototype grouped commands.",
                __openclaw: { id: "first", seq: 1 },
              },
            ],
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, childKey));
      await gateway.waitForRequest("chat.history", { match: { cursor: "older-child" } });
      await gateway.resolveDeferred("chat.history", undefined, {
        match: { cursor: "older-child" },
      });
      const archived = page.getByText(
        "This session is archived. Unarchive it to continue the conversation.",
        { exact: true },
      );
      await archived.waitFor();
      const activityRow = page.locator(".chat-tool-row, .chat-activity-group__summary").first();
      await activityRow.waitFor();
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        const directory = createControlUiE2eArtifactDir("archived-child");
        const frame = await takeControlUiScreenshotFrame(
          page,
          page.locator(".shell"),
          [archived, activityRow],
          { animations: "disabled" },
        );
        await writeFile(path.join(directory, "archived-child.png"), frame.png);
      }
      await expect.poll(() => page.locator(".chat-error").count()).toBe(0);
      await page.getByText("Please prototype grouped commands.", { exact: true }).waitFor();
      expect(await page.locator(".chat-history-boundary").count()).toBe(0);
      expect(await gateway.getRequests("chat.history")).toMatchObject([
        { params: { cursor: "older-child" } },
      ]);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("keeps a rejected session-change message and full redacted recovery text without disclosure", async () => {
    await suite.withPage(diagnosticContext, async ({ page }) => {
      const prompt = "Continue reviewing the example project";
      const skillPath = "/home/operator/.openclaw/projects/example/.agents/skills/review";
      const diagnostic = `DispatchSessionRefreshRequiredError: Session "${sessionKey}" changed while starting work. Retry.\nroot="${skillPath}" | INVALID_BUNDLE.\npassword=synthetic-password`;
      const recovery =
        "Your message didn't run because the conversation changed. Refresh the conversation, then send it again.";
      const errorMessage = `${recovery}\n\n${diagnostic}`;
      const safeError = errorMessage.replace("password=synthetic-password", "password=[redacted]");
      const gateway = await installMockGateway(page, { sessionKey });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const { runId } = await sendPrompt(page, gateway, prompt);
      await gateway.setHistoryMessages([
        {
          role: "user",
          content: prompt,
          __openclaw: {
            id: "rejected-input",
            seq: 1,
            idempotencyKey: `${runId}:user`,
          },
        },
      ]);
      await gateway.emitGatewayEvent("chat", {
        sessionKey,
        runId,
        state: "error",
        errorMessage,
      });
      const alert = page.locator(".chat-error");
      await alert.waitFor();
      expect(await alert.locator(".app-toast__message").textContent()).toBe(safeError);
      expect(
        await alert.locator("details, [aria-expanded], .lazy-view-error__detail").count(),
      ).toBe(0);
      expect(await alert.textContent()).not.toContain("synthetic-password");
      expect(await page.locator(".chat-thread").textContent()).toContain(prompt);
      await expectMobileFit(page, alert);
      const input = page.locator(".agent-chat__input textarea");
      await input.fill("A newer draft stays here");
      const historyCount = (await gateway.getRequests("chat.history")).length;
      await exactButton(alert, "Refresh").click();
      await gateway.waitForRequest("chat.history", { after: historyCount });
      expect(await input.inputValue()).toBe("A newer draft stays here");
      expect(await page.locator(".chat-thread").textContent()).toContain(prompt);
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
    });
  });
});
