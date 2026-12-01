import { writeFile } from "node:fs/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../../test-helpers/control-ui-e2e-screenshot.ts";
import {
  calendarDiscoveryPlugin,
  calendarPlugin,
  describeControlUiE2e,
  server,
  setupPluginPage,
  setupPluginsE2e,
  teardownPluginsE2e,
  inventory,
  initialInventory,
} from "./plugins.e2e.test-support.ts";

const message =
  "Plugin calendar-plus admitted work did not settle within 60s; the previous plugin generation stays active.";
describeControlUiE2e("catalog install retry", () => {
  beforeAll(setupPluginsE2e);
  afterAll(teardownPluginsE2e);
  it.each([false, true])(
    "recovers a saved installation without installing twice (touch: %s)",
    async (touch) => {
      const featured = {
        ...calendarDiscoveryPlugin,
        catalog: { ...calendarDiscoveryPlugin.catalog, featured: true },
      };
      const { page, gateway } = await setupPluginPage(
        { "plugins.catalog.browse": { items: [featured] } },
        {},
        touch ? { width: 390, height: 844 } : { width: 1100, height: 820 },
        { hasTouch: touch },
      );
      await page.emulateMedia({ colorScheme: "dark" });
      await page.goto(server.baseUrl + "plugins");
      const card = page.locator(
        '[data-catalog-section="featured"] [data-plugin-id="' + featured.id + '"]',
      );
      await gateway.deferNext("plugins.install");
      await card.getByRole("button", { name: "Install Calendar Plus" }).click();
      const install = await gateway.waitForRequest("plugins.install");
      for (const stage of ["resolve", "download", "extract", "files", "dependencies", "runtime"]) {
        await gateway.emitGatewayEvent("plugins.install.progress", {
          requestId: install.id,
          activityId: stage,
          stage,
          status: stage === "runtime" ? "failed" : "completed",
        });
      }
      const search = page.getByRole("searchbox", { name: "Search plugins" });
      await search.focus();
      await search.hover();
      await gateway.rejectDeferred("plugins.install", {
        code: "UNAVAILABLE",
        message,
        details: {
          retryActivation: true,
          persistence: { operation: "install", pluginId: calendarPlugin.id },
          runtime: {
            operationId: "install-calendar",
            generation: 2,
            pluginIds: [calendarPlugin.id, "unrelated"],
            phase: "drain",
            committed: false,
          },
        },
      });
      const button = card.getByRole("button", { name: "Retry", exact: true });
      await button.waitFor();
      await expect.poll(() => button.isEnabled()).toBe(true);
      const popup = card.locator(".plugin-install-progress");
      const evidence =
        !touch && process.env.OPENCLAW_UPDATE_E2E_SCREENSHOTS === "1"
          ? createControlUiE2eArtifactDir("catalog-retry-after")
          : undefined;
      const capture = async (name: string) => {
        if (!evidence) {
          return;
        }
        const targets = name === "hover" ? [button, popup] : [button];
        const frame = await takeControlUiScreenshotFrame(page, card, targets, {
          animations: "disabled",
          elements: targets,
        });
        await writeFile(evidence + "/" + name + ".png", frame.png);
        await writeFile(
          evidence + "/" + name + ".json",
          JSON.stringify({ viewport: page.viewportSize(), bounds: frame.elements[0]!.bounds }),
        );
      };
      await capture("rest");
      if (touch) {
        await card.getByRole("button", { name: "Failure details" }).tap();
      } else {
        await button.hover();
      }
      await popup.getByText(message, { exact: true }).waitFor();
      expect(await popup.locator(".plugin-install-progress__activity--completed").count()).toBe(5);
      expect(await popup.locator(".plugin-install-progress__activity--failed").count()).toBe(1);
      expect(await button.textContent()).toBe("Retry");
      await capture("hover");
      if (touch) {
        await search.tap();
        await popup.waitFor({ state: "hidden" });
      } else {
        // Walk the pointer across the gap, not just straight to the panel.
        const anchor = (await button.boundingBox())!;
        const panel = (await popup.boundingBox())!;
        const gap =
          panel.y > anchor.y
            ? (anchor.y + anchor.height + panel.y) / 2
            : (panel.y + panel.height + anchor.y) / 2;
        await page.mouse.move(anchor.x + anchor.width / 2, gap);
        await popup.hover();
        expect(await popup.isVisible()).toBe(true);
        await page.keyboard.press("Escape");
        await popup.waitFor({ state: "hidden" });
        await search.hover();
        await search.focus();
        await button.focus();
        await popup.getByText(message, { exact: true }).waitFor();
      }
      expect(await gateway.getRequests("plugins.reload")).toHaveLength(0);
      // Search and Featured must retain this receipt even when inventory now knows the installed identity.
      const installed = { ...calendarPlugin, catalogId: featured.id };
      await gateway.setMethodResponse(
        "plugins.list",
        inventory([...initialInventory.plugins, installed], 2),
      );
      await gateway.emitGatewayEvent("plugins.changed", { generation: 2 });
      await search.fill("Calendar");
      await gateway.waitForRequest("plugins.catalog.browse", { match: { query: "Calendar" } });
      const result = page.locator(
        '.plugin-catalog-grid--results [data-plugin-id="' + featured.id + '"]',
      );
      const retry = result.getByRole("button", { name: "Retry", exact: true });
      await gateway.deferNext("plugins.reload");
      if (touch) {
        await retry.tap();
      } else {
        await retry.click();
      }
      expect((await gateway.waitForRequest("plugins.reload")).params).toEqual({
        plugins: [{ pluginId: calendarPlugin.id }],
      });
      await gateway.resolveDeferred("plugins.reload", {
        ok: true,
        restartRequired: false,
        pluginIds: [installed.id],
        runtime: { operationId: "calendar-reloaded", generation: 3, pluginIds: [installed.id] },
      });
      await retry.waitFor({ state: "detached" });
      await result.locator(".plugin-catalog-card__status").waitFor();
      expect(await gateway.getRequests("plugins.reload")).toHaveLength(1);
      expect(await gateway.getRequests("plugins.install")).toHaveLength(1);
      expect(await gateway.getRequests("plugins.uninstall")).toHaveLength(0);
    },
  );
});
