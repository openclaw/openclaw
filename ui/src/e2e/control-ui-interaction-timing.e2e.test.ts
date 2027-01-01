import { expect, it } from "vitest";
import { CONTROL_UI_INTERACTIONS_METHOD } from "../app/interaction-timing.ts";
import { paneDomId } from "../pages/chat/components/chat-composer-dom.ts";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e-defaults.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI interaction field timing E2E",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) => `Playwright Chromium is unavailable at ${executablePath}`,
});

suite.define(() => {
  it("records app_open, switch_session and send to paint and leaks no content in WS batches", async () => {
    const context = await suite.browser.newContext(createControlUiE2eContextOptions());
    const page = await context.newPage();
    const canaryMessage = "PRIVATE_CANARY_FIELD_TIMING_9981";
    const canaryTitle = "Private Session Title 9981";
    const canarySessionKey = "agent:main:canary-session";
    const gateway = await installMockGateway(
      page,
      {
        featureMethods: [...defaultControlUiFeatureMethods, CONTROL_UI_INTERACTIONS_METHOD],
        methodDelays: { "chat.send": 250 },
        operatorScopes: ["operator.read", "operator.write"],
        sessions: [
          {
            key: "agent:main:main",
            displayName: "Main Session",
            label: "Main Session",
            updatedAt: Date.now() - 10_000,
          },
          {
            key: canarySessionKey,
            displayName: canaryTitle,
            label: canaryTitle,
            updatedAt: Date.now() - 5_000,
          },
        ],
      },
      {
        requestHandlers: {
          [CONTROL_UI_INTERACTIONS_METHOD]: () => ({ accepted: 1 }),
        },
      },
    );

    try {
      const response = await page.goto(`${suite.server.baseUrl}chat/main`);
      expect(response?.status()).toBe(200);

      const composer = page
        .locator("openclaw-chat-pane:not([inert])")
        .getByRole("textbox", { name: "Chat composer", exact: true });
      await composer.waitFor({ state: "visible", timeout: 15_000 });
      const secondSession = page.getByRole("link", { name: canaryTitle }).first();
      await secondSession.waitFor({ state: "visible", timeout: 15_000 });

      await secondSession.click();
      await page.waitForURL(/canary-session/u, { timeout: 10_000 });
      const destinationInputId = paneDomId(JSON.stringify(["p1", canarySessionKey]), "input");
      const destinationComposer = composer.and(page.locator(`[id="${destinationInputId}"]`));
      await destinationComposer.waitFor({ state: "visible", timeout: 10_000 });
      await destinationComposer.fill(canaryMessage);
      await destinationComposer.press("Enter");
      const send = await gateway.waitForRequest("chat.send");
      expect(send.params).toMatchObject({ sessionKey: canarySessionKey, message: canaryMessage });
      await Promise.all([
        page
          .locator(".chat-group.user .chat-bubble", { hasText: canaryMessage })
          .waitFor({ state: "visible", timeout: 10_000 }),
        page
          .getByRole("button", { name: "Stop", exact: true })
          .waitFor({ state: "visible", timeout: 10_000 }),
      ]);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => {
              resolve();
            });
          }),
      );

      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "hidden",
        });
        document.dispatchEvent(new Event("visibilitychange"));
      });

      await gateway.waitForRequest(CONTROL_UI_INTERACTIONS_METHOD);
      const timingRequests = await gateway.getRequests(CONTROL_UI_INTERACTIONS_METHOD);
      expect(timingRequests.length).toBeGreaterThanOrEqual(1);

      const recorded: Array<{ interaction: string; outcome: string; durationMs: number }> = [];
      for (const req of timingRequests) {
        const serialized = JSON.stringify(req.params);
        expect(serialized).not.toContain(canaryMessage);
        expect(serialized).not.toContain(canaryTitle);
        expect(serialized).not.toContain("canary-session");
        const params = req.params as { samples?: unknown };
        expect(Array.isArray(params?.samples)).toBe(true);
        for (const entry of params.samples as Array<Record<string, unknown>>) {
          expect(Object.keys(entry).toSorted()).toEqual(["durationMs", "interaction", "outcome"]);
          expect(typeof entry.durationMs).toBe("number");
          expect(Number.isFinite(entry.durationMs)).toBe(true);
          expect(Number(entry.durationMs)).toBeGreaterThanOrEqual(0);
          recorded.push({
            interaction: String(entry.interaction),
            outcome: String(entry.outcome),
            durationMs: Number(entry.durationMs),
          });
        }
      }

      const labels = recorded.map((s) => `${s.interaction}:${s.outcome}`);
      expect(labels).toContain("app_open:ok");
      expect(labels).toContain("switch_session:ok");
      expect(labels).toContain("send:ok");
    } finally {
      await context.close();
    }
  });
});
