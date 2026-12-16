import { writeFileSync } from "node:fs";
import path from "node:path";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { Locator, Page } from "playwright";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import type { PluginDiscoveryDetailResult } from "../../lib/plugins/index.ts";
import { createControlUiE2eArtifactDir } from "../../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../../test-helpers/control-ui-e2e-screenshot.ts";
import {
  calendarInspection,
  calendarPlugin,
  captureScreenshot,
  describeControlUiE2e,
  installMockGateway,
  inventory,
  newContext,
  pluginMethodResponses,
  pluginMethods,
  server,
  setupPluginsE2e,
  teardownPluginsE2e,
} from "./plugins.e2e.test-support.ts";

function role(root: Page | Locator, kind: Parameters<Page["getByRole"]>[0], name: string) {
  return root.getByRole(kind, { name, exact: true });
}

const objectSchema = (properties: Record<string, unknown>) => ({ type: "object", properties });
const plugin = { ...calendarPlugin, catalogId: "ch_Y2FsZW5kYXI" };
const pluginEntries = (entry: unknown) => ({ plugins: { entries: { [plugin.id]: entry } } });
const parameter = (name: string, required: boolean, type: string, description: string) => ({
  name,
  required,
  type,
  description,
});

async function setup(
  methodResponses: Record<string, unknown>,
  featureMethods = pluginMethods,
  operatorScopes?: string[],
) {
  const context = await newContext();
  onTestFinished(() => context.close());
  const page = await context.newPage();
  const gateway = await installMockGateway(page, {
    featureMethods,
    operatorScopes,
    methodResponses: { ...pluginMethodResponses(), ...methodResponses },
  });
  return { page, gateway };
}

