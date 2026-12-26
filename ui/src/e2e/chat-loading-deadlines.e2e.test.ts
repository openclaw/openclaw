import { writeFile } from "node:fs/promises";
import { webkit, type Locator, type Page } from "playwright";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
  pauseVirtualClock,
} from "../test-helpers/control-ui-e2e.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Chat loading deadlines" });
const draft = "Keep this draft until I choose to send it.";
const readyText = "The conversation is ready.";
const startupSessionKey = "agent:main:startup-conversation";
const startupPath = "/chat/main/startup-conversation";

const withPage = (run: (page: Page) => Promise<void>) =>
  suite.withPage(createControlUiE2eContextOptions(), ({ page }) => run(page));

async function startPending(page: Page, options: Parameters<typeof installMockGateway>[1]) {
  await page.clock.install();
  const gateway = await installMockGateway(page, {
    sessionKey: startupSessionKey,
    startupPendingResponses: 20,
    ...options,
  });
  await page.goto(new URL(startupPath, suite.server.baseUrl).href);
  const startup = page.locator(".agent-startup-state");
  await startup.waitFor();
  return { gateway, startup, sidebar: page.locator("openclaw-app-sidebar") };
}
const catalogMethods = [...defaultControlUiFeatureMethods, "sessions.catalog.list"];
const sidebarErrors = ".callout.danger, .sidebar-session-catalog-error";

const proofDir = createControlUiE2eArtifactDir("chat-loading-history");
async function capture(page: Page, name: string, content: Locator) {
  const frame = await takeControlUiScreenshotFrame(page, page.locator("body"), [content], {
    animations: "disabled",
  });
  await writeFile(`${proofDir}/${name}.png`, frame.png);
}

