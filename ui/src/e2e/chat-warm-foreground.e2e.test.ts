import { expect as expectBrowser } from "playwright/test";
import { expect, it } from "vitest";
import { selectControlUiRoutePreloads } from "../../../src/gateway/control-ui-route-preloads.ts";
import { waitForControlUiGatewayReconnecting } from "../test-helpers/control-ui-e2e-readiness.ts";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e.ts";
import { openChatModelPicker } from "../test-helpers/select-picker-e2e.ts";
import {
  createChatFlowE2eSuite,
  exactButton,
  installMockGateway,
  requireRecord,
  requireString,
} from "./chat-flow.test-support.ts";
import { modelPicker, runtimeModel } from "./chat-runtime-fixtures.test-support.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import { holdModuleResponse } from "./control-ui-e2e-suite.test-support.ts";

const suite = createChatFlowE2eSuite();

suite.define(() => {
  it.each(["save-data", "idle"])("keeps menus out of queued chat boot (%s)", async (mode) => {
    await suite.withPage({ viewport: { width: 412, height: 860 } }, async ({ page }) => {
      const idleManifest =
        mode === "idle"
          ? await holdModuleResponse(page, /\/assets\/navigation-preloads-[\w-]+\.json$/u)
          : undefined;
      if (!idleManifest) {
        await page.addInitScript(() => {
          Object.defineProperty(navigator, "connection", {
            configurable: true,
            value: Object.assign(new EventTarget(), { saveData: true, effectiveType: "4g" }),
          });
        });
      }
      const menu = controlUiE2eBuiltModuleRequest(
        "ui/src/pages/chat/components/chat-composer-emoji-engine.ts",
      );
      await page.route(suite.server.baseUrl + "chat", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          body: selectControlUiRoutePreloads(await response.text(), "chat"),
        });
      });
      let menuRequests = 0;
      page.on("request", (request) => {
        if (menu.test(request.url())) {
          menuRequests += 1;
        }
      });
      const prompt = "Check the train schedule.";
      const reply = "The train leaves at noon.";
      const gateway = await installMockGateway(page, {
        sessionKey: "agent:main:main",
        sessions: [{ key: "agent:main:main", sessionId: "train" }],
        historyMessages: [{ role: "assistant", content: "Ready to check." }],
      });
      const reads = async () =>
        Promise.all(
          ["models.list", "models.authStatus", "talk.catalog", "sessions.list"].map(
            async (method) => (await gateway.getRequests(method)).length,
          ),
        );
      await page.goto(suite.server.baseUrl + "chat");
      await page.locator(".chat-group.assistant").getByText("Ready to check.").waitFor();
      await gateway.waitForRequest("models.list");
      await gateway.waitForRequest("sessions.list");
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      await composer.fill(prompt);
      await gateway.setOnline(false);
      await waitForControlUiGatewayReconnecting(page);
      await exactButton(page, "Send message").click();
      await page.getByText("Waiting for reconnect", { exact: true }).first().waitFor();
      const before = await reads();
      const subscriptions = (await gateway.getRequests("sessions.messages.subscribe")).length;
      await gateway.deferNext("chat.send");
      await gateway.setOnline(true);
      const sent = requireRecord((await gateway.waitForRequest("chat.send")).params);
      const runId = requireString(sent.idempotencyKey, "queued send identity");
      expect(sent.message).toBe(prompt);
      await gateway.waitForRequest("sessions.messages.subscribe", { after: subscriptions });
      expect(await reads()).toEqual(before);
      await gateway.resolveDeferred("chat.send", { status: "started", runId });
      await gateway.emitChatFinal({ runId: "other-turn", text: "Another train." });
      await gateway.emitGatewayEvent("chat", {
        runId,
        sessionKey: "agent:main:main",
        state: "delta",
        message: { role: "assistant", content: "Checking departure times" },
      });
      await page.getByText("Checking departure times", { exact: true }).first().waitFor();
      expect(await reads()).toEqual(before);
      if (idleManifest) {
        await idleManifest.request;
        expect(menuRequests).toBe(0);
        const warmed = page.waitForResponse(menu);
        idleManifest.release();
        expect((await warmed).ok()).toBe(true);
        expect(await reads()).toEqual(before);
      }
      await gateway.emitChatFinal({ runId, text: reply });
      await expectBrowser(page.locator(".chat-group.assistant").getByText(reply)).toBeVisible();
      await gateway.waitForRequest("models.list", { after: before[0] });
      await gateway.waitForRequest("sessions.list", { after: before[3] });
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      if (idleManifest) {
        expect(menuRequests).toBe(1);
      } else {
        expect(menuRequests).toBe(0);
      }
      await composer.pressSequentially(":smi");
      await expectBrowser(page.getByRole("listbox", { name: /emoji/i })).toBeVisible();
      expect(menuRequests).toBeGreaterThan(0);
    });
  });

  it.each([412, 1280])(
    "gives a queued message priority until its own answer, not just its acknowledgment (%d px)",
    async (width) => {
      await suite.withPage({ viewport: { width, height: 860 } }, async ({ page }) => {
        const mobile = width === 412;
        const roster = {
          rowMode: "sidebar",
          source: "sidebar",
          agentId: "main",
          includeLastMessage: true,
        };
        const prompt = "Check the train schedule.";
        const reply = "The train leaves at noon.";
        const gateway = await installMockGateway(page, {
          sessionKey: "agent:main:main",
          sessions: [
            { key: "agent:main:main", sessionId: "train" },
            { key: "agent:main:platform", sessionId: "platform", label: "Platform changes" },
          ],
          historyMessages: [{ role: "assistant", content: "Ready to check." }],
        });
        const reads = async () =>
          Promise.all(
            ["models.list", "models.authStatus", "talk.catalog", "sessions.list"].map(
              async (method) => (await gateway.getRequests(method)).length,
            ),
          );
        await page.goto(suite.server.baseUrl + "chat");
        await page.locator(".chat-group.assistant").getByText("Ready to check.").waitFor();
        await gateway.waitForRequest("models.list");
        if (mobile) {
          expect(await gateway.getRequests("sessions.list", roster)).toHaveLength(0);
        } else {
          await gateway.waitForRequest("sessions.list", { match: roster });
        }
        await page.locator(".agent-chat__composer-combobox textarea").fill(prompt);
        await gateway.setOnline(false);
        await waitForControlUiGatewayReconnecting(page);
        await exactButton(page, "Send message").click();
        await page.getByText("Waiting for reconnect", { exact: true }).first().waitFor();
        const before = await reads();
        const rosterBefore = (await gateway.getRequests("sessions.list", roster)).length;
        const subscriptions = (await gateway.getRequests("sessions.messages.subscribe")).length;
        await gateway.deferNext("chat.send");
        await gateway.setOnline(true);
        const sent = requireRecord((await gateway.waitForRequest("chat.send")).params);
        const runId = requireString(sent.idempotencyKey, "queued send identity");
        expect(sent.message).toBe(prompt);
        await gateway.waitForRequest("sessions.messages.subscribe", { after: subscriptions });
        expect(await reads()).toEqual(before);
        await gateway.resolveDeferred("chat.send", { status: "started", runId });
        await gateway.emitChatFinal({ runId: "other-turn", text: "Another train." });
        await gateway.emitGatewayEvent("chat", {
          runId,
          sessionKey: "agent:main:main",
          state: "delta",
          message: { role: "assistant", content: "Checking departure times" },
        });
        await page.getByText("Checking departure times", { exact: true }).first().waitFor();
        expect(await reads()).toEqual(before);
        if (mobile) {
          expect(await gateway.getRequests("sessions.list", roster)).toHaveLength(0);
          await exactButton(page, "Expand sidebar").click();
          const drawer = page.getByRole("dialog", { name: "Navigation", exact: true });
          await drawer.locator('[data-session-key="agent:main:platform"]').first().waitFor();
          expect(await gateway.getRequests("sessions.list", roster)).toHaveLength(1);
          expect(await gateway.getRequests("models.list")).toHaveLength(before[0]!);
          await page.locator(".shell-nav-backdrop").click({ position: { x: 388, y: 420 } });
          await drawer.waitFor({ state: "hidden" });
        }
        await gateway.emitChatFinal({ runId, text: reply });
        await expectBrowser(page.locator(".chat-group.assistant").getByText(reply)).toBeVisible();
        await gateway.waitForRequest("models.list", { after: before[0] });
        await gateway.waitForRequest("sessions.list", { match: roster, after: rosterBefore });
        expect(await gateway.getRequests("sessions.list", roster)).toHaveLength(rosterBefore + 1);
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      });
    },
  );

  it.each([true, false])(
    "keeps an accepted turn stoppable and serves a requested model while automatic reads wait (session Stop: %s)",
    async (sessionStop) => {
      await suite.withPage({ viewport: { width: 1280, height: 860 } }, async ({ page }) => {
        const sessionKey = "agent:main:main";
        const gateway = await installMockGateway(page, {
          sessionKey,
          agentModel: "example/small",
          models: [
            runtimeModel("small", "example", "Small", []),
            runtimeModel("large", "example", "Large", []),
          ],
          featureMethods: [...defaultControlUiFeatureMethods, "mcp.app.discover"],
          featureCapabilities: sessionStop ? ["session-abort-keeps-queue"] : [],
          methodResponses: { "mcp.app.discover": { servers: [] } },
          historyMessages: [{ role: "assistant", content: "Ready for a question." }],
        });
        await page.goto(suite.server.baseUrl + "chat");
        await page.locator(".chat-group.assistant").getByText("Ready for a question.").waitFor();
        await gateway.waitForRequest("mcp.app.discover");
        await gateway.waitForRequest("models.list");
        const { composer, picker, option } = modelPicker(page);
        await composer.locator("textarea").fill("Review my route.");
        await exactButton(page, "Send message").click();
        const sent = requireRecord((await gateway.waitForRequest("chat.send")).params);
        const runId = requireString(sent.idempotencyKey, "accepted turn");
        await gateway.emitGatewayEvent("chat", {
          sessionKey,
          runId,
          state: "delta",
          message: { role: "assistant", content: "Reviewing your route" },
        });
        await page.getByText("Reviewing your route", { exact: true }).first().waitFor();
        const stop = exactButton(page, "Stop");
        await stop.waitFor();
        await gateway.setOnline(false);
        await waitForControlUiGatewayReconnecting(page);
        const inventory = async () => (await gateway.getRequests("mcp.app.discover")).length;
        const before = await inventory();
        const subscriptions = (await gateway.getRequests("sessions.messages.subscribe")).length;
        const models = (await gateway.getRequests("models.list")).length;
        await gateway.setOnline(true);
        await gateway.waitForRequest("sessions.messages.subscribe", { after: subscriptions });
        await stop.waitFor();
        expect(await gateway.getRequests("models.list")).toHaveLength(models);
        await expectBrowser(picker.locator("[data-chat-model-select]")).toHaveAttribute(
          "aria-disabled",
          "false",
        );
        await openChatModelPicker(picker);
        await expectBrowser(option("example/large")).toBeVisible();
        await page.keyboard.press("Escape");
        expect(await inventory()).toBe(before);
        await stop.click();
        if (sessionStop) {
          const abort = await gateway.waitForRequest("sessions.abort");
          expect(abort.params).toEqual({ key: sessionKey, userInitiated: true });
        } else {
          const abort = await gateway.waitForRequest("chat.abort");
          expect(abort.params).toEqual({ sessionKey, runId, userInitiated: true });
        }
        await stop.waitFor({ state: "hidden" });
        await gateway.waitForRequest("mcp.app.discover", { after: before });
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
        expect(await gateway.getRequests("chat.abort")).toHaveLength(sessionStop ? 0 : 1);
        expect(await gateway.getRequests("sessions.abort")).toHaveLength(sessionStop ? 1 : 0);
      });
    },
  );
});
