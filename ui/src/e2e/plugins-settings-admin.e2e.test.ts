import { writeFile } from "node:fs/promises";
import path from "node:path";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { beforeEach, expect, it } from "vitest";
import { applyMergePatch } from "../../../src/config/merge-patch.ts";
import { loadPluginManifest, PLUGIN_MANIFEST_FILENAME } from "../../../src/plugins/manifest.ts";
import { resolveBundledPluginPublicModulePath } from "../../../src/test-utils/bundled-plugin-public-surface.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway, waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
import { createSettingsPageOptions } from "./config-composer-fixtures.test-support.ts";
import {
  createControlUiE2eSuite,
  createControlUiE2eContextOptions,
} from "./control-ui-e2e-suite.test-support.ts";
import {
  workboard,
  brokenPlugin,
  inventory,
  inspection,
  config,
  configMocks,
  pluginResponses,
  pluginMethods,
} from "./plugins-settings-admin.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI plugin settings administration mocked Gateway E2E",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) =>
    `Playwright Chromium is not available at ${executablePath}. Run \`pnpm --dir ui exec playwright install --with-deps chromium\`, or set OPENCLAW_UI_E2E_ALLOW_MISSING_CHROMIUM=1 only when intentionally skipping this lane.`,
});

const captureUiProof = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";
let proofDir: string;
beforeEach(() => {
  if (captureUiProof) {
    proofDir = createControlUiE2eArtifactDir("plugin-settings-admin");
  }
});

async function openWorkboard(page: Parameters<typeof waitForControlUiRoute>[0], baseUrl: string) {
  const response = await page.goto(`${baseUrl}settings/plugins`);
  expect(response?.status()).toBe(200);
  await waitForControlUiRoute(page, {
    pathname: "/settings/plugins",
    routeId: "plugin-settings",
  });

  await page.getByRole("heading", { level: 1, name: "Plugins", exact: true }).waitFor();
  await page.getByRole("tab", { name: "Installed", exact: true }).waitFor();
  await page.getByRole("tab", { name: "Advanced", exact: true }).waitFor();
  const search = page.getByRole("searchbox", { name: "Search installed plugins", exact: true });
  await search.waitFor();
  const inventoryGeometry = await page.evaluate(() => {
    const surface = document.querySelector<HTMLElement>(".settings-page.oc-app-surface");
    const title = document.querySelector<HTMLElement>(".content-header--settings h1.page-title");
    const tabs = surface?.querySelector<HTMLElement>(".plugins-settings-tabs.oc-segmented");
    const searchField = surface?.querySelector<HTMLElement>(".plugins-settings-search");
    const section = surface?.querySelector<HTMLElement>("#plugin-settings-panel .settings-group");
    if (!surface || !title || !tabs || !searchField || !section) {
      return null;
    }
    const surfaceRect = surface.getBoundingClientRect();
    const titleRect = title.getBoundingClientRect();
    const tabsRect = tabs.getBoundingClientRect();
    const searchRect = searchField.getBoundingClientRect();
    const sectionRect = section.getBoundingClientRect();
    return {
      titleLeft: titleRect.left,
      searchLeft: searchRect.left,
      sectionLeft: sectionRect.left,
      surfaceWidth: surfaceRect.width,
      tabsWidth: tabsRect.width,
      tabsToSearch: searchRect.top - tabsRect.bottom,
      searchToSection: sectionRect.top - searchRect.bottom,
    };
  });
  expect(inventoryGeometry).not.toBeNull();
  expect(inventoryGeometry?.tabsWidth ?? Infinity).toBeLessThan(
    (inventoryGeometry?.surfaceWidth ?? 0) / 2,
  );
  expect(
    Math.abs((inventoryGeometry?.titleLeft ?? 0) - (inventoryGeometry?.searchLeft ?? 0)),
  ).toBeLessThanOrEqual(1);
  expect(
    Math.abs((inventoryGeometry?.searchLeft ?? 0) - (inventoryGeometry?.sectionLeft ?? 0)),
  ).toBeLessThanOrEqual(1);
  expect(inventoryGeometry?.tabsToSearch ?? 0).toBeGreaterThan(0);
  expect(inventoryGeometry?.searchToSection ?? 0).toBeGreaterThan(0);
  expect(
    Math.abs(
      (inventoryGeometry?.tabsToSearch ?? Infinity) -
        (inventoryGeometry?.searchToSection ?? -Infinity),
    ),
  ).toBeLessThanOrEqual(1);
  expect(
    await page
      .locator("#plugin-settings-panel article[data-plugin-id]")
      .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-plugin-id"))),
  ).toEqual(["calendar", "workboard"]);
  await search.fill("calendar");
  await page.locator('[data-plugin-id="calendar"]').waitFor();
  await expect.poll(() => page.locator('[data-plugin-id="workboard"]').count()).toBe(0);
  await search.clear();

  const workboardRow = page.locator('[data-plugin-id="workboard"]');
  await workboardRow.waitFor();
  const workboardLink = workboardRow.getByRole("link", { name: /Workboard/iu });
  expect(await workboardLink.getAttribute("href")).toBe("/settings/plugins/workboard");
  const enabledStatus = workboardRow.locator('[data-plugin-state="enabled"]');
  expect(await enabledStatus.count()).toBe(1);
  expect(await enabledStatus.getAttribute("title")).toBe("Enabled");
  expect(await workboardRow.getByRole("switch").count()).toBe(0);
  await page.locator(".settings-page.oc-app-surface").waitFor();
  if (captureUiProof) {
    await page.screenshot({
      animations: "disabled",
      fullPage: true,
      path: path.join(proofDir, "01-installed-inventory.png"),
    });
  }
  await workboardLink.click();
  await waitForControlUiRoute(page, {
    pathname: "/settings/plugins/workboard",
    routeId: "plugin-settings",
  });
}