describeControlUiE2e("Plugin overview", () => {
  beforeAll(setupPluginsE2e);
  afterAll(teardownPluginsE2e);

  it("shows the official publisher for an installed bundled plugin", async () => {
    const bundled = {
      ...calendarPlugin,
      id: "huggingface",
      name: "Hugging Face",
      description: "Run models through Hugging Face Inference Providers.",
      packageName: "@openclaw/huggingface-provider",
      version: "2026.11.3",
      catalogId: "local_aHVnZ2luZ2ZhY2U",
      origin: "bundled" as const,
      removable: false,
    };
    const catalog: PluginDiscoveryDetailResult = {
      plugin: {
        id: bundled.catalogId,
        catalog: { name: bundled.name, official: true, categories: ["models"] },
        local: {
          present: true,
          installed: true,
          enabled: true,
          state: "enabled",
          pluginId: bundled.id,
          action: "manage",
        },
      },
      detail: {
        origin: "local",
        author: { handle: "openclaw", displayName: "OpenClaw", official: true },
        topics: [],
        configuration: [],
        mcpServers: [],
        skills: [],
        versions: [],
      },
    };
    const context = await newContext();
    onTestFinished(() => context.close());
    const page = await context.newPage();
    const gateway = await installMockGateway(
      page,
      {
        featureMethods: pluginMethods,
        methodResponses: {
          ...pluginMethodResponses(),
          "plugins.list": inventory([bundled]),
          "plugins.inspect": {
            ...calendarInspection,
            plugin: bundled,
            source: { kind: "npm", packageName: bundled.packageName },
            declared: { ...calendarInspection.declared, tools: [] },
            overview: {
              readme: "# Hugging Face\n\nUse hosted models through Inference Providers.",
            },
          },
        },
      },
      {
        requestHandlers: {
          "plugins.catalog.get": (params) =>
            asNullableRecord(params)?.version
              ? {
                  __mockError: {
                    code: "INVALID_REQUEST",
                    message: "Local plugin details do not select releases.",
                  },
                }
              : catalog,
        },
      },
    );
    await page.goto(server.baseUrl + "plugins/" + bundled.catalogId);
    await page.getByRole("switch", { name: "Hugging Face", checked: true, exact: true }).waitFor();
    await gateway.waitForRequest("plugins.catalog.get");
    await page.locator(".plugin-metadata__loading").waitFor({ state: "hidden" });
    await captureScreenshot(page, "bundled-publisher.png", "viewport");
    expect(await role(page, "link", "@openclaw").count()).toBe(1);
    expect(
      await page.locator(".plugin-catalog-detail__publisher .plugin-official-badge").count(),
    ).toBe(1);
    expect((await gateway.getRequests("plugins.catalog.get"))[0]?.params).toEqual({
      id: bundled.catalogId,
    });
  });

  it("keeps failed plugin actions visible above capabilities on desktop and mobile", async () => {
    const message =
      "Another plugin or config operation is already running; retry when it completes.";
    const disabled = { ...calendarPlugin, enabled: false, state: "disabled" as const };
    const { page, gateway } = await setup({
      "plugins.list": inventory([disabled]),
      "plugins.inspect": { ...calendarInspection, plugin: disabled },
      "plugins.setEnabled": { __mockError: { code: "UNAVAILABLE", message } },
    });
    await page.goto(server.baseUrl + "settings/plugins/calendar-plus");
    await page.getByRole("switch", { name: "Calendar Plus", checked: false, exact: true }).click();
    await gateway.waitForRequest("plugins.setEnabled");
    const detail = page.locator(".plugin-catalog-detail");
    const alert = detail.getByRole("alert").filter({ hasText: message });
    await alert.getByText(message, { exact: true }).waitFor();
    await expect
      .poll(() => page.getByRole("switch", { name: "Calendar Plus", exact: true }).isChecked())
      .toBe(false);
    const artifactDir =
      process.env.OPENCLAW_UPDATE_E2E_SCREENSHOTS === "1"
        ? createControlUiE2eArtifactDir("plugin-action-alert")
        : undefined;
    for (const width of [1440, 393]) {
      await page.setViewportSize({ width, height: 1000 });
      if (artifactDir) {
        const frame = await takeControlUiScreenshotFrame(
          page,
          page.locator(".plugin-catalog-detail"),
          [alert],
          { animations: "disabled" },
        );
        writeFileSync(path.join(artifactDir, `alert-${width}.png`), frame.png);
      }
      await expect
        .poll(() => alert.evaluate((element) => element.scrollWidth <= element.clientWidth))
        .toBe(true);
      const [notice, panel] = await Promise.all([
        alert.boundingBox(),
        detail.locator(".plugin-catalog-detail__panel").boundingBox(),
      ]);
      expect(notice).not.toBeNull();
      expect(panel).not.toBeNull();
      expect(notice!.y + notice!.height).toBeLessThanOrEqual(panel!.y);
    }
    expect((await gateway.getRequests("plugins.setEnabled"))[0]?.params).toEqual({
      pluginId: "calendar-plus",
      enabled: true,
    });
  });

  it.each(["fresh", "refresh"] as const)(
    "initializes direct catalog Settings on %s entry with editable fields and permissions",
    async (entry) => {
      const config = pluginEntries({
        enabled: true,
        config: { timeZone: "Europe/Paris" },
        hooks: { allowPromptModification: false },
      });
      const { page, gateway } = await setup(
        {
          "plugins.list": inventory([plugin]),
          "plugins.inspect": { ...calendarInspection, plugin },
          "plugins.catalog.get": {
            __mockError: { code: "UNAVAILABLE", message: "Optional catalog unavailable" },
          },
          "config.get": {
            config,
            raw: JSON.stringify(config),
            hash: "calendar-config",
            appliedConfigHash: "calendar-config",
            valid: true,
            issues: [],
          },
          "config.schema": {
            schema: objectSchema({
              plugins: objectSchema({
                entries: objectSchema({
                  [plugin.id]: objectSchema({
                    config: objectSchema({ timeZone: { type: "string", title: "Time zone" } }),
                    hooks: {
                      ...objectSchema({
                        allowPromptModification: { type: "boolean", title: "Allow prompt changes" },
                      }),
                      additionalProperties: false,
                    },
                  }),
                }),
              }),
            }),
            uiHints: {},
            version: "calendar-schema",
            generatedAt: "2026-09-15T00:00:00Z",
          },
        },
        [...pluginMethods, "config.get", "config.schema", "config.set"],
        ["operator.read", "operator.admin"],
      );
      const overviewUrl = `${server.baseUrl}plugins/${plugin.catalogId}`;
      if (entry === "refresh") {
        await page.goto(overviewUrl);
        await role(page.locator(".plugin-catalog-detail__actions"), "link", "Settings").click();
        await role(page, "textbox", "Time zone").waitFor();
        await page.reload();
      } else {
        await page.goto(`${overviewUrl}?view=settings`);
      }
      await role(page.locator(".plugin-editor"), "searchbox", "Search settings").waitFor();
      await role(page, "heading", "Permissions").waitFor();
      await captureScreenshot(page, `direct-settings-${entry}.png`, "viewport");
      const timeZone = role(page, "textbox", "Time zone");
      await timeZone.waitFor();
      expect(await timeZone.inputValue()).toBe("Europe/Paris");
      expect(await timeZone.isEnabled()).toBe(true);
      const permission = role(page, "checkbox", "Modify prompts");
      expect(await permission.isEnabled()).toBe(true);
      expect(await gateway.getRequests("config.set")).toEqual([]);
      if (process.env.OPENCLAW_UPDATE_E2E_SCREENSHOTS === "1" && entry === "fresh") {
        const dir = createControlUiE2eArtifactDir("prompt-permission-settings");
        for (const width of [1440, 393]) {
          const frame = await takeControlUiScreenshotFrame(
            page,
            page.locator(".plugin-editor"),
            [permission],
            {
              animations: "disabled",
              viewport: { width, height: 1000 },
              scrollTo: permission,
            },
          );
          writeFileSync(path.join(dir, `settings-${width}.png`), frame.png);
        }
        await page.setViewportSize({ width: 1440, height: 1000 });
      }
      const inspections = (await gateway.getRequests("plugins.inspect")).length;
      await gateway.deferNext("plugins.inspect");
      await permission.press("Space");
      await expect.poll(() => permission.isChecked()).toBe(true);
      await expect.poll(async () => (await gateway.getRequests("config.set")).length).toBe(1);
      await gateway.waitForRequest("plugins.inspect", { after: inspections });
      const grantWrite = (await gateway.getRequests("config.set"))[0]!.params as { raw: string };
      expect(JSON.parse(grantWrite.raw).plugins.entries[plugin.id].hooks).toEqual({
        allowPromptModification: true,
      });
      expect(await permission.isVisible()).toBe(true);
      await captureScreenshot(page, `direct-settings-${entry}-refresh.png`, "viewport");
      await gateway.resolveDeferred("plugins.inspect");
      expect(await permission.isChecked()).toBe(true);
      await page.reload();
      await role(page, "textbox", "Time zone").waitFor();
      await expect.poll(() => permission.isChecked()).toBe(true);
      const permissionRow = page.locator('[data-setting="hooks.allowPromptModification"]');
      await permissionRow.hover();
      await role(permissionRow, "button", "Actions for Modify prompts").click();
      const resetInspections = (await gateway.getRequests("plugins.inspect")).length;
      await role(permissionRow, "menuitem", "Reset value").click();
      await expect.poll(async () => (await gateway.getRequests("config.set")).length).toBe(1);
      await gateway.waitForRequest("plugins.inspect", { after: resetInspections });
      const writes = await gateway.getRequests("config.set");
      const saved = JSON.parse((writes.at(-1)!.params as { raw: string }).raw);
      const savedEntry = saved.plugins.entries[plugin.id];
      expect([savedEntry.hooks, savedEntry.config]).toEqual([{}, { timeZone: "Europe/Paris" }]);
      await page.reload();
      await permission.waitFor();
      await expect.poll(() => permission.isChecked()).toBe(true);
      expect(
        await permissionRow
          .getByRole("menuitem", { name: "Reset value", exact: true, includeHidden: true })
          .getAttribute("disabled"),
      ).not.toBeNull();
      await captureScreenshot(page, `direct-settings-${entry}-permissions.png`, "viewport");
      // The detail's Settings action opens Settings; an existing inline link still renders.
      expect(new URL(page.url())).toMatchObject(
        entry === "refresh"
          ? { pathname: `/settings/plugins/${plugin.id}`, search: "?view=settings&from=plugins" }
          : { pathname: `/plugins/${plugin.catalogId}`, search: "?view=settings" },
      );
    },
  );

  it("explains a single-server integration instead of repeating setup instructions when enabled", async () => {
    const summary = "Find, create, and update Linear issues, projects, and comments.";
    const setupText = "Enable this plugin and connect your account in OpenClaw.";
    const linear = {
      ...calendarPlugin,
      id: "linear",
      catalogId: "ch_bGluZWFy",
      name: "Linear",
      packageName: "@openclaw/linear",
      description: summary,
    };
    const catalog: PluginDiscoveryDetailResult = {
      plugin: {
        id: "ch_bGluZWFy",
        catalog: {
          name: "Linear",
          summary,
          family: "bundle-plugin",
          official: true,
          categories: ["productivity"],
        },
        local: {
          present: true,
          installed: true,
          enabled: true,
          state: "enabled",
          pluginId: "linear",
          action: "manage",
        },
      },
      detail: {
        origin: "clawhub",
        packageName: "@openclaw/linear",
        author: { handle: "openclaw", displayName: "OpenClaw", official: true },
        topics: [],
        configuration: [],
        skills: [],
        versions: [],
        mcpServers: ["linear"],
        mcpServerDetails: [
          {
            name: "linear",
            url: "https://mcp.linear.app/mcp",
            transport: "streamable-http",
            auth: "oauth",
            setup: setupText,
          },
        ],
      },
    };
    const { page } = await setup({
      "plugins.list": inventory([linear]),
      "plugins.catalog.get": catalog,
      "plugins.inspect": {
        ...calendarInspection,
        plugin: { ...calendarInspection.plugin, id: "linear", name: "Linear" },
        catalog,
        declared: { ...calendarInspection.declared, tools: [], mcpServers: ["linear"] },
        components: {
          mapped: [],
          skills: [],
          mcpServers: ["linear"],
          commands: [],
          hooks: [],
          lspServers: [],
          unavailable: { capabilities: [], mcpServers: [], lspServers: [] },
        },
      },
    });
    await page.goto(server.baseUrl + "plugins/ch_bGluZWFy");
    const disable = page.getByRole("switch", { name: "Linear", checked: true, exact: true });
    await disable.waitFor();
    expect(await page.locator(".plugin-capabilities details").count()).toBe(0);
    expect(await page.locator(".plugin-capabilities").textContent()).not.toContain("OAuth");
    const row = role(page.locator(".plugin-capabilities"), "button", "linear");
    await row.focus();
    await page.keyboard.press("Enter");
    const details = role(page, "dialog", "linear");
    await details.getByText("OAuth", { exact: true }).waitFor();
    if (process.env.OPENCLAW_UPDATE_E2E_SCREENSHOTS === "1") {
      const artifactDir = createControlUiE2eArtifactDir("linear-mcp");
      const frame = await takeControlUiScreenshotFrame(page, details, [details], {
        animations: "disabled",
      });
      writeFileSync(path.join(artifactDir, "linear-mcp.png"), frame.png);
    }
    expect(await details.locator("dt").allTextContents()).toEqual([
      "Endpoint",
      "Transport",
      "Authentication",
      "What this server does",
    ]);
    expect(await details.locator("dd").allTextContents()).toEqual([
      "https://mcp.linear.app/mcp",
      "streamable-http",
      "OAuth",
      summary,
    ]);
    expect(await details.textContent()).not.toContain(setupText);
    expect(await details.textContent()).not.toContain("MCP server");
    expect(await details.locator("header [aria-hidden='true'] svg").innerHTML()).toBe(
      await row.locator(".plugin-capability__icon svg").innerHTML(),
    );
    expect(await details.evaluate((dialog) => dialog.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Escape");
    await details.waitFor({ state: "detached" });
    expect(await row.evaluate((element) => element === document.activeElement)).toBe(true);
    await disable.waitFor();
  });

  it("keeps catalog identity while presenting installed controls, complete content, and a contained metadata rail", async () => {
    const description = `${"Search previous calendar entries.\n\n".repeat(120)}TOOL_DESCRIPTION_TAIL`;
    const catalog: PluginDiscoveryDetailResult = {
      plugin: {
        id: "ch_Y2FsZW5kYXI",
        catalog: {
          name: calendarPlugin.name,
          official: false,
          categories: ["tools"],
          downloads: 404,
        },
        local: {
          present: true,
          installed: true,
          enabled: true,
          state: "enabled",
          pluginId: calendarPlugin.id,
          action: "manage",
        },
      },
      detail: {
        origin: "clawhub",
        packageName: "@acme/calendar",
        author: { handle: "acme", displayName: "Acme", official: true },
        topics: [],
        readme: `# Calendar guide\n\n${"A complete guide to calendar search.\n\n".repeat(80)}README_TAIL\n\n[Calendar guide link](https://example.com/calendar/guide)`,
        repositoryUrl: "git+https://github.com/Acme/calendar.git",
        documentationUrl: "https://example.com/calendar/docs",
        configuration: [],
        mcpServers: [],
        skills: [],
        versions: [],
        security: {
          status: "clean",
          verdict: "review",
          auditUrl: "https://clawhub.ai/acme/plugins/calendar/security-audit?version=1.0",
        },
      },
    };
    const { page } = await setup(
      {
        "plugins.list": inventory([plugin]),
        "plugins.catalog.get": catalog,
        "plugins.inspect": {
          ...calendarInspection,
          catalog,
          components: {
            ...calendarInspection.components,
            skills: ["Calendar planning"],
            mcpServers: ["calendar-mcp"],
            commands: ["calendar-command"],
            hooks: ["calendar-hook"],
            lspServers: ["calendar-lsp"],
          },
        },
        "tools.catalog": {
          agentId: "main",
          profiles: [],
          groups: [
            {
              id: "plugin:calendar-plus",
              label: "Calendar",
              source: "plugin",
              pluginId: calendarPlugin.id,
              tools: [
                {
                  id: "calendar_search",
                  label: "Calendar search",
                  description: "Search previous entries.",
                  fullDescription: description,
                  parameters: [
                    parameter("query", true, "string", "Calendar search text."),
                    parameter("limit", false, "integer", "Maximum number of results."),
                  ],
                  source: "plugin",
                  pluginId: calendarPlugin.id,
                  defaultProfiles: [],
                },
              ],
            },
          ],
        },
      },
      [...pluginMethods, "tools.catalog"],
    );
    await page.goto(`${server.baseUrl}plugins/ch_Y2FsZW5kYXI`);
    await page.getByRole("switch", { name: "Calendar Plus", checked: true, exact: true }).waitFor();
    const content = (selector: string) => page.locator(selector).textContent();
    expect(new URL(page.url()).pathname).toBe("/plugins/ch_Y2FsZW5kYXI");
    expect(await page.locator(".plugin-catalog-detail [role=tablist]").count()).toBe(0);
    expect(await role(page, "link", "@acme").getAttribute("href")).toBe("https://clawhub.ai/acme");
    expect(await page.locator(".plugin-catalog-detail__security .is-filled").count()).toBe(2);
    expect(await content(".plugin-metadata__repository")).toContain("Acme/calendar");
    expect(await content(".plugin-catalog-detail__readme")).toContain("README_TAIL");
    const readmeLink = role(page, "link", "Calendar guide link");
    await role(page, "button", "Show more").waitFor();
    await readmeLink.focus();
    await expect
      .poll(() =>
        readmeLink.evaluate((link) => {
          const preview = link.closest(".plugin-catalog-detail__readme-body")!;
          return (
            getComputedStyle(preview).maskImage === "none" &&
            link.getBoundingClientRect().bottom <= preview.getBoundingClientRect().bottom
          );
        }),
      )
      .toBe(true);

    expect(await page.locator(".plugin-capabilities h2").allTextContents()).toEqual([
      "Skills",
      "Tools",
      "MCP server",
    ]);
    const skills = page.locator(".plugin-skills-section");
    expect(await skills.textContent()).toContain("Calendar planning");
    expect(await skills.textContent()).not.toMatch(/ClawHub|Version/);
    await page.getByRole("button", { name: /Calendar search/ }).click();
    const dialog = page.getByRole("dialog", { name: "Calendar search", exact: true });
    await dialog.getByText("calendar_search", { exact: true }).waitFor();
    const preview = page.locator(".plugin-tool-preview");
    const inputs = page.locator(".plugin-tool-preview__parameters");
    expect(await preview.locator("p").textContent()).toBe(description);
    for (const [selector, expected] of [
      ["dt code", ["query", "limit"]],
      ["dt span", ["Required", "string", "Optional", "integer"]],
      ["dd", ["Calendar search text.", "Maximum number of results."]],
    ] as const) {
      expect(await inputs.locator(selector).allTextContents()).toEqual(expected);
    }
    await captureScreenshot(page, "overview-tool.png", "viewport");
    await page.setViewportSize({ width: 393, height: 852 });
    const modalBounds = await preview.boundingBox();
    expect(modalBounds!.height).toBeLessThanOrEqual(804);
    await captureScreenshot(page, "overview-tool-mobile.png", "viewport");
    const body = page.locator(".plugin-tool-preview__body");
    // Inputs lead, so a long description never pushes them out of the first view.
    expect(
      await body.evaluate(
        (element) =>
          element.scrollTop === 0 &&
          element.querySelector(".plugin-tool-preview__parameters")!.getBoundingClientRect()
            .bottom <= element.getBoundingClientRect().bottom,
      ),
    ).toBe(true);
    await body.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    expect(
      await body.evaluate((element) => {
        const paragraph = element.querySelector("p");
        if (!paragraph) {
          return false;
        }
        return (
          element.scrollTop > 0 &&
          paragraph.textContent?.endsWith("TOOL_DESCRIPTION_TAIL") &&
          paragraph.getBoundingClientRect().bottom <= element.getBoundingClientRect().bottom + 1
        );
      }),
    ).toBe(true);
    await captureScreenshot(page, "overview-tool-mobile-tail.png", "viewport");
    await role(page, "button", "Close").click();
    for (const width of [1440, 900, 393]) {
      await page.setViewportSize({ width, height: 1000 });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
      ).toBeLessThanOrEqual(1);
      await captureScreenshot(page, `overview-${width}.png`);
    }
    await role(page.locator(".plugin-catalog-detail__actions"), "link", "Settings").click();
    await expect.poll(() => new URL(page.url()).searchParams.get("view")).toBe("settings");
    // Settings stay in Settings, which returns to the Plugins workspace.
    expect(new URL(page.url()).pathname).toBe("/settings/plugins/calendar-plus");
    expect(new URL(page.url()).searchParams.get("from")).toBe("plugins");
  });
});
