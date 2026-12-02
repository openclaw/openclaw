import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { pathForPluginCatalogEntry } from "../../app-route-paths.ts";
import { createControlUiE2eArtifactDir } from "../../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../../test-helpers/control-ui-e2e-screenshot.ts";
import {
  calendarDiscoveryPlugin,
  calendarInspection,
  calendarPlugin,
  configSnapshot,
  describeControlUiE2e,
  initialInventory,
  inventory,
  pluginMethods,
  server,
  setupPluginPage,
  setupPluginsE2e,
  teardownPluginsE2e,
} from "./plugins.e2e.test-support.ts";

const packageName = "@superdesigndev/treg";
const catalogId = "ch_" + Buffer.from(packageName).toString("base64url");
const catalog = {
  ...calendarDiscoveryPlugin,
  id: catalogId,
  catalog: {
    name: "treg",
    author: "superdesigndev",
    summary: "Live data and generative models for your agent through treg’s hosted MCP service.",
    official: true,
    featured: true,
    categories: ["integrations"],
  },
};
const installed = {
  ...calendarPlugin,
  id: "treg",
  name: "treg",
  packageName,
  clawhubPackage: packageName,
  catalogId,
  description: catalog.catalog.summary,
  enabled: false,
  state: "error" as const,
};
const catalogDetail = {
  plugin: catalog,
  detail: {
    origin: "clawhub",
    packageName,
    author: { handle: "superdesigndev" },
    topics: [],
    configuration: [],
    mcpServers: [],
    skills: [],
    versions: [],
  },
};

describeControlUiE2e("catalog-backed plugin removal", () => {
  beforeAll(setupPluginsE2e);
  afterAll(teardownPluginsE2e);
  it("retires a saved install across page remounts when uninstalling from Settings", async () => {
    const { page, gateway } = await setupPluginPage(
      {
        "plugins.catalog.browse": { items: [catalog] },
        "plugins.catalog.get": catalogDetail,
        "plugins.inspect": {
          ...calendarInspection,
          plugin: installed,
          source: { kind: "clawhub", packageName },
          declared: { ...calendarInspection.declared, tools: [] },
        },
      },
      { featureMethods: [...pluginMethods, "skills.status"] },
    );
    await page.emulateMedia({ colorScheme: "dark" });
    const evidence =
      process.env.OPENCLAW_UPDATE_E2E_SCREENSHOTS === "1"
        ? createControlUiE2eArtifactDir("treg-uninstall")
        : undefined;
    const capture = async (name: string, surface: Locator, target: Locator) => {
      if (!evidence) {
        return;
      }
      const frame = await takeControlUiScreenshotFrame(page, surface, [target], {
        elements: [target],
        animations: "disabled",
      });
      await writeFile(path.join(evidence, `${name}.png`), frame.png);
      await writeFile(
        path.join(evidence, `${name}.json`),
        JSON.stringify(
          {
            bounds: frame.elements[0]!.bounds,
            viewport: page.viewportSize(),
            url: new URL(page.url()).pathname,
          },
          null,
          2,
        ),
      );
    };
    await page.goto(server.baseUrl + "plugins");
    const featured = page.locator('[data-catalog-section="featured"]');
    const card = featured.locator('[data-plugin-id="' + catalogId + '"]');
    await gateway.deferNext("plugins.install");
    await card.getByRole("button", { name: "Install treg", exact: true }).click();
    expect((await gateway.waitForRequest("plugins.install")).params).toEqual({
      source: "clawhub",
      packageName,
    });
    const connects = (await gateway.getRequests("connect")).length;
    // Leave the admitting page before the Gateway returns: its local row messages no longer own the receipt.
    await page
      .locator(".sidebar-customize")
      .getByRole("link", { name: "Skills", exact: true })
      .click();
    await page.waitForURL("**/skills");
    await page.getByRole("heading", { level: 1, name: "Skills", exact: true }).waitFor();
    await card.waitFor({ state: "detached" });
    await gateway.setMethodResponse(
      "plugins.list",
      inventory([...initialInventory.plugins, installed], 1),
    );
    await gateway.rejectDeferred("plugins.install", {
      code: "UNAVAILABLE",
      message:
        "Admitted plugin work did not settle during drain. The previous generation remains active.",
      details: {
        persistence: { operation: "install", pluginId: installed.id },
        runtime: {
          operationId: "treg-install",
          generation: 1,
          pluginIds: [installed.id],
          phase: "drain",
          committed: false,
        },
      },
    });
    await page.goBack();
    await page.getByRole("button", { name: "Plugin settings", exact: true }).click();
    await page.locator('.plugins-settings-row[data-plugin-id="treg"]').getByRole("link").click();
    await page.waitForURL("**/settings/plugins/treg");
    const actions = page.locator(".plugin-catalog-detail__actions");
    const uninstall = actions.getByRole("button", { name: "Uninstall treg", exact: true });
    await gateway.deferNext("plugins.uninstall");
    await uninstall.click();
    await page
      .locator("openclaw-modal-dialog")
      .getByRole("button", { name: "Remove", exact: true })
      .click();
    expect((await gateway.waitForRequest("plugins.uninstall")).params).toEqual({
      pluginId: installed.id,
    });
    await gateway.setMethodResponse("plugins.list", inventory(initialInventory.plugins, 2));
    await gateway.setMethodResponse("config.get", configSnapshot(false));
    await gateway.resolveDeferred("plugins.uninstall", {
      ok: true,
      pluginId: installed.id,
      removed: ["install record"],
      warnings: [],
    });
    await page.waitForURL((url) => url.pathname === pathForPluginCatalogEntry(catalogId));
    await page.getByRole("heading", { level: 1, exact: true, name: "treg" }).waitFor();
    const install = actions.getByRole("button", { name: "Install", exact: true });
    await expect.poll(() => install.isEnabled()).toBe(true);
    expect(await uninstall.count()).toBe(0);
    await capture("removal-destination", page.getByRole("main"), install);
    await page.goBack();
    await page.waitForURL("**/settings/plugins");
    await page.goBack();
    await page.waitForURL("**/plugins");
    const verifyCard = async (row: Locator, stage: string) => {
      await row.waitFor();
      const control = row.getByRole("button", { name: "Install treg", exact: true });
      await control.waitFor();
      expect(await control.isEnabled()).toBe(true);
      await control.hover();
      expect(await page.getByText("Installation saved", { exact: true }).count()).toBe(0);
      await capture(stage, row, control);
      await page.mouse.move(0, 0);
    };
    await verifyCard(card, "featured");
    await page.getByRole("searchbox", { name: "Search plugins" }).fill("treg");
    await gateway.waitForRequest("plugins.catalog.browse", { match: { query: "treg" } });
    const result = page.locator(
      '.plugin-catalog-grid--results [data-plugin-id="' + catalogId + '"]',
    );
    await verifyCard(result, "search");
    expect(await gateway.getRequests("plugins.install")).toHaveLength(1);
    expect(await gateway.getRequests("plugins.uninstall")).toHaveLength(1);
    expect(await gateway.getRequests("connect")).toHaveLength(connects);
    for (const method of [
      "plugins.setEnabled",
      "plugins.reload",
      "config.patch",
      "config.set",
      "gateway.restart.request",
    ]) {
      expect(await gateway.getRequests(method)).toHaveLength(0);
    }
  });
});
