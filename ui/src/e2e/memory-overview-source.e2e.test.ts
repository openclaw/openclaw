import { expect } from "playwright/test";
import { it } from "vitest";
import {
  installMockGateway,
  startControlUiE2eServer,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const sourceSuite = createControlUiE2eSuite({
  name: "Source Memory overview",
  startServer: () => startControlUiE2eServer(undefined, { source: true }),
});
sourceSuite.define(() => {
  it("loads the actual Memory route from a development server without runtime plugin activation", async () => {
    await sourceSuite.withPage({ locale: "en-US", serviceWorkers: "block" }, async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const gateway = await installMockGateway(page, {
        methodResponses: {
          "plugins.controlUi.list": { plugins: [], diagnostics: [], revision: "empty" },
          "doctor.memory.status": {
            agentId: "main",
            provider: "local",
            embedding: { ok: false, checked: false },
          },
        },
      });
      await page.goto(`${sourceSuite.server.baseUrl}settings/memory`);
      await waitForControlUiRoute(page, { routeId: "memory" });
      const overview = page.locator(".memory-overview");
      await expect(overview.getByRole("heading", { name: "Memory is awake" })).toBeVisible();
      const row = overview.locator(".settings-row", { hasText: "Embeddings" });
      await expect(row).toBeVisible();
      await expect(row).toHaveCSS("min-height", "48px");
      await expect(row).toHaveCSS("padding", "12px 16px");
      await expect(overview.locator(".memory-overview__status")).toHaveCSS("display", "flex");
      await expect(overview.locator(".memory-overview__lobster")).toHaveCSS(
        "aspect-ratio",
        "120 / 105",
      );
      await expect(page.locator('link[href*="/assets/plugins/memory-core/"]')).toHaveCount(1);
      expect(await gateway.getRequests("doctor.memory.status")).toHaveLength(1);
      expect(await gateway.getRequests("plugins.controlUi.report")).toHaveLength(0);
      expect(errors).toEqual([]);
    });
  });

  it("keeps keyboard focus through a held embedding test and a status retry", async () => {
    await sourceSuite.withPage({ locale: "en-US", serviceWorkers: "block" }, async ({ page }) => {
      const method = "doctor.memory.status";
      const request = { agentId: "main" };
      const probe = { ...request, probe: true };
      const unchecked = { ...request, provider: "local", embedding: { ok: false, checked: false } };
      const gateway = await installMockGateway(page, { methodResponses: { [method]: unchecked } });
      await page.goto(`${sourceSuite.server.baseUrl}settings/memory`);

      const overview = page.locator(".memory-overview");
      const test = overview.getByRole("button", { name: "Test", exact: true });
      await test.focus();
      const nextProbe = await gateway.deferNext(method, probe);
      await page.keyboard.press("Enter");
      await gateway.waitForRequest(method, { match: probe, after: nextProbe });

      const testing = overview.getByRole("button", { name: /Testing/ });
      await expect(testing).toBeFocused();
      await expect(testing).toBeDisabled();
      await page.keyboard.press("Enter");
      await page.keyboard.press("Space");
      await gateway.rejectDeferred(method, { message: "Synthetic embedding service unavailable" });

      const retry = overview.getByRole("button", { name: "Retry" });
      await expect(retry).toBeFocused();
      const nextRetry = await gateway.deferNext(method, request);
      await page.keyboard.press("Enter");
      await gateway.waitForRequest(method, { match: request, after: nextRetry });
      const refresh = overview.getByRole("button", { name: "Refresh status" });
      await expect(refresh).toBeFocused();
      await expect(refresh).toBeDisabled();
      await page.keyboard.press("Enter");
      await gateway.resolveDeferred(method, unchecked);
      await expect(test).toBeVisible();
      await expect(refresh).toBeFocused();
      await expect(refresh).toBeEnabled();
      expect((await gateway.getRequests(method)).map(({ params }) => params)).toEqual([
        request,
        probe,
        request,
      ]);

      const nextSuccessfulProbe = await gateway.deferNext(method, probe);
      await test.focus();
      await page.keyboard.press("Enter");
      await gateway.waitForRequest(method, { match: probe, after: nextSuccessfulProbe });
      const memories = page.getByRole("tab", { name: "Memories" });
      await memories.focus();
      await gateway.resolveDeferred(method, {
        ...unchecked,
        embedding: { ok: true, checked: true },
      });
      await expect(overview.getByText("Ready", { exact: true })).toBeVisible();
      await expect(testing).toHaveCount(0);
      await expect(memories).toBeFocused();
    });
  });
});
