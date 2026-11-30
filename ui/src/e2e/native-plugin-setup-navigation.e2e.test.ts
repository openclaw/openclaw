import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createSettingsPageOptions } from "./config-composer-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  inspection,
  pluginMethods,
  pluginResponses,
  workboard,
} from "./plugins-settings-admin.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Native plugin setup navigation" });
suite.define(() => {
  it("opens an installed plugin’s native page from its detail header", async () => {
    await suite.withPage(createSettingsPageOptions(), async ({ page }) => {
      await page.route("**/__openclaw__/plugins/control-ui/workboard/r1/index.js", (route) =>
        route.fulfill({
          status: 200,
          contentType: "text/javascript",
          body: `export default { id: "workboard", activate(host) {
            host.ui.registerPage({id:"setup", label:"Workboard setup", mount(container) {
              const heading = document.createElement("h1"); heading.textContent = "Workboard setup";
              container.append(heading);
            }});
          }};`,
        }),
      );
      await installMockGateway(page, {
        featureMethods: [...pluginMethods, "plugins.controlUi.list", "plugins.controlUi.report"],
        methodResponses: {
          ...pluginResponses(),
          "plugins.inspect": { ...inspection, plugin: workboard },
          "plugins.controlUi.list": {
            revision: "r1",
            diagnostics: [],
            plugins: [
              {
                pluginId: "workboard",
                name: "Workboard",
                revision: "r1",
                entryUrl: "/__openclaw__/plugins/control-ui/workboard/r1/index.js",
                styles: [],
              },
            ],
          },
          "plugins.controlUi.report": { ok: true },
        },
      });
      await page.goto(`${suite.server.baseUrl}settings/plugins/workboard`);
      const heading = page.getByRole("heading", { name: "Workboard", exact: true, level: 1 });
      await heading.waitFor();
      const open = page.locator(".plugin-catalog-detail__open-page");
      await open.waitFor();
      expect(await open.count()).toBe(1);
      const surface = page.locator("body");
      const frame = await takeControlUiScreenshotFrame(page, surface, [heading, open], {
        elements: [open],
        animations: "disabled",
      });
      await writeFile(path.join(suite.artifactDir, "after-clean.png"), frame.png);
      await open.click();
      await page.getByRole("heading", { name: "Workboard setup", exact: true }).waitFor();
    });
  });
});
