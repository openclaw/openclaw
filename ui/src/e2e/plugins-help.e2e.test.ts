import path from "node:path";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { config, configMocks, pluginResponses } from "./plugins-settings-admin.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Plugin Ask OpenClaw integration" });
const captureUiProof = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";
const featureMethods = [
  "config.get",
  "config.schema",
  "config.set",
  "plugins.list",
  "plugins.inspect",
  "plugins.catalog.get",
  "sessions.create",
];

suite.define(() => {
  it.each([390, 1440])(
    "keeps credentials in a rejected URL edit out of Ask and Send at %s pixels",
    async (width) => {
      await suite.withPage({ viewport: { width, height: 1000 } }, async ({ page }) => {
        const savedConfig = structuredClone(config);
        Object.assign(savedConfig.plugins.entries.workboard.config, {
          baseUrl: "https://example.invalid/",
        });
        const schema = structuredClone(configMocks["config.schema"]);
        Object.assign(
          schema.schema.properties.plugins.properties.entries.properties.workboard.properties.config
            .properties,
          { baseUrl: { type: "string", title: "Base URL" } },
        );
        const gateway = await installMockGateway(page, {
          featureMethods,
          methodResponses: {
            ...pluginResponses(),
            "config.get": {
              ...configMocks["config.get"],
              config: savedConfig,
              raw: JSON.stringify(savedConfig),
            },
            "config.schema": schema,
          },
          operatorScopes: ["operator.read", "operator.write", "operator.admin"],
        });
        await page.goto(`${suite.server.baseUrl}settings/plugins/workboard?view=settings`);
        const row = page.locator('[data-setting="baseUrl"]');
        const input = row.getByRole("textbox");
        const editedUrl =
          "https://fixture-user:fixture-password@example.invalid/?token=fixture-token";
        await input.fill(editedUrl);
        await gateway.deferNext("config.set");
        await input.press("Tab");
        const save = await gateway.waitForRequest("config.set");
        expect(asRecord(save.params).raw).toContain(editedUrl);
        await gateway.rejectDeferred("config.set", {
          code: "INVALID_REQUEST",
          message: "Fixture URL write rejected",
        });
        await page
          .locator("openclaw-settings-save-indicator")
          .getByRole("status")
          .filter({ hasText: "Fixture URL write rejected" })
          .waitFor();
        expect(await input.inputValue()).toBe(editedUrl);

        await row.getByRole("button", { name: "Actions for Base URL", exact: true }).click();
        await row.getByRole("menuitem", { name: "Ask OpenClaw", exact: true }).click();
        const created = await gateway.waitForRequest("sessions.create");
        const question = String(asRecord(created.params).message);
        expect(question).toContain("Explain Base URL");
        expect(question).toContain("plugins.entries.workboard.config.baseUrl");
        expect(question).toContain("Current value: <redacted>");
        expect(JSON.stringify(created.params)).not.toContain("fixture-password");
        expect(JSON.stringify(created.params)).not.toContain("fixture-token");
        await expect.poll(() => new URL(page.url()).pathname).toMatch(/^\/chat\//u);
        if (captureUiProof) {
          await page.screenshot({ path: path.join(suite.artifactDir, `url-help-${width}.png`) });
        }
        expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
        expect(await gateway.getRequests("config.set")).toHaveLength(1);
      });
    },
  );
});
