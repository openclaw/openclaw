import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { sourceConfigSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Settings failure occupied space" });
suite.define(() => {
  it("keeps the last Settings action reachable while a failed save and its long reason remain", async () => {
    await suite.withPage(
      {
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        colorScheme: "dark",
        reducedMotion: "reduce",
        serviceWorkers: "block",
      },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          featureMethods: [...defaultControlUiFeatureMethods, "config.set"],
          methodResponses: {
            "config.get": sourceConfigSnapshot(
              {
                plugins: { slots: { memory: "memory-core" } },
                memory: { search: { enabled: true, query: { maxResults: 6 } } },
              },
              "settings-layout",
            ),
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
            "config.schema": {
              schema: {
                type: "object",
                properties: {
                  memory: {
                    type: "object",
                    properties: {
                      search: {
                        type: "object",
                        properties: {
                          enabled: { type: "boolean", title: "Enable Memory Search" },
                          query: {
                            type: "object",
                            properties: {
                              maxResults: { type: "integer", title: "Memory Search Max Results" },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
              uiHints: {
                "memory.search.enabled": { advanced: false },
                "memory.search.query.maxResults": { advanced: true },
              },
              version: "layout",
            },
          },
        });
        await page.goto(`${suite.server.baseUrl}settings/memory/settings`);
        const engine = page.getByRole("combobox", { name: "Memory engine", exact: true });
        await expect.poll(() => engine.inputValue()).toBe("memory-core");
        await gateway.deferNext("config.set");
        await engine.selectOption("");
        await gateway.waitForRequest("config.set");
        await gateway.rejectDeferred("config.set", {
          code: "UNAVAILABLE",
          message: "Synthetic write rejected",
        });
        const card = page.locator(".settings-save-indicator--failure");
        const importLink = page.getByRole("link", { name: /Import memory/i });
        const main = page.locator("main.content");
        for (const short of [false, true]) {
          if (short) {
            await page.setViewportSize({ width: 390, height: 500 });
            await gateway.deferNext("config.set");
            await card.getByRole("button", { name: "Retry", exact: true }).click();
            await gateway.waitForRequest("config.set", { after: 1 });
            await gateway.rejectDeferred("config.set", {
              code: "UNAVAILABLE",
              message:
                "Synthetic failure. " + "Keep the file writable before retrying. ".repeat(80),
            });
            const reason = card.locator(".settings-save-indicator__reason");
            await expect.poll(() => reason.textContent()).toContain("Synthetic failure.");
            await reason.hover();
            await page.mouse.wheel(0, 500);
            await expect.poll(() => reason.evaluate((e) => e.scrollTop)).toBeGreaterThan(0);
          }
          await card.waitFor();
          await main.evaluate((e) => {
            e.scrollTop = e.scrollHeight;
          });
          const frame = await takeControlUiScreenshotFrame(page, main, [importLink, card], {
            animations: "disabled",
            elements: [importLink, card],
          });
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            await writeFile(
              path.join(suite.artifactDir, short ? "short.png" : "phone.png"),
              frame.png,
            );
          }
          expect(
            await importLink.evaluate((e) => {
              const r = e.getBoundingClientRect();
              return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
            }),
          ).toBe(true);
          await importLink.click({ trial: true });
          expect(await card.isVisible()).toBe(true);
        }
      },
    );
  });
});