suite.define(() => {
  it("sends a follow-up in WebKit before slow history catches up", async () => {
    const browser = await webkit.launch();
    try {
      const page = await browser.newPage(createControlUiE2eContextOptions());
      await page.clock.install();
      const sessionKey = "agent:main:main";
      const sessionInfo = {
        key: sessionKey,
        kind: "direct",
        sessionId: "discussion",
        activeLeafEntryId: "ready",
        hasActiveRun: false,
        updatedAt: 1,
      };
      const ready = { role: "assistant", content: readyText, __openclaw: { id: "ready", seq: 1 } };
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessions: [sessionInfo],
        historyMessages: [ready],
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const thread = page.locator(".chat-thread:visible");
      await thread.getByText(readyText, { exact: true }).waitFor();
      const reads = async () => (await gateway.getRequests("chat.history")).length;
      const before = await reads();
      await gateway.deferNext("chat.history");
      await gateway.deferNext("chat.history");
      const messages = [ready];
      const turn = async (after: number, question: string, text: string) => {
        const input = page.locator(".agent-chat__composer-combobox textarea:visible");
        await input.fill(question);
        await input.press("Enter");
        const { params } = await gateway.waitForRequest("chat.send", { after });
        expect(params).toMatchObject({
          sessionKey,
          message: question,
          idempotencyKey: expect.any(String),
        });
        const { idempotencyKey: runId } = params as { idempotencyKey: string };
        await gateway.emitChatFinal({ runId, text });
        await thread.locator(".chat-bubble").getByText(text, { exact: true }).waitFor();
        const message = {
          role: "assistant",
          content: text,
          stopReason: "stop",
          __openclaw: { id: runId, runId, idempotencyKey: runId, seq: messages.length + 2 },
        };
        const user = {
          role: "user",
          content: question,
          idempotencyKey: runId + ":user",
          __openclaw: { id: "mock-user:" + runId, seq: messages.length + 1 },
        };
        messages.push(user, message);
        await gateway.setHistoryMessages(messages);
        await gateway.emitGatewayEvent("session.message", {
          sessionKey,
          session: sessionInfo,
          clientRunId: runId,
          message,
          messageId: runId,
          messageSeq: messages.length,
        });
        return runId;
      };
      const first = await turn(0, "Which day works?", "Tuesday works.");
      await gateway.waitForRequest("chat.history", { after: before });
      await page.clock.fastForward(31_000);
      const second = await turn(1, "What time?", "At noon.");
      expect(second).not.toBe(first);
      expect(await reads()).toBe(before + 1);
      await gateway.resolveDeferred("chat.history", {
        sessionInfo,
        messages: messages.slice(0, 3),
      });
      await gateway.waitForRequest("chat.history", { after: before + 1 });
      await gateway.resolveDeferred("chat.history", { sessionInfo, messages });
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLElement & { state?: { chatLoading: boolean } }>(
            'openclaw-chat-pane[aria-hidden="false"]',
          )?.state?.chatLoading === false,
      );
      const bubbles = () =>
        thread
          .locator(".chat-bubble")
          .evaluateAll((nodes) => nodes.map((node) => node.textContent?.trim()));
      await expect.poll(bubbles).toEqual(messages.map((m) => m.content));
      expect(await reads()).toBe(before + 2);
      expect(await gateway.getRequests("chat.send")).toHaveLength(2);
    } finally {
      await browser.close();
    }
  });

  it.each([false, true])(
    "shows message placeholders only for saved history (hasMessages: %s)",
    async (hasMessages) => {
      const key = "agent:main:main";
      await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
        const gateway = await installMockGateway(page, {
          sessionKey: key,
          sessions: [{ key, kind: "direct", sessionId: "history-session", hasMessages }],
          historyMessages: hasMessages
            ? [{ role: "assistant", content: "Saved conversation" }]
            : [],
          heldMethods: ["chat.startup"],
        });
        const boot = await holdModuleResponse(
          page,
          controlUiE2eBuiltModuleRequest("ui/src/main.ts"),
        );
        try {
          await page.goto(`${suite.server.baseUrl}chat/main`, { waitUntil: "commit" });
          await boot.request;
          const shell = page.locator("#openclaw-boot-shell");
          await shell.locator(".loading-skeleton__composer").waitFor();
          await capture(page, `plain-history-${hasMessages}-boot`, shell);
          expect(await shell.locator(".loading-skeleton__message:visible").count()).toBe(0);
        } finally {
          boot.release();
        }
        await gateway.waitForRequest("sessions.messages.subscribe", { match: { key } });
        const pane = page.locator(".chat-pane-cache__pane--visible");
        await pane.locator(".chat-thread").waitFor();
        await capture(page, `plain-history-${hasMessages}-pending`, pane);
        expect(
          await pane
            .locator(
              ".chat-thread .chat-conversation-loading, .chat-thread .loading-skeleton, .chat-thread openclaw-panel-loading-skeleton",
            )
            .count(),
        ).toBe(hasMessages ? 1 : 0);
        expect(await pane.getByText("Saved conversation", { exact: true }).count()).toBe(0);
        await gateway.resolveDeferred("chat.startup");
        if (hasMessages) {
          await pane.getByText("Saved conversation", { exact: true }).waitFor();
        }
      });
    },
  );

  it("automatically loads the route and sidebar after prolonged agent startup", async () => {
    await withPage(async (page) => {
      const { gateway, startup, sidebar } = await startPending(page, {
        featureMethods: catalogMethods,
        methodResponses: { "sessions.catalog.list": { catalogs: [] } },
        historyMessages: [{ role: "assistant", content: readyText }],
        sessions: [
          { key: "agent:main:main", label: "Main" },
          { key: startupSessionKey, label: "Startup conversation" },
        ],
      });
      await sidebar.getByRole("status").filter({ hasText: "Starting up" }).waitFor();
      await pauseVirtualClock(page);
      expect(await startup.getAttribute("role")).toBe("status");
      expect(await startup.getAttribute("aria-live")).toBe("polite");
      expect(await startup.textContent()).toContain("Starting up");
      expect(await startup.textContent()).toContain("This view will load automatically.");
      expect(await startup.getByRole("button").count()).toBe(0);
      expect(await page.getByText("Couldn’t load this panel.", { exact: true }).count()).toBe(0);
      expect(await sidebar.locator(sidebarErrors).count()).toBe(0);
      expect(await page.locator("body").textContent()).not.toContain("openclaw doctor --fix");

      await page.clock.runFor(60_001);
      expect(await startup.isVisible()).toBe(true);
      expect((await gateway.getRequests("sessions.resolve")).length).toBeGreaterThan(1);
      expect((await gateway.getRequests("sessions.list")).length).toBeGreaterThan(1);
      expect(await sidebar.locator(sidebarErrors).count()).toBe(0);

      await page.clock.runFor(150_000);
      await page.getByText(readyText, { exact: true }).waitFor();
      await sidebar.locator(`[data-session-key="${startupSessionKey}"]`).waitFor();
      expect(await startup.count()).toBe(0);
      expect(await sidebar.getByRole("status").filter({ hasText: "Starting up" }).count()).toBe(0);
      expect(await sidebar.locator(sidebarErrors).count()).toBe(0);
      expect((await gateway.getRequests("sessions.catalog.list")).length).toBeGreaterThan(20);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("shows a real inspection failure after pending startup", async () => {
    await suite.withPage({}, async ({ page }) => {
      const diagnostic = "Agent main database inspection failed. Run openclaw doctor --fix.";
      const failure = {
        __mockError: {
          code: "UNAVAILABLE",
          retryable: false,
          message: diagnostic,
          details: { code: "agent-database-inspection-failed", agentId: "main" },
        },
      };
      const methods = [
        "sessions.resolve",
        "sessions.describe",
        "sessions.list",
        "sessions.catalog.list",
      ];
      const pending = {
        __mockError: {
          code: "UNAVAILABLE",
          retryable: true,
          retryAfterMs: 250,
          message: "Agent main database inspection is pending.",
          details: { code: "agent-database-inspection-pending", agentId: "main" },
        },
      };
      const { gateway, startup, sidebar } = await startPending(page, {
        startupPendingResponses: 0,
        awaitInitialRoster: false,
        featureMethods: catalogMethods,
        methodResponses: Object.fromEntries(methods.map((method) => [method, pending])),
      });
      await pauseVirtualClock(page);
      for (const method of methods) {
        await gateway.setMethodResponse(method, failure);
      }
      await page.clock.runFor(5_001);

      await page.getByText("Couldn’t load this panel.", { exact: true }).waitFor();
      expect(await startup.count()).toBe(0);
      expect(await page.getByRole("button", { name: "Retry", exact: true }).isEnabled()).toBe(true);
      await sidebar.locator(sidebarErrors).filter({ hasText: diagnostic }).first().waitFor();
      const attempts = (await gateway.getRequests("sessions.resolve")).length;
      await page.clock.runFor(30_000);
      expect(await gateway.getRequests("sessions.resolve")).toHaveLength(attempts);
    });
  });

  it("cancels route startup retries when navigating away", async () => {
    await suite.withPage({}, async ({ page }) => {
      const { gateway, startup } = await startPending(page, { startupPendingResponses: 100 });
      await page.locator(".sidebar-new-session").first().click();
      await page.locator("textarea:visible").first().waitFor();
      expect(new URL(page.url()).pathname).toBe("/new");
      await pauseVirtualClock(page);
      const attempts = (await gateway.getRequests("sessions.resolve")).length;
      await page.clock.runFor(30_000);
      expect(await gateway.getRequests("sessions.resolve")).toHaveLength(attempts);
      expect(await startup.count()).toBe(0);
      expect(await page.locator("body").textContent()).not.toContain("openclaw doctor --fix");
    });
  });

  it("presents pending agent database inspection as retryable startup", async () => {
    await withPage(async (page) => {
      await page.clock.install();
      const diagnostic =
        "Agent main has not completed startup inspection and preparation. Run Doctor if inspection cannot complete.";
      const gateway = await installMockGateway(page, {
        subscriptionInitialHistory: false,
        awaitInitialRoster: false,
        sessionKey: "agent:main:main",
        methodResponses: {
          "chat.startup": {
            __mockError: {
              code: "UNAVAILABLE",
              message: diagnostic,
              details: {
                agentId: "main",
                paths: ["/private/state/agents/main/openclaw-agent.sqlite"],
                code: "agent-database-inspection-pending",
                reason: "Agent main has not completed startup inspection and preparation.",
                repairHint: "Run Doctor if inspection cannot complete.",
              },
              retryable: true,
              retryAfterMs: 250,
            },
          },
        },
      });
      await page.goto(new URL("/chat/main", suite.server.baseUrl).href);
      await gateway.waitForRequest("chat.startup");
      await pauseVirtualClock(page);
      await page.clock.runFor(60_001);

      const notice = page.locator(".chat-history-error");
      await notice.waitFor();
      expect(await notice.locator("p").textContent()).toContain(
        "This agent is still starting. Retry in a moment.",
      );
      expect(await notice.textContent()).not.toContain(diagnostic);
      expect(await page.getByRole("button", { name: "Retry", exact: true }).isEnabled()).toBe(true);
    });
  });

  it.each(["chat.startup", "models.list"] as const)(
    "settles a timed-out %s read and preserves the draft through recovery",
    async (method) => {
      await withPage(async (page) => {
        const submittedMessage = "Send this when the conversation recovers.";
        await page.clock.install();
        if (method === "models.list") {
          await page.addInitScript(() => {
            const gateway = location.origin.replace(/^http/, "ws");
            localStorage.setItem(
              `openclaw.new-session.preferences.v1:${gateway}`,
              JSON.stringify({ agents: { main: { model: "openai/gpt-5.5" } } }),
            );
          });
        }
        const gateway = await installMockGateway(page, {
          subscriptionInitialHistory: method !== "chat.startup",
          sessionKey: "agent:main:main",
          deferredMethods: method === "chat.startup" ? [method, method] : [method],
          historyMessages: [{ role: "assistant", content: readyText }],
        });
        await page.goto(
          new URL(method === "models.list" ? "/new" : "/chat/main", suite.server.baseUrl).href,
        );
        await gateway.waitForRequest(method);
        const composer = page.locator("textarea:visible").first();
        const retry = page.getByRole("button", { name: "Retry", exact: true });
        const modelSelect = page.locator('[data-chat-model-select="true"]');
        const start = page.getByRole("button", { name: "Start session", exact: true });
        const queued = page.locator(".chat-queue").getByText(submittedMessage, { exact: true });
        if (method === "chat.startup") {
          await composer.fill(submittedMessage);
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          await expect.poll(() => composer.inputValue()).toBe("");
          await queued.waitFor();
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        }
        await composer.fill(draft);
        await pauseVirtualClock(page);
        await page.clock.fastForward(30_001);
        if (method === "chat.startup") {
          await page.clock.runFor(501);
          await gateway.waitForRequest(method, { after: 1 });
        }
        await gateway.resolveDeferred(method);
        await page.clock.fastForward(30_001);
        await page.clock.runFor(100);

        expect(await gateway.getSocketCount()).toBe(1);
        expect(await composer.inputValue()).toBe(draft);
        if (method === "chat.startup") {
          const errorText = await page.locator(".chat-history-error").textContent();
          expect(errorText).toContain("The request didn’t finish in time. Try again.");
          expect(await retry.isEnabled()).toBe(true);
          expect(
            await page.getByRole("button", { name: "Loading conversation…", exact: true }).count(),
          ).toBe(0);
          const send = page.locator(".chat-send-btn--send");
          expect(await send.isEnabled()).toBe(true);
          expect(await send.getAttribute("aria-busy")).toBe("false");
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          expect(await queued.count()).toBe(1);
        } else {
          expect(await modelSelect.textContent()).toContain("Models unavailable");
          expect(await start.getAttribute("aria-disabled")).toBe("true");
          await composer.press("Enter");
          expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
        }

        const attemptsBeforeRetry = method === "chat.startup" ? 2 : 1;
        expect(await gateway.getRequests(method)).toHaveLength(attemptsBeforeRetry);
        if (method === "chat.startup") {
          await gateway.resolveDeferred(method);
        }
        await page.clock.runFor(1);
        if (method === "chat.startup") {
          expect(await page.getByText(readyText, { exact: true }).count()).toBe(0);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          expect(await composer.inputValue()).toBe(draft);
          await page.clock.resume();
          await retry.click();
        } else {
          expect(await modelSelect.textContent()).toContain("Models unavailable");
          expect(await start.getAttribute("aria-disabled")).toBe("true");
          expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
          await page.clock.resume();
          await modelSelect.click();
        }
        await expect
          .poll(async () => (await gateway.getRequests(method)).length)
          .toBe(attemptsBeforeRetry + 1);
        await page.clock.runFor(100);
        if (method === "chat.startup") {
          await page.getByText(readyText, { exact: true }).waitFor();
          const sent = await gateway.waitForRequest("chat.send");
          expect(sent.params).toMatchObject({
            sessionKey: "agent:main:main",
            sessionId: "session:agent:main:main",
            message: submittedMessage,
          });
          expect(await gateway.getRequests("chat.send")).toHaveLength(1);
          expect(await page.locator(".chat-send-btn--send").isEnabled()).toBe(true);
        } else {
          await page
            .locator('[data-chat-model-option="openai/gpt-5.5"]')
            .waitFor({ state: "attached" });
          expect(await modelSelect.textContent()).not.toContain("Models unavailable");
          expect(await start.getAttribute("aria-disabled")).toBe("false");
        }
        expect(await composer.inputValue()).toBe(draft);
      });
    },
  );
  it.each(["before history", "after history"] as const)(
    "accepts an explicit failed-session retry %s and sends it once history is ready",
    async (retryTiming) => {
      await suite.withPage({}, async ({ page }) => {
        const sessionKey = "agent:main:main";
        const diagnostic = "⚠️ ✉️ Message failed: delivery unavailable near 🧭";
        const renderedDiagnostic = "Message failed: delivery unavailable near 🧭";
        const gateway = await installMockGateway(page, {
          subscriptionInitialHistory: false,
          sessionKey,
          heldMethods: ["chat.startup", "chat.history", "chat.send"],
          sessions: [
            {
              key: sessionKey,
              status: "failed",
              hasActiveRun: false,
              lastRunId: "failed-run",
              lastRunError: diagnostic,
            },
          ],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const startup = await gateway.waitForRequest("chat.startup");
        expect(startup.params).toMatchObject({ sessionKey });
        const composer = page.locator(".agent-chat__input textarea");
        const sendButton = page.getByRole("button", { name: "Send message" });
        const alert = page.getByRole("alert").filter({ hasText: renderedDiagnostic });
        const stop = page.getByRole("button", { name: "Stop", exact: true });
        const details = alert.getByLabel("Error details", { exact: true });
        await composer.fill("Try again");
        expect(await sendButton.isEnabled()).toBe(true);
        if (retryTiming === "before history") {
          await sendButton.click();
          await expect.poll(() => composer.inputValue()).toBe("");
          await page.locator(".chat-queue").getByText("Try again", { exact: true }).waitFor();
        }
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);

        await gateway.resolveDeferred("chat.startup");
        await expect
          .poll(
            async () =>
              (await gateway.getRequests("chat.history")).length > 0 ||
              (retryTiming === "before history"
                ? (await gateway.getRequests("chat.send")).length > 0
                : (await alert.count()) > 0),
          )
          .toBe(true);
        if ((await gateway.getRequests("chat.history")).length > 0) {
          await gateway.resolveDeferred("chat.history");
        }
        if (retryTiming === "after history") {
          expect(await composer.inputValue()).toBe("Try again");
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          await alert.waitFor();
          await alert.getByText(renderedDiagnostic, { exact: true }).waitFor();
          expect(await details.count()).toBe(0);
          await sendButton.click();
        }
        const send = await gateway.waitForRequest("chat.send");
        expect(send.params).toMatchObject({ sessionKey, message: "Try again" });
        const { idempotencyKey: runId } = send.params as { idempotencyKey: string };
        expect(runId).toEqual(expect.any(String));
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
        expect(await composer.inputValue()).toBe("");
        if (retryTiming === "after history") {
          await expect.poll(() => alert.count()).toBe(0);
        }
        await gateway.resolveDeferred("chat.send", { runId, status: "started" });
        await stop.waitFor();
        await expect.poll(() => alert.count()).toBe(0);
        await gateway.emitChatFinal({ sessionKey, runId, text: "Recovery completed." });
        await page
          .locator(".chat-group.assistant")
          .getByText("Recovery completed.", { exact: true })
          .waitFor();
        await expect.poll(() => alert.count()).toBe(0);
        expect(await stop.count()).toBe(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      });
    },
  );

  it("sends from an existing chat while models.list never answers", async () => {
    await withPage(async (page) => {
      const gateway = await installMockGateway(page, {
        sessionKey: "agent:main:main",
        heldMethods: ["models.list"],
        historyMessages: [{ role: "assistant", content: readyText }],
      });
      await page.goto(new URL("/chat/main", suite.server.baseUrl).href);
      await gateway.waitForRequest("models.list");
      await page.getByText(readyText, { exact: true }).waitFor();
      const composer = page.locator("textarea:visible").first();
      await composer.fill(draft);
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      const sent = await gateway.waitForRequest("chat.send");
      expect(sent.params).toMatchObject({ sessionKey: "agent:main:main", message: draft });
      expect(await gateway.getRequests("models.list")).toHaveLength(1);
    });
  });
});
