import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator } from "playwright";
import { expect, it } from "vitest";
import { buildConfigSchemaCore } from "../../../src/config/schema.ts";
import { AgentDefaultsSchema } from "../../../src/config/zod-schema.agent-defaults.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { rasterizeProofAnnotations } from "../test-helpers/proof-annotations.ts";
import {
  configSnapshot,
  createConfigSuite,
  settingsPageOptions,
} from "./config-composer-fixtures.test-support.ts";
import { requestRaw } from "./model-providers.test-support.ts";

const suite = createConfigSuite("Catalog retrieval configuration");

suite.define(() => {
  it.each([400, 820, 1280])(
    "keeps a custom model editable when enabling first at %i px",
    async (width) => {
      await suite.withPage(
        { ...settingsPageOptions, viewport: { width, height: 960 } },
        async ({ page }) => {
          const gateway = await installMockGateway(page, {
            methodResponses: {
              "config.get": configSnapshot({}, "retrieval-1", true),
              "config.schema": buildConfigSchemaCore(),
            },
          });
          await page.goto(suite.server.baseUrl + "settings/labs");
          const entry = page.getByRole("button", { name: /Catalog retrieval model/ });
          await entry.click();
          const toggle = page.getByRole("switch", { name: "Enable model-assisted catalog search" });
          const model = page.getByRole("textbox", { name: "Catalog retrieval provider and model" });
          const id = "labbox/custom/emb:v1";
          await toggle.click();
          await page.getByRole("radio", { name: "Embedding", exact: true }).click();
          await model.pressSequentially(id);
          expect(await model.inputValue()).toBe(id);
          expect(await gateway.getRequests("config.set")).toHaveLength(0);
          await model.blur();
          const saved = requestRaw(await gateway.waitForRequest("config.set"));
          expect(saved).toEqual({
            agents: {
              defaults: {
                experimental: { retrievalModel: { enabled: true, mode: "embedding", model: id } },
              },
            },
          });
          await page.reload();
          expect(await model.inputValue()).toBe(id);
          expect(await toggle.isChecked()).toBe(true);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBeLessThanOrEqual(width);
        },
      );
    },
  );

  it("opens the full editor from Labs and persists enabling, switching and disabling a custom model", async () => {
    await suite.withPage(settingsPageOptions, async ({ page }) => {
      const artifacts =
        process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
          ? createControlUiE2eArtifactDir("retrieval-after")
          : undefined;
      const capture = async (stage: string, surface: Locator, text: string) => {
        if (!artifacts) {
          return;
        }
        const frame = await takeControlUiScreenshotFrame(page, surface, [surface], {
          elements: [surface],
          animations: "disabled",
          scrollTo: stage === "after" ? undefined : surface,
        });
        const annotation = {
          viewport: page.viewportSize()!,
          scale: await page.evaluate(() => window.devicePixelRatio),
          annotations: [
            {
              kind: "outline" as const,
              rect: frame.elements[0]!.bounds,
              text,
              labelAt: { x: 949, y: 15 },
              color: "#4AE6D3",
            },
          ],
        };
        const file = (suffix: string) => path.join(artifacts, stage + "-" + suffix);
        await writeFile(file("clean.png"), frame.png);
        await writeFile(file("annotations.json"), JSON.stringify(annotation, null, 2));
        await writeFile(
          file("annotated.png"),
          await rasterizeProofAnnotations(suite.browser, { ...annotation, image: frame.png }),
        );
      };
      await page.clock.install();
      const gateway = await installMockGateway(page, {
        methodResponses: {
          "config.get": configSnapshot({}, "retrieval-1", true),
          "config.schema": buildConfigSchemaCore(),
        },
      });
      const labs = suite.server.baseUrl + "settings/labs";
      const entry = page.getByRole("button", { name: /Catalog retrieval model/ });
      const toggle = page.getByRole("switch", { name: "Enable model-assisted catalog search" });
      const mode = (name: string) => page.getByRole("radio", { name, exact: true });
      const model = page.getByRole("textbox", { name: "Catalog retrieval provider and model" });
      const timeout = page.getByRole("spinbutton", { name: /catalog retrieval timeout/i });
      const editor = page.locator("details.cfg-object").filter({ has: model }).last();
      await page.goto(labs);
      await expect.poll(() => entry.textContent()).toContain("Disabled");
      await capture("after", entry, "Open the retrieval editor from Labs");
      await entry.click();
      await toggle.waitFor();
      expect(new URL(page.url()).hash).toBe("#agents.defaults.experimental.retrievalModel.enabled");
      expect(await toggle.isChecked()).toBe(false);
      expect(await gateway.getRequests("config.set")).toHaveLength(0);
      const roundTrip = async (
        enabled: boolean,
        selection: "embedding" | "generation",
        id: string,
        ms: number,
      ) => {
        await page.clock.runFor(1000);
        const request = await gateway.waitForRequest("config.set");
        const saved = requestRaw(request);
        const defaults = {
          experimental: { retrievalModel: { enabled, mode: selection, model: id, timeoutMs: ms } },
        };
        expect(saved).toEqual({ agents: { defaults } });
        expect(AgentDefaultsSchema.parse(defaults)).toEqual(defaults);
        await expect
          .poll(async () => {
            await page.clock.runFor(1000);
            return page.locator("openclaw-settings-save-indicator").textContent();
          })
          .toContain("Apply changes");
        const apply = page.getByRole("button", { name: "Apply changes", exact: true });
        await apply.click();
        expect(requestRaw(await gateway.waitForRequest("config.apply"))).toEqual(saved);
        await expect.poll(() => apply.count()).toBe(0);
        await page.reload();
        await expect.poll(() => toggle.isChecked()).toBe(enabled);
        expect(await mode(selection === "embedding" ? "Embedding" : "Generation").isChecked()).toBe(
          true,
        );
        expect(await model.inputValue()).toBe(id);
        expect(await timeout.inputValue()).toBe(String(ms));
        await capture(
          enabled ? selection : "disabled",
          editor,
          enabled ? "Saved and reloaded: " + selection : "Disabled; model settings retained",
        );
      };
      await mode("Embedding").click();
      await model.fill("labbox/custom/emb:v1");
      await model.blur();
      await page.clock.runFor(1000);
      expect(await gateway.getRequests("config.set")).toHaveLength(0);
      await timeout.fill("5000");
      await timeout.blur();
      await toggle.click();
      await roundTrip(true, "embedding", "labbox/custom/emb:v1", 5000);
      await page.goto(labs);
      await expect.poll(() => entry.textContent()).toContain("Enabled");
      await entry.click();
      await mode("Generation").click();
      await model.fill("labbox/custom/chat:v2");
      await model.blur();
      await timeout.fill("7500");
      await timeout.blur();
      await roundTrip(true, "generation", "labbox/custom/chat:v2", 7500);
      await toggle.click();
      await roundTrip(false, "generation", "labbox/custom/chat:v2", 7500);
      await page.goto(labs);
      await expect.poll(() => entry.textContent()).toContain("Disabled");
    });
  });
});
