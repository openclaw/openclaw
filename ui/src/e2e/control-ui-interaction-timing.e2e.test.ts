import { expect, it } from "vitest";
import { createPrometheusMetricStore } from "../../../extensions/diagnostics-prometheus/src/prometheus-metric-store.js";
import {
  CONTROL_UI_INTERACTIONS_METHOD,
  createControlUiInteractionRecorder,
} from "../../../extensions/diagnostics-prometheus/src/service-control-ui-interactions.js";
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
  it("records app_open, switch_session and send to paint, leaks no content, and moves Prometheus histogram", async () => {
    const context = await suite.browser.newContext(createControlUiE2eContextOptions());
    const page = await context.newPage();
    const canaryMessage = "PRIVATE_CANARY_FIELD_TIMING_9981";
    const canaryTitle = "Private Session Title 9981";
    const gateway = await installMockGateway(
      page,
      {
        featureMethods: [...defaultControlUiFeatureMethods, CONTROL_UI_INTERACTIONS_METHOD],
        operatorScopes: ["operator.read", "operator.write"],
        sessions: [
          {
            key: "agent:main:main",
            displayName: "Main Session",
            label: "Main Session",
            updatedAt: Date.now() - 10_000,
          },
          {
            key: "agent:main:canary-session",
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

      // Wait for initial chat composer and sidebar session link to render (app_open).
      const composer = page.locator('textarea[aria-label="Chat composer"]:visible').first();
      await composer.waitFor({ state: "visible", timeout: 15_000 });
      const secondSession = page.getByRole("link", { name: canaryTitle }).first();
      await secondSession.waitFor({ state: "visible", timeout: 15_000 });

      // 1. switch_session
      await secondSession.click();
      await page.waitForURL(/canary-session/u, { timeout: 10_000 });
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => {
              resolve();
            });
          }),
      );

      // 2. send
      const activeComposer = page.locator('textarea[aria-label="Chat composer"]:visible').first();
      await activeComposer.waitFor({ state: "visible", timeout: 10_000 });
      await activeComposer.fill(canaryMessage);
      await activeComposer.press("Enter");
      await page.waitForFunction(
        (text) => (document.body.textContent ?? "").includes(text),
        canaryMessage,
        {
          timeout: 10_000,
        },
      );
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => {
              resolve();
            });
          }),
      );

      // Trigger visibilitychange -> hidden to flush the pending interaction batch immediately.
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

      const store = createPrometheusMetricStore();
      const record = createControlUiInteractionRecorder(store);
      let totalAccepted = 0;
      for (const req of timingRequests) {
        const serialized = JSON.stringify(req.params);
        expect(serialized).not.toContain(canaryMessage);
        expect(serialized).not.toContain(canaryTitle);
        expect(serialized).not.toContain("canary-session");
        totalAccepted += record(req.params).accepted;
      }
      expect(totalAccepted).toBeGreaterThanOrEqual(3);

      const prometheusText = store.render().toString("utf8");
      expect(prometheusText).toContain(
        'openclaw_control_ui_interaction_seconds_count{interaction="app_open",outcome="ok"}',
      );
      expect(prometheusText).toContain(
        'openclaw_control_ui_interaction_seconds_count{interaction="switch_session",outcome="ok"}',
      );
      expect(prometheusText).toContain(
        'openclaw_control_ui_interaction_seconds_count{interaction="send",outcome="ok"}',
      );
      expect(prometheusText).toContain('le="0.1"');
    } finally {
      await context.close();
    }
  });
});
