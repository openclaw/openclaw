import { expect, it } from "vitest";
import { buildConfigSchemaCore } from "../../../src/config/schema.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { configSnapshot } from "./config-composer-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Settings initial config read Retry" });
const route = "settings/ai-agents?section=tools";
const snapshot = configSnapshot(
  { tools: { links: { enabled: false, maxLinks: 3 } } },
  "links-read",
);

async function openToolsWithReadRefusal(page: import("playwright").Page) {
  const gateway = await installMockGateway(page, {
    heldMethods: ["config.get"],
    methodResponses: { "config.get": snapshot, "config.schema": buildConfigSchemaCore() },
  });
  await page.goto(suite.server.baseUrl + route);
  await gateway.waitForRequest("config.get");
  await gateway.rejectDeferred("config.get", {
    code: "UNAVAILABLE",
    message: "Initial config read unavailable",
  });
  const retry = page.getByRole("alert").getByRole("button", { name: "Retry", exact: true });
  const tools = page.getByRole("tab", { name: "Tools", exact: true });
  await tools.focus();
  await page.keyboard.press("Tab");
  await expect.poll(() => retry.evaluate((button) => button === document.activeElement)).toBe(true);
  return { gateway, retry };
}

suite.define(() => {
  it("keeps focus in Tools across a held read, another refusal, and recovery", () =>
    suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const { gateway, retry } = await openToolsWithReadRefusal(page);
      const panel = page.getByRole("tabpanel", { name: "Tools", exact: true });
      await gateway.deferNext("config.get");
      await page.keyboard.press("Enter");
      await gateway.waitForRequest("config.get", { after: 1 });
      await panel.getByText("Loading…", { exact: true }).waitFor();
      await expect
        .poll(() => panel.evaluate((element) => element === document.activeElement))
        .toBe(true);
      await page.keyboard.press("Enter");
      expect(await gateway.getRequests("config.get")).toHaveLength(2);

      await gateway.rejectDeferred("config.get", {
        code: "UNAVAILABLE",
        message: "Config read still unavailable",
      });
      await page.getByRole("alert").filter({ hasText: "Config read still unavailable" }).waitFor();
      await expect
        .poll(() => retry.evaluate((button) => button === document.activeElement))
        .toBe(true);
      await gateway.deferNext("config.get");
      await page.keyboard.press("Enter");
      await gateway.waitForRequest("config.get", { after: 2 });
      await gateway.resolveDeferred("config.get", snapshot);
      const help = panel.getByRole("button", { name: "Help for Tools", exact: true });
      await help.waitFor();
      expect(await panel.evaluate((element) => element === document.activeElement)).toBe(true);
      await page.keyboard.press("Tab");
      expect(await help.evaluate((button) => button === document.activeElement)).toBe(true);
      expect(await gateway.getRequests("config.schema")).toHaveLength(1);
      expect((await gateway.getRequests("config.get")).map(({ params }) => params)).toEqual([
        {},
        {},
        {},
      ]);
      expect(await gateway.getRequests("config.set")).toHaveLength(0);
    }));

  it("does not take focus back after the user switches tabs under a held retry", () =>
    suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const { gateway } = await openToolsWithReadRefusal(page);
      await gateway.deferNext("config.get");
      await page.keyboard.press("Enter");
      await gateway.waitForRequest("config.get", { after: 1 });
      const tools = page.getByRole("tabpanel", { name: "Tools", exact: true });
      await tools.getByText("Loading…", { exact: true }).waitFor();
      const skills = page.getByRole("tab", { name: "Skills", exact: true });
      await skills.press("Enter");
      await expect.poll(() => skills.getAttribute("aria-selected")).toBe("true");
      await gateway.resolveDeferred("config.get", snapshot);
      const panel = page.getByRole("tabpanel", { name: "Skills", exact: true });
      const help = panel.getByRole("button", { name: "Help for Skills", exact: true });
      await help.waitFor();
      expect(await skills.evaluate((tab) => tab === document.activeElement)).toBe(true);
      await page.keyboard.press("Tab");
      expect(await help.evaluate((button) => button === document.activeElement)).toBe(true);
      expect(await gateway.getRequests("config.get")).toHaveLength(2);
      expect(await gateway.getRequests("config.set")).toHaveLength(0);
    }));

  it.each(["memory/settings", "talk"])(
    "keeps the embedded read destination mounted in %s",
    (entry) =>
      suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
        const gateway = await installMockGateway(page, {
          heldMethods: ["config.get"],
          featureMethods: [...defaultControlUiFeatureMethods, "talk.catalog", "voicewake.get"],
          methodResponses: {
            "config.get": snapshot,
            "config.schema": buildConfigSchemaCore(),
            "talk.catalog": {
              modes: ["realtime", "stt-tts", "transcription"],
              transports: ["gateway-relay"],
              brains: ["agent-consult"],
              realtime: { ready: false, providers: [] },
              transcription: { ready: false, providers: [] },
              speech: { ready: false, providers: [] },
            },
            "voicewake.get": { triggers: [] },
            "plugins.list": {
              plugins: [
                {
                  id: "memory-core",
                  name: "Memory Core",
                  installed: true,
                  enabled: true,
                  state: "enabled",
                  kind: ["memory"],
                },
              ],
              diagnostics: [],
              mutationAllowed: true,
            },
          },
        });
        await page.goto(suite.server.baseUrl + "settings/" + entry);
        await gateway.waitForRequest("config.get");
        const panel = page.getByRole("region", { name: "Settings sections", exact: true });
        await gateway.rejectDeferred("config.get", {
          code: "UNAVAILABLE",
          message: "Initial config read unavailable",
        });
        if (entry === "talk") {
          await page
            .locator("summary.settings-disclosure__summary")
            .filter({ hasText: /^Advanced$/u })
            .press("Enter");
        }
        const retry = panel.getByRole("button", { name: "Retry", exact: true });
        await retry.waitFor();
        const initialPanel = await panel.elementHandle();
        await gateway.deferNext("config.get");
        await retry.press("Enter");
        await gateway.waitForRequest("config.get", { after: 1 });
        await panel.getByRole("status", { name: "Loading…", exact: true }).waitFor();
        expect(
          await panel.evaluate(
            (element, original) => element === original && element === document.activeElement,
            initialPanel,
          ),
        ).toBe(true);
        await page.keyboard.press("Enter");
        expect(await gateway.getRequests("config.get")).toHaveLength(2);
        await gateway.rejectDeferred("config.get", {
          code: "UNAVAILABLE",
          message: "Config read still unavailable",
        });
        await panel
          .getByRole("alert")
          .filter({ hasText: "Config read still unavailable" })
          .waitFor();
        await expect
          .poll(() => retry.evaluate((button) => button === document.activeElement))
          .toBe(true);
        await gateway.deferNext("config.get");
        await page.keyboard.press("Enter");
        await gateway.waitForRequest("config.get", { after: 2 });
        await gateway.resolveDeferred("config.get", snapshot);
        await panel
          .getByRole("status", { name: "Loading…", exact: true })
          .waitFor({ state: "hidden" });
        expect(
          await panel.evaluate(
            (element, original) => element === original && element === document.activeElement,
            initialPanel,
          ),
        ).toBe(true);
        expect(new URL(page.url()).pathname).toBe("/settings/" + entry);
        expect(await gateway.getRequests("config.get")).toHaveLength(3);
        expect(await gateway.getRequests("config.schema")).toHaveLength(1);
        expect(await gateway.getRequests("config.set")).toHaveLength(0);
        await initialPanel.dispose();
      }),
  );
});
