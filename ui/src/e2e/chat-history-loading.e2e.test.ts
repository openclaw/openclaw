import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { chatThreadDistanceFromBottom, newChatPage } from "./chat-flow.test-support.ts";
import { expectHistoryBoundaryState } from "./chat-history-boundary.test-support.ts";
import { twoFrames } from "./chat-presentation.test-support.ts";
import { expectTranscriptLayoutCommitted } from "./claude-sessions.test-support.ts";
import { activePlacement, cloudSession, cloudSessionList } from "./cloud-session.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { captureFrame } from "./sidebar-assertions.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Chat history loading",
  startServerBeforeBrowser: true,
  trackBrowserContexts: true,
  unavailableMessage: (executablePath) => `Playwright Chromium is unavailable at ${executablePath}`,
});

function historyPage(messages: unknown[], hasMore: boolean, nextOffset?: number) {
  return {
    messages,
    hasMore,
    ...(hasMore && nextOffset !== undefined ? { olderCursor: `older-${nextOffset}` } : {}),
    nextOffset,
    totalMessages: 22,
    sessionId: "native-underfill-pagination",
    thinkingLevel: null,
  };
}

suite.define(() => {
  it.each(["openai/gpt-5.5", null])(
    "keeps existing empty sessions quiet and draft welcome reachable (model: %s)",
    async (agentModel) => {
      await suite.withPage(
        { viewport: { width: 1440, height: 900 }, colorScheme: "light" },
        async ({ page }) => {
          const emptyKey = "agent:main:awaiting-automation";
          const gateway = await installMockGateway(page, {
            agentModel,
            historyMessages: [],
            sessions: [
              { key: "agent:main:main", kind: "direct", label: "Home", updatedAt: 2 },
              { key: emptyKey, kind: "direct", label: "Awaiting automation", updatedAt: 1 },
            ],
          });
          await page.goto(`${suite.server.baseUrl}new`);
          const draft = page.locator(".new-session-page");
          await draft.locator(".agent-chat__welcome").waitFor();
          if (agentModel) {
            await draft.locator(".agent-chat__welcome-avatar").waitFor();
            await draft.locator(".agent-chat__recents").waitFor();
          } else {
            await draft.getByRole("button", { name: "Set up a model", exact: true }).waitFor();
          }

          await page.goto(controlUiSessionUrl(suite.server.baseUrl, "main"));
          const pane = page.locator(".chat-pane-cache__pane--active");
          const composer = pane.locator("textarea").first();
          await composer.waitFor();
          await pane.locator(".chat-thread-inner").waitFor();
          await expect.poll(() => pane.locator("openclaw-panel-loading-skeleton").count()).toBe(0);
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1" && agentModel) {
            const directory = createControlUiE2eArtifactDir("existing-empty-session");
            const frame = await takeControlUiScreenshotFrame(
              page,
              page.locator(".shell"),
              [composer, pane.locator(".chat-thread-inner")],
              { animations: "disabled" },
            );
            await writeFile(path.join(directory, "existing-empty-session.png"), frame.png);
          }
          await expect
            .poll(() => pane.locator(".agent-chat__empty").allTextContents())
            .toEqual(["No messages yet"]);
          await page.locator(`.sidebar-recent-session[data-session-key="${emptyKey}"] a`).click();
          await expect.poll(() => pane.getAttribute("data-mcp-app-owner-key")).toContain(emptyKey);
          await expect
            .poll(() => pane.locator(".agent-chat__empty").allTextContents())
            .toEqual(["No messages yet"]);
          expect(
            await pane
              .locator(".agent-chat__welcome, .agent-chat__recents, .agent-chat__hint")
              .count(),
          ).toBe(0);
          expect(await composer.isVisible()).toBe(true);
          if (!agentModel) {
            await pane.getByRole("button", { name: "Set up a model", exact: true }).click();
            await expect.poll(() => new URL(page.url()).pathname).toBe("/settings/model-providers");
          }
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        },
      );
    },
  );

  it("does not offer earlier history for unanchored tool-only activity", async () => {
    const page = await newChatPage(suite);
    const gateway = await installMockGateway(page, {
      methodResponses: {
        "chat.startup": historyPage(
          [
            {
              role: "assistant",
              content: [
                {
                  type: "toolCall",
                  id: "read-1",
                  name: "read",
                  arguments: { path: "synthetic.txt" },
                },
              ],
            },
            {
              role: "toolResult",
              toolName: "read",
              toolCallId: "read-1",
              content: "Synthetic tool result",
            },
          ],
          true,
        ),
      },
    });
    await page.goto(`${suite.server.baseUrl}chat`);
    const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
    const activity = pane.locator(".chat-tool-row, .chat-activity-group__summary").first();
    await activity.waitFor();
    await expectTranscriptLayoutCommitted(pane.locator(".chat-thread"));
    await captureFrame(suite.artifactDir, "boundary.png", pane, [activity]);
    expect(await pane.locator(".chat-history-boundary").count()).toBe(0);
    expect(
      await page
        .getByText(/Couldn't load earlier messages|History has no usable older boundary/)
        .count(),
    ).toBe(0);
    expect(await gateway.getRequests("chat.history")).toEqual([]);
  });

  it("can cancel an interrupted lookup below the connection banner in a short pane", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 200 }, hasTouch: true },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          sessionKey: "agent:main:main",
          deferredMethods: ["chat.message.get"],
          historyMessages: [
            {
              role: "user",
              content: "Notes",
              __openclaw: { id: "notes", seq: 1, truncated: true },
            },
          ],
        });
        await page.goto(suite.server.baseUrl + "chat/main");
        await page.locator(".chat-group.user .chat-bubble").first().waitFor();
        const input = page.locator(".agent-chat__composer-combobox textarea:visible").first();
        await input.fill("Unsent");
        await input.press("Control+Home");
        await input.press("ArrowUp");
        await gateway.waitForRequest("chat.message.get");
        await gateway.setOnline(false);
        await page.locator(".chat-pane__connection").first().waitFor();
        const cancel = page.getByRole("button", { name: "Cancel loading the earlier message" });
        await cancel.tap();
        await cancel.waitFor({ state: "detached" });
        expect(await input.inputValue()).toBe("Unsent");
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      },
    );
  });

  it.each(["short", "latest", "recall"])(
    "keeps late device warnings clear of chat and touch retry (%s)",
    (scenario) =>
      suite.withPage(
        { viewport: { width: 390, height: scenario === "short" ? 360 : 844 }, hasTouch: true },
        async ({ page }) => {
          const capped = scenario === "recall";
          const now = Date.now();
          const sessionKey = "agent:main:main";
          const warning = cloudSession(
            sessionKey,
            "Field trip",
            now + 1,
            activePlacement(now, {
              updatedAtMs: now + 1,
              workerRuntimeInstall: {
                phase: "installing",
                transferredBytes: 100,
                totalBytes: 100,
                startedAtMs: now - 100,
                updatedAtMs: now,
              },
              diskSpace: {
                status: "warning",
                availableBytes: 10,
                totalBytes: 100,
                observedAtMs: now,
              },
            }),
          );
          const gateway = await installMockGateway(page, {
            sessionKey,
            sessions: [{ key: sessionKey, kind: "direct", label: "Field trip", updatedAt: now }],
            methodResponses: { "chat.message.get": { ok: false, unavailableReason: "missing" } },
            historyMessages: [
              ...Array.from({ length: scenario === "latest" ? 40 : 0 }, (_, i) => ({
                role: "assistant",
                content: `Earlier field note ${i}\n\nPlease include the bus times and lunch break.`,
              })),
              {
                role: "user",
                content: capped ? "Field notes" : "First stop. Second stop.",
                __openclaw: { id: "notes", seq: 1, truncated: capped },
              },
            ],
          });
          const chunk = "**/chat-notices-runtime-*.js*";
          await page.route(chunk, (route) => route.abort("internetdisconnected"));
          await page.goto(suite.server.baseUrl + "chat/main");
          const bubble = page.locator(".chat-group.user .chat-bubble").first();
          await bubble.waitFor();
          const input = page.locator(".agent-chat__composer-combobox textarea:visible").first();
          const notices = page.locator(".chat-topbar-notices");
          const reload = notices.getByRole("button", { name: "Reload chat notices" });
          await input.fill("Unsent");
          await input.press("Control+Home");
          await page.evaluate(() => document.fonts.ready);
          await twoFrames(page);
          const viewport = page.locator(".chat-thread-viewport").first();
          const before = await bubble.boundingBox();
          const publishWarnings = async () => {
            await gateway.waitForRequest("sessions.subscribe");
            await gateway.setSessionsListResponse(cloudSessionList(warning));
            await gateway.emitGatewayEvent("sessions.changed", {
              reason: "worker-disk-space",
              sessionKey,
            });
          };
          const bounds = await viewport.boundingBox();
          await publishWarnings();
          await notices.getByText("Preparing this device…").waitFor();
          const checkPosition = async () => {
            expect(await viewport.boundingBox()).toEqual(bounds);
            if (scenario === "latest") {
              await expect.poll(() => chatThreadDistanceFromBottom(page)).toBeLessThanOrEqual(1);
            } else {
              expect(await bubble.boundingBox()).toEqual(before);
            }
            const box = await notices.boundingBox();
            const message = await bubble.boundingBox();
            expect(box!.y).toBeGreaterThanOrEqual(message!.y + message!.height);
            expect(box!.y + box!.height).toBeLessThanOrEqual((await input.boundingBox())!.y);
          };
          await checkPosition();
          if (!capped) {
            return;
          }
          await input.press("ArrowUp");
          await gateway.waitForRequest("chat.message.get");
          const notice = notices.getByRole("alert");
          const dismiss = notice.getByRole("button", {
            name: "Cancel loading the earlier message",
          });
          await notice.waitFor();
          expect(await dismiss.count()).toBe(1);
          expect(await reload.count()).toBe(1);
          expect(await notice.textContent()).toContain(
            "Couldn’t load the full text of your earlier message.",
          );
          const retry = notice.getByRole("button", {
            name: "Retry loading the full message",
            exact: true,
          });
          await retry.waitFor();
          expect(await notices.textContent()).toContain("Preparing this device…");
          expect(await notices.textContent()).toContain("Cloud session disk space is low");
          await checkPosition();
          const send = page.locator(".chat-send-btn--send:visible").first();
          expect(await send.isDisabled()).toBe(true);
          await input.press("Enter");
          expect(await input.inputValue()).toBe("Unsent");
          await dismiss.tap();
          await notice.waitFor({ state: "detached" });
          expect(await bubble.boundingBox()).toEqual(before);
          expect(await send.isEnabled()).toBe(true);
          await input.press("Control+Home");
          await input.press("ArrowUp");
          await retry.waitFor();
          await gateway.setMethodResponse("chat.message.get", {
            ok: true,
            message: { role: "user", content: "Field notes in full" },
          });
          await retry.tap();
          await expect.poll(() => input.inputValue()).toBe("Field notes in full");
          await notice.waitFor({ state: "detached" });
          expect(await gateway.getRequests("chat.message.get")).toHaveLength(3);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          await page.unroute(chunk);
          const started = await page.evaluate(() => performance.timeOrigin);
          await reload.tap();
          await page.waitForFunction((time) => performance.timeOrigin !== time, started);
          await bubble.waitFor();
          await publishWarnings();
          await page.locator(".chat-cloud-disk-space-notice").waitFor();
          await page.locator(".chat-worker-runtime-install-notice").waitFor();
        },
      ),
  );

  it.each([false, true])(
    "keeps keyboard focus in chat after a cold history retry (empty: %s)",
    (empty) =>
      suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
        const recent = {
          role: "assistant",
          content: "The observatory summary has loaded.",
          __openclaw: { id: "recent", seq: 22 },
        };
        const gateway = await installMockGateway(page, {
          subscriptionInitialHistory: false,
          awaitInitialRoster: false,
          methodResponses: {
            "chat.startup": {
              __mockError: {
                code: "GATEWAY_ERROR",
                message: "Synthetic history read failed.",
                retryable: false,
              },
            },
          },
        });
        await page.goto(suite.server.baseUrl + "chat/main");
        const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
        const retry = pane.getByRole("button", { name: "Retry", exact: true });
        await retry.waitFor();
        const before = await gateway.getRequests("chat.startup");
        await gateway.deferNext("chat.startup");
        await retry.press("Enter");
        const read = await gateway.waitForRequest("chat.startup", { after: before.length });
        expect(read.params).toEqual(before[0]?.params);
        const interim = pane.locator(".chat-main__conversation-frame");
        await expect
          .poll(() => interim.evaluate((element) => element === document.activeElement))
          .toBe(true);
        await gateway.resolveDeferred("chat.startup", historyPage(empty ? [] : [recent], false));
        await pane.getByText(empty ? "No messages yet" : recent.content, { exact: true }).waitFor();
        const conversation = pane.getByRole("log");
        await expect
          .poll(() => conversation.evaluate((element) => element === document.activeElement))
          .toBe(true);
        await page.keyboard.press("Tab");
        await expect
          .poll(() => pane.evaluate((element) => element.contains(document.activeElement)))
          .toBe(true);
        expect(await conversation.evaluate((element) => element === document.activeElement)).toBe(
          false,
        );
      }),
  );

  it.each([false, true])("keeps the cached-history retry in chat (move to draft: %s)", (move) =>
    suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const message = {
        role: "assistant",
        content: "The retained observatory summary.",
        __openclaw: { id: "recent", seq: 22 },
      };
      const gateway = await installMockGateway(page, {
        subscriptionInitialHistory: false,
        methodResponses: { "chat.startup": historyPage([message], false) },
      });
      await page.goto(suite.server.baseUrl + "chat/main");
      const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
      const retained = pane.getByText(message.content, { exact: true });
      await retained.waitFor();
      const before = await gateway.getRequests("chat.startup");
      await gateway.deferNext("chat.startup");
      await gateway.setOnline(false);
      await gateway.setOnline(true);
      await gateway.waitForRequest("chat.startup", { after: before.length });
      await gateway.rejectDeferred("chat.startup", {
        code: "GATEWAY_ERROR",
        message: "Synthetic history refresh failed.",
        retryable: false,
      });
      const retry = pane
        .locator(".chat-history-error--inline")
        .getByRole("button", { name: "Retry", exact: true });
      const conversation = pane.getByRole("log");
      const draft = pane.locator(".agent-chat__composer-combobox textarea");
      await retry.waitFor();
      await draft.fill("Keep this draft.");
      await gateway.deferNext("chat.startup");
      await retry.press("Enter");
      await gateway.waitForRequest("chat.startup", { after: before.length + 1 });
      const focused = (target: typeof retry) =>
        target.evaluate((element) => element === document.activeElement);
      await expect.poll(() => focused(conversation)).toBe(true);
      if (move) {
        await draft.click();
      }
      const refreshed = {
        role: "user",
        content: "The refreshed transcript is ready to read.",
        __openclaw: { id: "refreshed", seq: 23 },
      };
      await gateway.resolveDeferred("chat.startup", historyPage([message, refreshed], false));
      await pane.getByText(refreshed.content, { exact: true }).waitFor();
      await retained.waitFor();
      await twoFrames(page);
      expect(await draft.inputValue()).toBe("Keep this draft.");
      expect(await focused(move ? draft : conversation)).toBe(true);
    }),
  );

  it("shows an inline retry after earlier history fails on mobile and recovers in place", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
      async ({ page }) => {
        const recent = {
          role: "assistant",
          content:
            "I found a better option for the report. I’m checking the details before sharing the final recommendation.",
          __openclaw: { id: "recent", seq: 22 },
        };
        const gateway = await installMockGateway(page, {
          deferredRequests: [{ method: "chat.history", match: { cursor: "older-1" } }],
          methodResponses: {
            "chat.startup": historyPage([recent], true, 1),
            "chat.history": historyPage(
              [
                {
                  role: "user",
                  content: "Please check the report and compare the available options.",
                  __openclaw: { id: "earlier", seq: 1 },
                },
              ],
              false,
            ),
          },
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
        await gateway.waitForRequest("chat.history", { match: { cursor: "older-1" } });
        await gateway.rejectDeferred(
          "chat.history",
          { code: "UNAVAILABLE", message: "The connection was interrupted. Try again." },
          { match: { cursor: "older-1" } },
        );
        const retry = pane.getByRole("button", { name: "Retry earlier messages", exact: true });
        await expect.poll(() => retry.count()).toBe(1);
        await retry.tap();
        await pane
          .getByText("Please check the report and compare the available options.", { exact: true })
          .waitFor();
        expect(await pane.locator(".chat-history-boundary").count()).toBe(0);
        expect(await pane.getByText(recent.content, { exact: true }).count()).toBe(1);
        await expect
          .poll(() =>
            pane.getByRole("log").evaluate((element) => element === document.activeElement),
          )
          .toBe(true);
        expect(await gateway.getRequests("chat.history")).toMatchObject([
          { params: { cursor: "older-1" } },
          { params: { cursor: "older-1" } },
        ]);
      },
    );
  });

  it("keeps keyboard focus on the earlier-history action while older history loads", async () => {
    const page = await newChatPage(suite);
    const message = (seq: number) => ({
      __openclaw: { seq },
      role: seq % 2 ? "user" : "assistant",
      content: [{ type: "text", text: `Conversation message ${seq}` }],
      timestamp: 1_800_000_000_000 + seq,
    });
    const messages = (first: number, count: number) =>
      Array.from({ length: count }, (_, index) => message(first + index));
    const gateway = await installMockGateway(page, {
      deferredRequests: [{ method: "chat.history", match: { cursor: "older-40" } }],
      heldRequests: [{ method: "chat.history", match: { cursor: "older-60" } }],
      featureMethods: ["chat.metadata", "chat.startup"],
      methodResponses: {
        "chat.startup": historyPage(messages(41, 40), true, 40),
        "chat.history": {
          cases: [
            { match: { cursor: "older-40" }, response: historyPage(messages(21, 20), true, 60) },
            { match: { cursor: "older-60" }, response: historyPage(messages(1, 20), false) },
          ],
        },
      },
    });
    const cursors = async () =>
      (await gateway.getRequests("chat.history")).map(
        (request) => (request.params as { cursor?: string } | undefined)?.cursor,
      );
    await page.goto(`${suite.server.baseUrl}chat`);
    const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
    await page.getByText("Conversation message 80", { exact: true }).waitFor();
    await expectHistoryBoundaryState(pane, false);
    const action = pane.locator(".chat-history-boundary__action");
    const actionFocused = async () => {
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }),
      );
      return action.evaluate((element) => element === document.activeElement);
    };
    await action.evaluate((element) => (element as HTMLElement).focus({ preventScroll: true }));
    await page.keyboard.press("Enter");
    await gateway.waitForRequest("chat.history");
    await expectHistoryBoundaryState(pane, true);
    expect(await actionFocused()).toBe(true);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    expect(await cursors()).toEqual(["older-40"]);

    await gateway.resolveDeferred("chat.history", undefined, { match: { cursor: "older-40" } });
    await expect.poll(cursors).toEqual(["older-40", "older-60"]);
    await expectHistoryBoundaryState(pane, false);
    expect(await actionFocused()).toBe(true);
    await page.close();
  });

  {
    const sessionId = "empty-tail-session";
    const sessionInfo = { key: "agent:main:main", kind: "direct" as const, sessionId };
    const emptyTailPage = (messages: unknown[], nextOffset?: number) => ({
      messages,
      hasMore: nextOffset !== undefined,
      ...(nextOffset === undefined ? {} : { nextOffset, olderCursor: `older-${nextOffset}` }),
      totalMessages: 200,
      sessionId,
      sessionInfo,
    });
    const olderMessages = ["Can you check the report?", "The report is ready for review."].map(
      (content, index) => ({
        role: index ? "assistant" : "user",
        content,
        __openclaw: { id: index ? "earlier-assistant" : "earlier-user", seq: index + 1 },
      }),
    );
    const hiddenActivity = Array.from({ length: 80 }, (_, index) => ({
      role: "toolResult",
      toolName: "read",
      toolCallId: `read-${index}`,
      content: [{ type: "text", text: "Synthetic tool result" }],
      __openclaw: { id: `activity-${index}`, seq: 121 + index },
    }));

    it("requires upward input after one empty automatic page through hidden activity", async () => {
      await suite.withPage({ viewport: { width: 1280, height: 480 } }, async ({ page }) => {
        const gateway = await installMockGateway(page, {
          sessions: [sessionInfo],
          methodResponses: {
            "config.get": { config: { ui: { prefs: { chatShowToolCalls: false } } } },
            "chat.startup": emptyTailPage(hiddenActivity, 80),
            "chat.history": {
              cases: [
                { match: { cursor: "older-80" }, response: emptyTailPage([], 160) },
                {
                  match: { cursor: "older-160" },
                  response: emptyTailPage(
                    [
                      {
                        ...hiddenActivity[0],
                        __openclaw: { id: "older-hidden-activity", seq: 100 },
                      },
                    ],
                    180,
                  ),
                },
                { match: { cursor: "older-180" }, response: emptyTailPage(olderMessages) },
              ],
            },
          },
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        const thread = page.locator(".chat-pane-cache__pane--active .chat-thread");
        await gateway.waitForRequest("sessions.messages.subscribe");
        await gateway.waitForRequest("chat.history");
        expect(await gateway.getRequests("chat.startup")).toEqual([]);
        await expectHistoryBoundaryState(page, false);
        await expectTranscriptLayoutCommitted(thread);
        expect(await gateway.getRequests("chat.history")).toMatchObject([
          { params: { cursor: "older-80" } },
        ]);
        await thread.hover();
        await page.mouse.wheel(0, -100);
        for (const { content } of olderMessages) {
          await page.locator(".chat-text").getByText(content, { exact: true }).waitFor();
        }
        expect(await page.locator(".agent-chat__welcome").count()).toBe(0);
        expect(await gateway.getRequests("chat.history")).toMatchObject([
          { params: { cursor: "older-80" } },
          { params: { cursor: "older-160" } },
          { params: { cursor: "older-180" } },
        ]);
      });
    });
  }
});