suite.define(() => {
  it("keeps plugin actions within a narrow phone and retains sign-in artwork", async () => {
    await suite.withPage(createSettingsPageOptions(), async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 720 });
      const linear = { ...workboard, id: "linear", name: "Linear", hasIcon: true };
      await page.route("**/__openclaw__/plugin-icon/linear", (route) =>
        route.fulfill({
          contentType: "image/svg+xml",
          body: '<svg fill="#FFFFFF" role="img" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><title>Linear</title><path d="M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z"/></svg>',
        }),
      );
      const gateway = await installMockGateway(page, {
        featureMethods: [
          ...pluginMethods,
          "openclaw.chat",
          "mcp.authLogin",
          "wizard.next",
          "wizard.cancel",
        ],
        operatorScopes: ["operator.admin"],
        methodResponses: {
          ...pluginResponses(),
          "plugins.list": { ...inventory, plugins: [linear] },
          "plugins.inspect": {
            ...inspection,
            plugin: linear,
            catalog: undefined,
            mcpAuth: [{ serverName: "linear-mcp", state: "requires-authorization" }],
          },
          "mcp.authLogin": { done: false, status: "running" },
          "wizard.next": {
            done: false,
            status: "running",
            step: {
              id: "authorize",
              type: "progress",
              executor: "gateway",
              externalUrl: "https://example.test/linear/authorize",
            },
          },
          "wizard.cancel": { status: "cancelled" },
        },
      });
      await page.goto(`${suite.server.baseUrl}settings/plugins/linear`);
      const heroIcon = page.locator(".plugin-catalog-detail__hero .plugins-icon");
      await expect
        .poll(() => heroIcon.evaluate((image: HTMLImageElement) => image.naturalWidth))
        .toBeGreaterThan(0);
      const iconUrl = await heroIcon.getAttribute("src");
      const actions = page.locator(".plugin-catalog-detail__actions");
      await actions
        .getByRole("button", { name: "Ask OpenClaw", exact: true })
        .waitFor({ timeout: 3000 });
      await actions.getByRole("button", { name: "Sign in to linear-mcp", exact: true }).waitFor();
      expect(await actions.getByRole("switch", { name: "Linear" }).count()).toBe(0);
      if (captureUiProof) {
        await page.screenshot({
          animations: "disabled",
          path: path.join(proofDir, "plugin-actions-phone.png"),
        });
      }
      expect(
        await actions.evaluate((header) =>
          Math.max(
            ...Array.from(
              header.querySelectorAll("button, a, [role=switch]"),
              (control) => control.getBoundingClientRect().right,
            ),
          ),
        ),
      ).toBeLessThanOrEqual(320);

      await page
        .getByRole("button", { name: "Sign in to linear-mcp", exact: true })
        .first()
        .click();
      const dialog = page.locator(".model-setup-wizard--sign-in");
      await dialog.getByRole("heading", { name: "Continue in your browser" }).waitFor();
      if (captureUiProof) {
        await page.screenshot({
          animations: "disabled",
          path: path.join(proofDir, "plugin-oauth-icon.png"),
        });
      }
      expect(
        await dialog.locator(".wizard-sign-in__badge img").getAttribute("src", { timeout: 1000 }),
      ).toBe(iconUrl);
      expect((await gateway.getRequests("mcp.authLogin"))[0]?.params).toMatchObject({
        serverName: "linear-mcp",
      });
      await dialog.getByRole("button", { name: "Cancel sign-in", exact: true }).click();
    });
  });

  it("hands plugin sign-in to one browser tab without flashing a generic wizard", async () => {
    await suite.withPage(createSettingsPageOptions(), async ({ page, context }) => {
      await page.setViewportSize({ width: 400, height: 820 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      const authorize = "https://example.test/workboard/authorize";
      await context.route(authorize, (route) =>
        route.fulfill({ contentType: "text/html", body: "<h1>Authorize Workboard</h1>" }),
      );
      const gateway = await installMockGateway(page, {
        featureMethods: [...pluginMethods, "mcp.authLogin", "wizard.next", "wizard.cancel"],
        methodResponses: {
          ...pluginResponses(),
          "plugins.inspect": {
            ...inspection,
            mcpAuth: [{ serverName: "workboard", state: "requires-authorization" }],
          },
          "mcp.authLogin": { done: false, status: "running" },
          "wizard.next": {
            done: false,
            status: "running",
            step: {
              id: "authorize",
              type: "progress",
              executor: "gateway",
              externalUrl: authorize,
            },
          },
          "wizard.cancel": { status: "cancelled" },
        },
      });
      await page.goto(`${suite.server.baseUrl}settings/plugins/workboard`);
      await gateway.setMethodDelay("wizard.next", "forever");
      await page.getByRole("button", { name: "Sign in to workboard", exact: true }).first().click();
      await expect.poll(async () => (await gateway.getRequests("wizard.next")).length).toBe(1);
      const dialog = page.locator("openclaw-modal-dialog dialog");
      await dialog.getByRole("heading", { name: "Continue in your browser" }).waitFor();
      expect(await dialog.getByRole("link").count()).toBe(0);
      const copy = dialog.getByRole("button", { name: "Copy sign-in link" });
      expect(await copy.isDisabled()).toBe(true);
      const bounds = () => dialog.boundingBox();
      const pending = await bounds();
      if (captureUiProof) {
        await page.screenshot({ path: path.join(proofDir, "oauth-pending.png") });
      }
      await gateway.setMethodDelay("wizard.next", null);
      await dialog.getByRole("link", { name: "Reopen browser tab" }).waitFor();
      expect(await copy.isEnabled()).toBe(true);
      await expect
        .poll(() =>
          context
            .pages()
            .map((tab) => tab.url())
            .filter((url) => url === authorize),
        )
        .toHaveLength(1);
      if (captureUiProof) {
        await page.screenshot({ path: path.join(proofDir, "oauth-ready.png") });
      }
      expect(await bounds()).toEqual(pending);
      await dialog.getByRole("button", { name: "Cancel sign-in" }).click();
    });
  });

  it("explains MCP sign-in failures and starts a fresh attempt after Close", async () => {
    await suite.withPage(createSettingsPageOptions(), async ({ page, context }) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      const beforeMessage =
        "Sign-in did not finish. Check the plugin settings, then select Connect to try again.";
      const afterMessage =
        "OpenClaw could not verify the sign-in provider. Close this dialog, review the connection settings, and try again.";
      const gateway = await installMockGateway(page, {
        featureMethods: [...pluginMethods, "mcp.authLogin", "wizard.next", "wizard.cancel"],
        methodResponses: {
          ...pluginResponses(),
          "plugins.inspect": {
            ...inspection,
            mcpAuth: [{ serverName: "workboard", state: "requires-authorization" }],
          },
          "mcp.authLogin": { done: false, status: "running" },
          "wizard.next": { done: true, status: "error", error: beforeMessage },
          "wizard.cancel": { status: "cancelled" },
        },
      });
      await page.goto(`${suite.server.baseUrl}settings/plugins/workboard`);
      const signIn = page
        .getByRole("button", { name: "Sign in to workboard", exact: true })
        .first();
      await signIn.click();
      const dialog = page.locator("openclaw-modal-dialog dialog").filter({
        has: page.locator(".model-setup-wizard__error"),
      });
      const error = dialog.locator(".model-setup-wizard__error-text");
      await expect.poll(() => error.textContent()).toBe(beforeMessage);
      if (captureUiProof) {
        const frame = await takeControlUiScreenshotFrame(page, dialog, [error], {
          animations: "disabled",
          elements: [dialog],
        });
        await writeFile(path.join(proofDir, "mcp-error-before.png"), frame.elements[0]!.png);
      }
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      await expect.poll(() => dialog.count()).toBe(0);
      await gateway.setMethodResponse("wizard.next", {
        done: true,
        status: "error",
        error: afterMessage,
      });
      await signIn.click();
      await expect.poll(() => error.textContent()).toBe(afterMessage);
      expect(await dialog.textContent()).not.toContain("Connected");
      if (captureUiProof) {
        const frame = await takeControlUiScreenshotFrame(page, dialog, [error], {
          animations: "disabled",
          elements: [dialog],
        });
        await writeFile(path.join(proofDir, "mcp-error-after.png"), frame.elements[0]!.png);
      }
      await dialog.getByRole("button", { name: "Copy", exact: true }).click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(afterMessage);
      const attempts = await gateway.getRequests("mcp.authLogin");
      expect(attempts).toHaveLength(2);
      const [first, second] = attempts.map((attempt) => asRecord(attempt.params));
      expect(first?.serverName).toBe("workboard");
      expect(second?.serverName).toBe("workboard");
      expect(second?.sessionId).not.toBe(first?.sessionId);
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      await expect.poll(() => dialog.count()).toBe(0);
      expect(await signIn.isEnabled()).toBe(true);
    });
  });

  it.each<{
    pluginId: string;
    name: string;
    section: string;
    label: string;
    referenceLabel: string;
    readOnly: boolean;
    pluginConfig: Record<string, Record<string, unknown>>;
  }>([
    ...[false, true].map((readOnly) => ({
      pluginId: "brave",
      name: "Brave",
      section: "webSearch",
      label: "Brave search API key",
      referenceLabel: "Brave search base URL",
      readOnly,
      pluginConfig: {
        webSearch: {
          baseUrl: { source: "env", provider: "default", id: "BRAVE_PROXY_URL" },
          mode: "web",
        },
      },
    })),
    {
      pluginId: "firecrawl",
      name: "Firecrawl",
      section: "webFetch",
      label: "Firecrawl fetch API key",
      referenceLabel: "Firecrawl search API key",
      readOnly: false,
      pluginConfig: {
        webSearch: { apiKey: { source: "env", provider: "default", id: "FIRECRAWL_API_KEY" } },
        webFetch: { onlyMainContent: true, timeoutSeconds: 20 },
      },
    },
  ])(
    "edits $name string/object credentials and preserves settings (readOnly=$readOnly)",
    async ({ pluginId, name, section, label, referenceLabel, readOnly, pluginConfig }) => {
      const manifestResult = loadPluginManifest(
        path.dirname(
          resolveBundledPluginPublicModulePath({
            pluginId,
            artifactBasename: PLUGIN_MANIFEST_FILENAME,
          }),
        ),
      );
      if (!manifestResult.ok) {
        throw new Error(manifestResult.error);
      }
      const { manifest } = manifestResult;
      const uiHints = manifest.uiHints;
      if (!uiHints) {
        throw new Error(`Expected credential UI hints for ${pluginId}`);
      }
      await suite.withPage(createSettingsPageOptions(), async ({ page }) => {
        const credentialConfig = {
          ...config,
          plugins: {
            ...config.plugins,
            entries: {
              ...config.plugins.entries,
              [manifest.id]: { enabled: true, config: pluginConfig },
            },
          },
        };
        let persistedConfig: Record<string, unknown> = structuredClone(credentialConfig);
        let currentHash = configMocks["config.get"].hash;
        const configReads: Record<string, unknown>[] = [];
        const gateway = await installMockGateway(
          page,
          {
            featureMethods: pluginMethods,
            operatorScopes: readOnly ? ["operator.read"] : ["operator.read", "operator.admin"],
            methodResponses: {
              ...pluginResponses(),
              "plugins.list": {
                ...inventory,
                plugins: [
                  {
                    ...workboard,
                    id: manifest.id,
                    name,
                    packageName: `@openclaw/${manifest.id}`,
                    description: `${name} web tools.`,
                    origin: "bundled",
                  },
                ],
              },
              "plugins.inspect": {
                ...inspection,
                catalog: undefined,
                components: undefined,
                source: { kind: "npm", packageName: `@openclaw/${manifest.id}` },
                plugin: { ...inspection.plugin, id: manifest.id, name, origin: "bundled" },
              },
              "config.get": {
                ...configMocks["config.get"],
                config: credentialConfig,
                raw: JSON.stringify(credentialConfig),
              },
              "config.schema": {
                ...configMocks["config.schema"],
                schema: {
                  type: "object",
                  properties: {
                    plugins: {
                      type: "object",
                      properties: {
                        entries: {
                          type: "object",
                          properties: {
                            [manifest.id]: {
                              type: "object",
                              properties: { config: manifest.configSchema },
                            },
                          },
                        },
                      },
                    },
                  },
                },
                uiHints: Object.fromEntries(
                  Object.entries(uiHints).map(([key, hint]) => [
                    `plugins.entries.${manifest.id}.config.${key}`,
                    hint,
                  ]),
                ),
              },
            },
          },
          {
            requestHandlers: {
              "config.get": () => {
                const snapshot = structuredClone(persistedConfig);
                configReads.push(snapshot);
                return {
                  ...configMocks["config.get"],
                  config: snapshot,
                  raw: JSON.stringify(snapshot),
                  hash: currentHash,
                  configRevisionHash: currentHash,
                };
              },
              "config.patch": (params) => {
                const request = asRecord(params);
                if (request.baseHash !== currentHash) {
                  return {
                    __mockError: { code: "INVALID_REQUEST", message: "Config hash changed" },
                  };
                }
                const patch: unknown = JSON.parse(String(request.raw));
                if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
                  throw new Error("Expected a config object patch");
                }
                persistedConfig = asRecord(
                  applyMergePatch(persistedConfig, patch, { mergeObjectArraysById: true }),
                );
                currentHash += "-saved";
                return { ok: true, config: structuredClone(persistedConfig), hash: currentHash };
              },
            },
          },
        );
        await page.goto(`${suite.server.baseUrl}settings/plugins/${manifest.id}#configuration`);
        if (readOnly) {
          await page
            .getByText("These settings require Gateway admin access. Ask an admin for help.")
            .waitFor();
          expect(await page.locator(".plugin-editor").count()).toBe(0);
          expect(await gateway.getRequests("config.set")).toHaveLength(0);
          expect(await gateway.getRequests("config.patch")).toHaveLength(0);
          return;
        }
        await page
          .locator(".plugin-editor")
          .getByRole("searchbox", { name: "Search settings", exact: true })
          .waitFor();
        const apiKey = page.locator("input").and(page.getByLabel(new RegExp(`${label}$`, "u")));
        await apiKey.waitFor();
        if (captureUiProof) {
          await page.screenshot({
            animations: "disabled",
            path: path.join(proofDir, "credential-inputs.png"),
          });
        }
        expect(await apiKey.count()).toBe(1);
        expect(await apiKey.getAttribute("type")).toBe("password");
        const reference = page
          .locator("input")
          .and(page.getByLabel(new RegExp(`${referenceLabel}$`, "u")));
        expect(await reference.inputValue()).toBe("");
        expect(await reference.getAttribute("readonly")).not.toBeNull();
        expect(await reference.getAttribute("placeholder")).not.toContain("Raw");
        expect(await apiKey.isDisabled()).toBe(false);
        await apiKey.pressSequentially("synthetic-credential", { delay: 30 });
        expect(await apiKey.inputValue()).toBe("synthetic-credential");
        expect(await apiKey.getAttribute("type")).toBe("password");
        await page.getByRole("searchbox", { name: "Search settings", exact: true }).last().focus();
        expect(await gateway.getRequests("config.set")).toHaveLength(0);
        expect(await gateway.getRequests("config.patch")).toHaveLength(0);
        const fieldLabel = await apiKey.getAttribute("aria-label");
        await page.getByRole("button", { name: `Save: ${fieldLabel}`, exact: true }).click();
        const save = asRecord((await gateway.waitForRequest("config.patch")).params);
        expect(save.baseHash).toBe(configMocks["config.get"].hash);
        expect(JSON.parse(String(save.raw))).toEqual({
          plugins: {
            entries: {
              [manifest.id]: { config: { [section]: { apiKey: "synthetic-credential" } } },
            },
          },
        });
        const expectedConfig = {
          ...credentialConfig,
          plugins: {
            ...credentialConfig.plugins,
            entries: {
              ...credentialConfig.plugins.entries,
              [manifest.id]: {
                enabled: true,
                config: {
                  ...pluginConfig,
                  [section]: { ...pluginConfig[section], apiKey: "synthetic-credential" },
                },
              },
            },
          },
        };
        await page.getByRole("button", { name: "Apply changes", exact: true }).waitFor();
        expect(persistedConfig).toEqual(expectedConfig);
        expect(await gateway.getRequests("config.set")).toHaveLength(0);
        expect(await gateway.getRequests("config.patch")).toHaveLength(1);
        const readsBeforeReload = configReads.length;
        await page.reload();
        await gateway.waitForRequest("config.get");
        await expect.poll(() => configReads.length).toBeGreaterThan(readsBeforeReload);
        await expect.poll(() => apiKey.inputValue()).toBe("synthetic-credential");
        expect(configReads.at(-1)).toEqual(expectedConfig);
        expect(await reference.inputValue()).toBe("");
        expect(await reference.getAttribute("readonly")).not.toBeNull();
        if (captureUiProof) {
          await page.screenshot({
            animations: "disabled",
            path: path.join(proofDir, "credential-reloaded.png"),
          });
        }
      });
    },
  );

  it("drills from searchable inventory into overview and same-URL Settings", async () => {
    await suite.withPage(createSettingsPageOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: pluginMethods,
        methodResponses: pluginResponses(),
        operatorScopes: ["operator.read", "operator.admin"],
      });

      await openWorkboard(page, suite.server.baseUrl);
      await page.getByRole("heading", { level: 1, name: "Workboard", exact: true }).waitFor();
      await page
        .locator(".plugin-catalog-detail__actions")
        .getByRole("link", { name: "Settings", exact: true })
        .waitFor();
      const overviewSummary = page
        .getByRole("paragraph")
        .and(page.getByText("Plan and track agent-owned work.", { exact: true }));
      await overviewSummary.waitFor();
      expect(await page.getByRole("link", { name: "View on ClawHub", exact: true }).count()).toBe(
        0,
      );
      const securityAudit = page.getByRole("link", { name: /Security audit/iu });
      expect(await securityAudit.getAttribute("href")).toBe(
        "https://clawhub.ai/openclaw/plugins/workboard/security-audit",
      );
      await page.getByText("Clean", { exact: true }).waitFor();
      expect(await page.getByRole("tab").count()).toBe(0);
      await page
        .locator(".plugin-catalog-detail__actions")
        .getByRole("link", { name: "Settings", exact: true })
        .click();
      await page.getByRole("searchbox", { name: "Search settings", exact: true }).last().waitFor();
      expect(await gateway.getRequests("plugins.inspect")).toHaveLength(1);

      await page.getByRole("checkbox", { name: "Modify prompts", exact: true }).waitFor();
      await page
        .getByRole("checkbox", { name: "Read conversation context", exact: true })
        .waitFor();
      await overviewSummary.waitFor({ state: "hidden" });
      expect(await page.getByText("workboard_list", { exact: true }).count()).toBe(0);

      await page.getByRole("link", { name: "Workboard", exact: true }).click();
      await page.getByRole("heading", { level: 1, name: "Workboard", exact: true }).waitFor();
      await overviewSummary.waitFor();
      await page.getByText("workboard_list", { exact: true }).waitFor();
      await page.getByText("1.2.3", { exact: true }).first().waitFor();
      if (captureUiProof) {
        await page.screenshot({
          animations: "disabled",
          fullPage: true,
          path: path.join(proofDir, "02-plugin-detail.png"),
        });
      }
      await page.reload();
      await waitForControlUiRoute(page, {
        pathname: "/settings/plugins/workboard",
        routeId: "plugin-settings",
      });
      await page.getByRole("heading", { level: 1, name: "Workboard", exact: true }).waitFor();
      await page.locator(".plugins-settings-breadcrumb__parent").click();
      await waitForControlUiRoute(page, {
        pathname: "/settings/plugins",
        routeId: "plugin-settings",
      });
    });
  });

  it("clears the installed plugin search on the first Escape and leaves it on the second", async () => {
    await suite.withPage(createSettingsPageOptions(), async ({ page }) => {
      await installMockGateway(page, {
        featureMethods: pluginMethods,
        methodResponses: pluginResponses(),
        operatorScopes: ["operator.read", "operator.admin"],
      });
      await page.goto(`${suite.server.baseUrl}settings/plugins`);
      const search = page.getByRole("searchbox", { name: "Search installed plugins", exact: true });
      const focused = () => search.evaluate((input) => input === document.activeElement);
      await search.fill("Workboard");

      await search.press("Escape");
      expect(await search.inputValue()).toBe("");
      expect(await focused()).toBe(true);

      await search.press("Escape");
      expect(await focused()).toBe(false);
      expect(new URL(page.url()).pathname).toBe("/settings/plugins");
    });
  });

  it("shows the diagnostic and next step for an errored installed plugin", async () => {
    await suite.withPage(
      { colorScheme: "dark", ...createControlUiE2eContextOptions() },
      async ({ page }) => {
        await installMockGateway(page, {
          featureMethods: pluginMethods,
          methodResponses: {
            ...pluginResponses(),
            "plugins.list": { ...inventory, plugins: [brokenPlugin] },
            "plugins.inspect": {
              ...inspection,
              plugin: {
                ...inspection.plugin,
                id: brokenPlugin.id,
                name: brokenPlugin.name,
                enabled: false,
              },
            },
          },
          operatorScopes: ["operator.read", "operator.admin"],
        });

        const response = await page.goto(`${suite.server.baseUrl}settings/plugins/broken-plugin`);
        expect(response?.status()).toBe(200);
        await waitForControlUiRoute(page, {
          pathname: "/settings/plugins/broken-plugin",
          routeId: "plugin-settings",
        });

        await page.getByRole("heading", { level: 1, name: "Broken plugin", exact: true }).waitFor();
        await page
          .getByRole("alert")
          .filter({
            hasText: "Dependency check failed. Reinstall the plugin and restart OpenClaw.",
          })
          .waitFor();
        expect(
          await page
            .locator(".plugin-catalog-detail__actions")
            .getByRole("link", { name: "Settings", exact: true })
            .count(),
        ).toBe(1);
        expect(await page.getByRole("button", { name: "Reload", exact: true }).count()).toBe(0);
        expect(await page.getByText("This plugin has no configurable settings.").count()).toBe(0);
        expect(
          await page.getByRole("button", { name: "Reload Broken plugin", exact: true }).count(),
        ).toBe(0);
      },
    );
  });

  it("commits grouped plugin settings on blur and actions through the route", async () => {
    await suite.withPage(createSettingsPageOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: pluginMethods,
        methodResponses: pluginResponses(),
        operatorScopes: ["operator.read", "operator.admin"],
      });
      await openWorkboard(page, suite.server.baseUrl);

      const toggle = page.getByRole("switch", { name: "Workboard", checked: true, exact: true });
      const connections = (await gateway.getRequests("connect")).length;
      await gateway.deferNext("plugins.setEnabled");
      await toggle.click();
      await gateway.waitForRequest("plugins.setEnabled");
      const disabledConfig = structuredClone(config);
      disabledConfig.plugins.entries.workboard.enabled = false;
      await gateway.setMethodResponse("plugins.list", {
        ...inventory,
        plugins: inventory.plugins.map((plugin) =>
          plugin.id === workboard.id ? { ...plugin, enabled: false, state: "disabled" } : plugin,
        ),
      });
      await gateway.setMethodResponse("plugins.inspect", {
        ...inspection,
        plugin: { ...inspection.plugin, enabled: false },
      });
      await gateway.setMethodResponse("config.get", {
        ...configMocks["config.get"],
        config: disabledConfig,
        raw: JSON.stringify(disabledConfig),
        hash: "workboard-disabled",
        appliedConfigHash: "workboard-disabled",
      });
      await gateway.resolveDeferred("plugins.setEnabled");

      await page.getByRole("switch", { name: "Workboard", checked: false, exact: true }).waitFor();
      expect(await page.locator(".plugins-row-message.oc-banner-success").count()).toBe(0);
      expect(await gateway.getRequests("connect")).toHaveLength(connections);

      await page
        .locator(".plugin-catalog-detail__actions")
        .getByRole("link", { name: "Settings", exact: true })
        .click();
      const workspace = page.getByLabel("Workspace label", { exact: true });
      await workspace.waitFor();
      if (captureUiProof) {
        await page.screenshot({
          animations: "disabled",
          path: path.join(proofDir, "grouped-settings.png"),
        });
      }
      expect(
        await page.getByRole("heading", { name: "Workboard settings", exact: true }).count(),
      ).toBe(0);
      expect(await page.locator(".plugin-editor__section > h2").allTextContents()).toEqual([
        "Workspace",
        "Updates",
        "Permissions",
      ]);
      const geometry = await page.locator('[data-setting="workspaceLabel"]').evaluate((row) => {
        const copy = row.querySelector(".plugin-editor__copy")!.getBoundingClientRect();
        const control = row.querySelector(".plugin-editor__control")!.getBoundingClientRect();
        return {
          gap: control.left - copy.right,
          top: copy.top - control.top,
          menuTop:
            row.querySelector('button[aria-haspopup="menu"]')!.getBoundingClientRect().top -
            control.top,
        };
      });
      expect(geometry.gap).toBeGreaterThanOrEqual(35);
      expect(Math.abs(geometry.top)).toBeLessThanOrEqual(1);
      expect(Math.abs(geometry.menuTop)).toBeLessThanOrEqual(1);
      if (captureUiProof) {
        for (const viewport of [
          { width: 390, height: 844 },
          { width: 768, height: 1024 },
          { width: 1366, height: 768 },
        ]) {
          await page.setViewportSize(viewport);
          await page.screenshot({
            animations: "disabled",
            path: path.join(proofDir, `grouped-settings-${viewport.width}.png`),
          });
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          ).toBe(true);
        }
        await page.setViewportSize({ width: 1440, height: 1000 });
      }
      const catalogRequests = (await gateway.getRequests("plugins.list")).length;
      const workspaceInspections = (await gateway.getRequests("plugins.inspect")).length;
      await workspace.fill("Release planning");
      expect(await gateway.getRequests("config.patch")).toHaveLength(0);
      expect(await gateway.getRequests("config.set")).toHaveLength(0);
      await workspace.press("Tab");
      const save = await gateway.waitForRequest("config.set");
      expect(save.params).toMatchObject({ baseHash: "workboard-disabled" });
      const savedConfig = JSON.parse(
        String((save.params as { raw?: unknown }).raw),
      ) as typeof config;
      expect(savedConfig.plugins.entries.workboard.config).toMatchObject({
        refreshMinutes: 15,
        workspaceLabel: "Release planning",
      });
      await expect
        .poll(async () => (await gateway.getRequests("plugins.list")).length)
        .toBe(catalogRequests + 1);
      expect(
        await page.getByRole("button", { name: "Save configuration", exact: true }).count(),
      ).toBe(0);

      await gateway.waitForRequest("plugins.inspect", { after: workspaceInspections });
      const checkboxInspections = (await gateway.getRequests("plugins.inspect")).length;
      await page.locator('[data-setting="notifications"] .plugin-editor__title').click();
      const checkboxSave = await gateway.waitForRequest("config.set", { after: 1 });
      expect(JSON.parse(String(asRecord(checkboxSave.params).raw))).toMatchObject({
        plugins: {
          entries: {
            workboard: {
              config: {
                workspaceLabel: "Release planning",
                notifications: false,
                refreshMinutes: 15,
              },
            },
          },
        },
      });
      await gateway.waitForRequest("plugins.inspect", { after: checkboxInspections });
      const resetInspections = (await gateway.getRequests("plugins.inspect")).length;
      await page.getByRole("button", { name: "Actions for Workspace label", exact: true }).click();
      await page
        .locator('[data-setting="workspaceLabel"]')
        .getByRole("menuitem", { name: "Reset value", exact: true })
        .click();
      const resetSave = await gateway.waitForRequest("config.set", { after: 2 });
      const resetConfig = JSON.parse(String(asRecord(resetSave.params).raw));
      expect(resetConfig.plugins.entries.workboard.config).toEqual({
        refreshMinutes: 15,
        notifications: false,
      });
      await expect.poll(() => workspace.inputValue()).toBe("Planning");
      await gateway.waitForRequest("plugins.inspect", { after: resetInspections });
      const search = page
        .locator(".plugin-editor")
        .getByRole("searchbox", { name: "Search settings", exact: true });
      await search.fill("Allow prompt changes");
      await page.getByRole("heading", { name: "Permissions", exact: true }).waitFor();
      const permissionRow = page.locator('[data-setting="hooks.allowPromptModification"]');
      const permission = permissionRow.getByRole("checkbox");
      const inspections = (await gateway.getRequests("plugins.inspect")).length;
      await gateway.deferNext("plugins.inspect");
      await permissionRow.locator(".plugin-editor__title").click();
      const permissionSave = await gateway.waitForRequest("config.set", { after: 3 });
      await gateway.waitForRequest("plugins.inspect", { after: inspections });
      if (captureUiProof) {
        await page.screenshot({ path: path.join(proofDir, "permission-inspection-refresh.png") });
      }
      expect(await permission.isVisible()).toBe(true);
      expect(await permission.isChecked()).toBe(true);
      expect(await search.inputValue()).toBe("Allow prompt changes");
      await gateway.resolveDeferred("plugins.inspect");
      await expect.poll(() => permission.isVisible()).toBe(true);
      expect(await permission.isChecked()).toBe(true);
      expect(await search.inputValue()).toBe("Allow prompt changes");
      expect(JSON.parse(String(asRecord(permissionSave.params).raw))).toEqual({
        ...disabledConfig,
        plugins: {
          ...disabledConfig.plugins,
          entries: {
            workboard: {
              enabled: false,
              hooks: { allowPromptModification: true },
              config: { refreshMinutes: 15, notifications: false },
            },
          },
        },
      });
      await expect.poll(async () => (await gateway.getRequests("config.set")).length).toBe(4);
      expect(await page.locator("openclaw-settings-save-indicator").count()).toBe(1);
      await search.fill("");

      const uninstallCount = (await gateway.getRequests("plugins.uninstall")).length;
      await gateway.deferNext("plugins.uninstall");
      await page.getByRole("link", { name: "Workboard", exact: true }).click();
      await page.getByRole("button", { name: /(?:Remove|Uninstall) Workboard/iu }).click();
      await page.getByRole("dialog").waitFor();
      await page
        .locator("openclaw-modal-actions")
        .getByRole("button", { name: "Remove", exact: true })
        .click();
      await gateway.waitForRequest("plugins.uninstall", { after: uninstallCount });
      await gateway.setMethodResponse("plugins.list", {
        ...inventory,
        plugins: inventory.plugins.filter((plugin) => plugin.id !== workboard.id),
      });
      await gateway.resolveDeferred("plugins.uninstall");
      await waitForControlUiRoute(page, {
        pathname: "/settings/plugins",
        routeId: "plugin-settings",
      });
      await page.locator('[data-plugin-id="calendar"]').waitFor();
      expect(await page.locator('[data-plugin-id="workboard"]').count()).toBe(0);
      expect(await page.locator(".plugins-row-message").count()).toBe(0);
      expect(await gateway.getRequests("connect")).toHaveLength(connections);
      expect(await gateway.getRequests("gateway.restart.request")).toHaveLength(0);
    });
  });

  it("retains Settings opened with Enter while refreshed inspection finishes", async () => {
    await suite.withPage(createSettingsPageOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: pluginMethods,
        methodResponses: pluginResponses(),
        operatorScopes: ["operator.read", "operator.admin"],
      });
      await openWorkboard(page, suite.server.baseUrl);
      await page.getByRole("heading", { level: 1, name: "Workboard", exact: true }).waitFor();
      const inspections = (await gateway.getRequests("plugins.inspect")).length;
      await gateway.deferNext("plugins.inspect");
      await page.getByRole("switch", { name: "Workboard", checked: true, exact: true }).click();
      await gateway.waitForRequest("plugins.inspect", { after: inspections });

      const configuration = page
        .locator(".plugin-catalog-detail__actions")
        .getByRole("link", { name: "Settings", exact: true });
      await configuration.waitFor();
      await configuration.press("Enter");
      await gateway.resolveDeferred("plugins.inspect", inspection);
      await page
        .locator(".plugin-editor")
        .getByRole("searchbox", { name: "Search settings", exact: true })
        .waitFor();
      if (captureUiProof) {
        await page.screenshot({
          animations: "disabled",
          path: path.join(proofDir, "selected-tab-after-inspection.png"),
        });
      }

      await expect.poll(() => new URL(page.url()).searchParams.get("view")).toBe("settings");
      expect(await page.getByRole("tab").count()).toBe(0);
      await page.getByLabel("Workspace label", { exact: true }).waitFor();
    });
  });

  it("keeps global plugin policy in Advanced and exposes read-only details without mutations", async () => {
    await suite.withPage(createSettingsPageOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: pluginMethods,
        methodResponses: pluginResponses(),
        operatorScopes: ["operator.read"],
      });

      await page.goto(`${suite.server.baseUrl}settings/plugins`);
      await page.getByRole("tab", { name: "Advanced", exact: true }).click();
      const managed = page.getByText(
        "These settings require Gateway admin access. Ask an admin for help.",
        {
          exact: true,
        },
      );
      await managed.waitFor();
      expect(
        await page.locator(".settings-row__title").getByText("Plugin system enabled").count(),
      ).toBe(0);

      await page.getByRole("tab", { name: "Installed", exact: true }).click();
      await page.locator('[data-plugin-id="workboard"]').click();
      await waitForControlUiRoute(page, {
        pathname: "/settings/plugins/workboard",
        routeId: "plugin-settings",
      });
      expect(await page.locator(".callout.info").count()).toBe(0);
      expect(
        await page.getByRole("button", { name: "Save configuration", exact: true }).count(),
      ).toBe(0);
      await page.getByText("workboard_list", { exact: true }).waitFor();
      expect(await page.getByRole("switch", { name: "Allow workboard_list" }).count()).toBe(0);
      const toggle = page.getByRole("switch", { name: "Workboard", checked: true, exact: true });
      await page
        .locator(".plugin-catalog-detail__actions")
        .getByRole("link", { name: "Settings", exact: true })
        .click();
      await managed.waitFor();
      expect(await page.getByLabel("Workspace label", { exact: true }).count()).toBe(0);
      await page.getByRole("link", { name: "Workboard", exact: true }).click();
      const uninstall = page.getByRole("button", {
        name: /(?:Remove|Uninstall) Workboard/iu,
      });
      expect(await toggle.getAttribute("aria-disabled")).toBe("true");
      expect(await uninstall.getAttribute("aria-disabled")).toBe("true");
      await toggle.dispatchEvent("click");
      await uninstall.dispatchEvent("click");
      expect(await gateway.getRequests("config.set")).toHaveLength(0);
      expect(await gateway.getRequests("plugins.setEnabled")).toHaveLength(0);
      expect(await gateway.getRequests("plugins.uninstall")).toHaveLength(0);
    });
  });

  it("recovers catalog, configuration, and inspection failures in place", async () => {
    await suite.withPage(createSettingsPageOptions(), async ({ page }) => {
      const failure = (message: string) => ({
        __mockError: { code: "UNAVAILABLE", message },
      });
      const gateway = await installMockGateway(page, {
        featureMethods: pluginMethods,
        methodResponses: {
          ...configMocks,
          "config.get": failure("Configuration unavailable"),
          "plugins.inspect": {
            sequence: [failure("Inspection unavailable"), inspection],
          },
          "plugins.list": {
            sequence: [failure("Catalog unavailable"), inventory],
          },
        },
        operatorScopes: ["operator.read", "operator.admin"],
      });

      await page.goto(`${suite.server.baseUrl}settings/plugins`);
      await page.getByRole("alert").filter({ hasText: "Catalog unavailable" }).waitFor();
      const catalogRequests = (await gateway.getRequests("plugins.list")).length;
      await page.getByRole("button", { name: "Try again", exact: true }).click();
      await page.locator('[data-plugin-id="workboard"]').waitFor();
      expect(await gateway.getRequests("plugins.list")).toHaveLength(catalogRequests + 1);

      await gateway.setMethodResponse("plugins.list", failure("Catalog refresh unavailable"));
      const refreshedCatalogRequests = (await gateway.getRequests("plugins.list")).length;
      await gateway.setOnline(false);
      await gateway.setOnline(true);
      await expect
        .poll(async () => (await gateway.getRequests("plugins.list")).length)
        .toBeGreaterThan(refreshedCatalogRequests);
      await page.getByRole("alert").filter({ hasText: "Catalog refresh unavailable" }).waitFor();
      await page.locator('[data-plugin-id="workboard"]').waitFor();
      await gateway.setMethodResponse("plugins.list", inventory);

      await page.locator('[data-plugin-id="workboard"]').click();
      const inspectionError = page.getByRole("alert").filter({ hasText: "Inspection unavailable" });
      await inspectionError.waitFor();
      await inspectionError.getByRole("button", { name: "Try again", exact: true }).click();
      await expect.poll(async () => (await gateway.getRequests("plugins.inspect")).length).toBe(2);
      await page.getByRole("heading", { level: 1, name: "Workboard", exact: true }).waitFor();
      await page
        .locator(".plugin-catalog-detail__actions")
        .getByRole("link", { name: "Settings", exact: true })
        .click();
      await expect.poll(() => new URL(page.url()).searchParams.get("view")).toBe("settings");
      expect(
        await page.getByRole("checkbox", { name: "Modify prompts", exact: true }).count(),
      ).toBe(0);

      await page.getByRole("alert").filter({ hasText: "Configuration unavailable" }).waitFor();
      const configRequests = (await gateway.getRequests("config.get")).length;
      await gateway.setMethodResponse("config.get", configMocks["config.get"]);
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await page.getByLabel("Workspace label", { exact: true }).waitFor();
      await page.getByRole("checkbox", { name: "Modify prompts", exact: true }).waitFor();
      expect(await gateway.getRequests("config.get")).toHaveLength(configRequests + 1);
    });
  });
});
