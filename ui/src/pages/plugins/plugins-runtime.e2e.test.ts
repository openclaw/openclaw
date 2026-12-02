import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { buildCapabilityConsentErrorDetails } from "../../../../packages/gateway-protocol/src/capability-consent-error-details.js";
import { createControlUiE2eArtifactDir } from "../../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../../test-helpers/control-ui-e2e-screenshot.ts";
import * as fixtures from "./plugins.e2e.test-support.ts";

fixtures.describeControlUiE2e("Control UI plugin runtime actions", () => {
  beforeAll(fixtures.setupPluginsE2e);
  afterAll(fixtures.teardownPluginsE2e);

  it("identifies installed plugins in customization diagnostics without retargeting Retry", async () => {
    const plugins = [
      { ...fixtures.calendarPlugin, id: "acme-scheduler", name: "Calendar Studio" },
      { ...fixtures.calendarPlugin, id: "studio-agenda", name: "Agenda" },
      { ...fixtures.calendarPlugin, id: "team-agenda", name: "Agenda" },
      { ...fixtures.remoteIconPlugin, id: "unlisted-panel" },
    ];
    const diagnostics = plugins.map(({ id }, i) =>
      i === 0
        ? { pluginId: id, code: "custom-plugin-ui-disabled", message: "Custom plugin UI is off" }
        : {
            pluginId: id,
            message: "Control UI assets could not be loaded. Build the plugin and reload its UI.",
          },
    );
    const { page, gateway } = await fixtures.setupPluginPage({
      "plugins.list": fixtures.inventory(plugins),
      "plugins.controlUi.list": { revision: "failed", plugins: [], diagnostics },
    });
    await page.goto(fixtures.server.baseUrl + "settings/plugins");
    await page.getByRole("link", { name: /Calendar Studio/ }).waitFor();
    await page.getByRole("tab", { name: "Advanced" }).click();
    const manager = page.locator("openclaw-plugin-manager");
    const rows = manager.locator(".settings-row[role]");
    await rows.last().waitFor();
    expect(await rows.locator(".settings-row__title").allTextContents()).toEqual([
      "Calendar Studio",
      "Agenda",
      "Agenda",
      "unlisted-panel",
    ]);
    expect(await rows.locator(".settings-row__desc").allTextContents()).toEqual([
      "acme-scheduler",
      "studio-agenda",
      "team-agenda",
    ]);
    const before = (await gateway.getRequests("plugins.controlUi.list")).length;
    const lists = (await gateway.getRequests("plugins.list")).length;
    await gateway.setMethodResponse("plugins.controlUi.list", {
      revision: "recovered",
      plugins: [],
      diagnostics: [],
    });
    await manager.getByRole("button", { name: "Retry", exact: true }).click();
    expect(
      (await gateway.waitForRequest("plugins.controlUi.list", { after: before })).params,
    ).toEqual({});
    await rows.first().waitFor({ state: "detached" });
    expect(await gateway.getRequests("plugins.list")).toHaveLength(lists);
    expect(await gateway.getRequests("plugins.inspect")).toHaveLength(0);
  });

  it("reviews enablement, applies it without reconnecting, and preserves removal at mobile width", async () => {
    const context = await fixtures.newContext();
    onTestFinished(() => context.close());
    const page = await context.newPage();
    const plugin = fixtures.calendarPlugin;
    const { reviewToken } = fixtures.calendarInspection;
    const gateway = await fixtures.installMockGateway(page, {
      featureMethods: fixtures.pluginMethods,
      methodResponses: {
        ...fixtures.pluginMethodResponses(),
        "plugins.list": fixtures.inventory([{ ...plugin, enabled: false, state: "disabled" }]),
      },
    });
    await page.goto(`${fixtures.server.baseUrl}settings/plugins/calendar-plus#lifecycle`);
    const row = page.locator(".plugin-catalog-detail");
    const button = (name: string, within = row) =>
      within.getByRole("button", { name, exact: true });
    const toggle = row.getByRole("switch", { name: "Calendar Plus", exact: true });
    const setEnabled = "plugins.setEnabled";
    const enableParams = { pluginId: "calendar-plus", enabled: true };
    const runtime = { operationId: "enable-calendar", generation: 2, pluginIds: ["calendar-plus"] };
    await row.waitFor({ state: "visible" });
    expect(await toggle.isChecked()).toBe(false);
    const connects = (await gateway.getRequests("connect")).length;
    await gateway.deferNext(setEnabled);
    await toggle.click();
    expect((await gateway.waitForRequest(setEnabled)).params).toEqual(enableParams);
    await gateway.rejectDeferred(setEnabled, {
      code: "INVALID_REQUEST",
      message: "Changed capabilities need review",
      details: buildCapabilityConsentErrorDetails({ pluginId: "calendar-plus", reviewToken }),
    });
    const consent = page.locator('[data-plugin-consent="enable"]');
    const accept = button("Enable Calendar Plus", consent);
    await accept.waitFor({ state: "visible" });
    await expect.poll(() => accept.isEnabled()).toBe(true);
    expect(await consent.textContent()).toContain("Modify prompts");
    expect(await consent.textContent()).toContain("Only allow this for plugins you trust.");
    expect(await consent.textContent()).toContain("Allowed (default)");
    if (process.env.OPENCLAW_UPDATE_E2E_SCREENSHOTS === "1") {
      const dir = createControlUiE2eArtifactDir("prompt-permission-consent");
      for (const width of [1440, 393]) {
        const frame = await takeControlUiScreenshotFrame(page, consent, [accept], {
          animations: "disabled",
          viewport: { width, height: 1000 },
        });
        writeFileSync(path.join(dir, `consent-${width}.png`), frame.png);
      }
      await page.setViewportSize({ width: 1440, height: 1000 });
    }
    await gateway.deferNext(setEnabled);
    await accept.click();
    const retry = await gateway.waitForRequest(setEnabled, { after: 1 });
    expect(retry.params).toEqual({
      ...enableParams,
      acknowledgeCapabilities: { reviewToken },
    });
    await gateway.setMethodResponse("plugins.list", fixtures.inventory([plugin], 2));
    await gateway.setMethodResponse("plugins.uiDescriptors", {
      ...fixtures.enabledWorkboardCapabilities(),
      generation: 2,
      controlUiTabs: [],
    });
    await gateway.emitGatewayEvent("plugins.changed", { generation: 2 });
    await gateway.resolveDeferred(setEnabled, {
      ok: true,
      plugin,
      restartRequired: false,
      runtime,
    });
    await expect.poll(() => toggle.isChecked()).toBe(true);
    expect(await row.locator('.plugins-row-message[role="status"]').count()).toBe(0);
    const { mobileViewport } = fixtures;
    await page.setViewportSize(mobileViewport);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - innerWidth,
        ),
      )
      .toBeLessThanOrEqual(1);
    for (const control of [toggle, button("Uninstall Calendar Plus")]) {
      await control.waitFor({ state: "visible" });
      // A resize can replace the control after a separate visibility check.
      await expect
        .poll(async () => {
          const box = await control.boundingBox();
          return box !== null && box.x >= 0 && box.x + box.width <= mobileViewport.width;
        })
        .toBe(true);
    }
    const loadError = `SyntaxError in /synthetic/${"a".repeat(160)}/helper.ts:1:30\nGateway generation 2: replacement not applied.`;
    await gateway.deferNext(setEnabled);
    await toggle.click();
    await gateway.waitForRequest(setEnabled, { after: 2 });
    await gateway.rejectDeferred(setEnabled, {
      code: "UNAVAILABLE",
      message: loadError,
      details: {
        runtime: {
          ...runtime,
          operationId: "disable-rejected",
          phase: "prepare",
          committed: false,
        },
      },
    });
    const failure = page.locator('.plugins-row-message[role="alert"]');
    await failure.getByText(`${loadError}\nRuntime phase: prepare.`, { exact: true }).waitFor();
    await expect.poll(() => toggle.isChecked()).toBe(true);
    expect(
      await failure.evaluate((element) => element.scrollWidth - element.clientWidth),
    ).toBeLessThanOrEqual(1);
    const failureBounds = await failure.boundingBox();
    expect(failureBounds!.x + failureBounds!.width).toBeLessThanOrEqual(mobileViewport.width);
    await gateway.setMethodResponse("plugins.list", fixtures.inventory([], 3));
    await button("Uninstall Calendar Plus").click();
    const confirmation = page.locator("openclaw-modal-dialog");
    await confirmation.waitFor();
    expect(await confirmation.textContent()).toContain("all of its entries");
    expect(await gateway.getRequests("plugins.uninstall")).toHaveLength(0);
    await button("Cancel", confirmation).click();
    await confirmation.waitFor({ state: "detached" });
    expect(await gateway.getRequests("plugins.uninstall")).toHaveLength(0);
    await button("Uninstall Calendar Plus").click();
    await button("Remove", confirmation).click();
    await row.waitFor({ state: "detached" });
    await expect.poll(() => new URL(page.url()).pathname).toBe("/settings/plugins");
    expect(await page.locator('[data-plugin-id="calendar-plus"]').count()).toBe(0);
    expect((await gateway.waitForRequest("plugins.uninstall")).params).toEqual({
      pluginId: "calendar-plus",
    });
    expect(await gateway.getRequests(setEnabled)).toHaveLength(3);
    expect(await gateway.getRequests("plugins.install")).toHaveLength(0);
    expect(await gateway.getRequests("connect")).toHaveLength(connects);
    expect(await gateway.getRequests("gateway.restart.request")).toHaveLength(0);
  });
});
