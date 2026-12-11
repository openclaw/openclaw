import { expect } from "playwright/test";
import { it } from "vitest";
import type { PluginsInspectResult } from "../lib/plugins/index.ts";
import { installMockGateway, reconnectMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { openPicker, pickerValue, selectPickerValue } from "../test-helpers/select-picker-e2e.ts";
import {
  configProof,
  configSchema,
  configSnapshot,
  createConfigSuite,
  objectSchema,
} from "./config-composer-fixtures.test-support.ts";
import { requestRaw } from "./model-providers.test-support.ts";
import { inspection } from "./plugins-settings-admin.test-support.ts";

const suite = createConfigSuite("Control UI plugin model-reference mocked Gateway E2E");

const proof = configProof("plugins-model-reference");

const pluginId = "demo-router";
const demoRouter = {
  id: pluginId,
  name: "Demo Router",
  packageName: "@openclaw/demo-router",
  description: "Demonstrates model-reference settings.",
  version: "0.1.0",
  kind: ["productivity"],
  origin: "global",
  installed: true,
  enabled: true,
  state: "enabled",
  removable: true,
};

const demoRouterInspection: PluginsInspectResult = {
  ok: true,
  reviewToken: "a".repeat(64),
  plugin: {
    id: demoRouter.id,
    name: demoRouter.name,
    origin: demoRouter.origin,
    installed: true,
    enabled: true,
  },
  declared: { ...inspection.declared, tools: [] },
  components: {
    ...inspection.components,
    mapped: [],
    skills: [],
    mcpServers: [],
  },
  grants: {
    hooks: {
      allowPromptInjection: { effective: true },
      allowConversationAccess: { effective: false },
    },
  },
};

const catalogModels = [
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
  { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic" },
  { id: "gpt-5.5", name: "GPT-5.5", provider: "openai" },
  { id: "gpt-5.5-mini", name: "GPT-5.5 Mini", provider: "openai" },
];

const savedConfig = {
  plugins: {
    entries: {
      [pluginId]: {
        enabled: true,
        config: {
          base: { provider: "anthropic", model: "claude-sonnet-4-6" },
          fast: { provider: "anthropic", model: "claude-haiku-4-5" },
        },
      },
    },
  },
};

const modelReferenceObject = (description?: string) => ({
  type: "object",
  additionalProperties: false,
  required: ["provider", "model"],
  properties: {
    provider: { type: "string", minLength: 1, maxLength: 64, pattern: "^[a-z0-9][a-z0-9_-]*$" },
    model: {
      type: "string",
      minLength: 1,
      maxLength: 160,
      pattern: "^[A-Za-z0-9][A-Za-z0-9._:/-]*$",
    },
  },
  ...(description ? { description } : {}),
});

const schemaResponse = configSchema(
  objectSchema("", {
    plugins: objectSchema("", {
      entries: objectSchema("", {
        [pluginId]: objectSchema("", {
          enabled: { type: "boolean", title: "Enabled" },
          config: objectSchema("Configuration", {
            base: {
              ...modelReferenceObject(),
              default: savedConfig.plugins.entries[pluginId].config.base,
            },
            fast: modelReferenceObject("Must use the same provider as base and a different model."),
          }),
        }),
      }),
    }),
  }),
  {
    [`plugins.entries.${pluginId}.config.base`]: { presentation: "model-reference" },
    [`plugins.entries.${pluginId}.config.fast`]: { presentation: "model-reference" },
  },
);

type SavedPair = { provider: string; model: string };

const savedPairsOf = (write: unknown): { base: SavedPair; fast: SavedPair } => {
  const raw = requestRaw(write as Parameters<typeof requestRaw>[0]) as {
    plugins: { entries: Record<string, { config: { base: SavedPair; fast: SavedPair } }> };
  };
  const config = raw.plugins.entries[pluginId]?.config;
  if (!config) {
    throw new Error(`Expected ${pluginId} config in mutation`);
  }
  return config;
};

suite.define(() => {
  it("edits both rows through one picker per pair and writes exact catalog pairs", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        operatorScopes: ["operator.read", "operator.admin"],
        methodResponses: {
          "plugins.list": { plugins: [demoRouter], diagnostics: [], mutationAllowed: true },
          "plugins.inspect": demoRouterInspection,
          "config.get": configSnapshot(savedConfig, "config-hash-1"),
          "config.schema": schemaResponse,
          "models.list": { models: catalogModels },
        },
      });
      const response = await page.goto(
        `${suite.server.baseUrl}settings/plugins/${pluginId}?view=settings`,
      );
      expect(response?.status()).toBe(200);

      const editor = page.locator(".plugin-editor");
      await editor.waitFor();
      await proof.capture(page, "01-plugin-settings.png", true);

      const baseRow = page.locator(`.plugin-editor__row[data-setting="base"]`);
      const fastRow = page.locator(`.plugin-editor__row[data-setting="fast"]`);
      await baseRow.waitFor({ timeout: 10_000 });
      await fastRow.waitFor({ timeout: 10_000 });
      await proof.capture(baseRow, "02-base-row.png");
      await proof.capture(fastRow, "03-fast-row.png");

      const basePicker = baseRow.locator("openclaw-select-picker");
      const fastPicker = fastRow.locator("openclaw-select-picker");
      await expect(basePicker).toBeVisible();
      await expect(fastPicker).toBeVisible();

      await selectPickerValue(basePicker, "openai/gpt-5.5");
      const baseWrite = await gateway.waitForRequest("config.set");
      expect(savedPairsOf(baseWrite)).toEqual({
        base: { provider: "openai", model: "gpt-5.5" },
        fast: { provider: "anthropic", model: "claude-haiku-4-5" },
      });

      const writesBeforeFast = (await gateway.getRequests("config.set")).length;
      await selectPickerValue(fastPicker, "openai/gpt-5.5-mini");
      const fastWrite = await gateway.waitForRequest("config.set", { after: writesBeforeFast });
      expect(savedPairsOf(fastWrite)).toEqual({
        base: { provider: "openai", model: "gpt-5.5" },
        fast: { provider: "openai", model: "gpt-5.5-mini" },
      });

      expect(await gateway.getRequests("config.set")).toHaveLength(2);

      await page.reload();
      await editor.waitFor();
      await expect.poll(() => pickerValue(basePicker)).toBe("openai/gpt-5.5");
      await expect.poll(() => pickerValue(fastPicker)).toBe("openai/gpt-5.5-mini");
      await proof.capture(page, "04-plugin-settings-after-reload.png", true);
    });
  });
  it("shows inherited values, recovers a failed catalog, and refreshes after reconnect", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          operatorScopes: ["operator.read", "operator.admin"],
          methodResponses: {
            "plugins.list": { plugins: [demoRouter], diagnostics: [], mutationAllowed: true },
            "plugins.inspect": demoRouterInspection,
            "config.get": configSnapshot(
              {
                plugins: {
                  entries: {
                    [pluginId]: {
                      enabled: true,
                      config: {
                        fast: savedConfig.plugins.entries[pluginId].config.fast,
                      },
                    },
                  },
                },
              },
              "config-hash-1",
            ),
            "config.schema": schemaResponse,
            "models.list": {
              __mockError: { code: "UNAVAILABLE", message: "Synthetic catalog failure" },
            },
          },
        });
        await page.goto(`${suite.server.baseUrl}settings/plugins/${pluginId}?view=settings`);
        const base = page.locator('.plugin-editor__row[data-setting="base"]');
        const fast = page.locator('.plugin-editor__row[data-setting="fast"]');
        const basePicker = base.locator("openclaw-select-picker");
        const fastPicker = fast.locator("openclaw-select-picker");
        const unavailable = base.getByRole("alert").getByText("Models unavailable");
        await expect(unavailable).toBeVisible();
        await proof.capture(page, "05-catalog-unavailable.png", true);
        await expect(basePicker.locator(".picker-select__trigger")).toHaveAccessibleName(/Base/);
        await expect(fastPicker.locator(".picker-select__trigger")).toHaveAccessibleName(/Fast/);
        expect(await pickerValue(basePicker)).toBe("anthropic/claude-sonnet-4-6");
        expect(await gateway.getRequests("config.set")).toHaveLength(0);

        await gateway.setMethodResponse("models.list", { models: catalogModels });
        await base.getByRole("button", { name: "Retry" }).click();
        await expect(unavailable).toBeHidden();
        await openPicker(basePicker);
        await expect(basePicker.getByRole("option", { name: "GPT-5.5 Mini" })).toBeVisible();
        await basePicker.locator(".picker-select__trigger").click();

        await gateway.setMethodResponse("models.list", {
          models: [{ id: "after-reconnect", name: "New after reconnect", provider: "openai" }],
        });
        await reconnectMockGateway(page, gateway);
        await openPicker(basePicker);
        await expect(basePicker.getByRole("option", { name: "New after reconnect" })).toBeVisible();
        expect(await gateway.getRequests("config.set")).toHaveLength(0);
      },
    );
  });
});
