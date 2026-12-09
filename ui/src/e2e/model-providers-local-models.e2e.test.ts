import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Models Local models placement",
  startServerBeforeBrowser: true,
});
// A saved default shows the defaults before provider data arrives.
const config = { agents: { defaults: { thinkingDefault: "low" } } };

suite.define(() => {
  it.each([400, 820, 1280])(
    "keeps Local models still while provider data arrives at %ipx",
    (width) =>
      suite.withPage(
        { ...createControlUiE2eContextOptions(), viewport: { width, height: 900 } },
        async ({ page }) => {
          const gateway = await installMockGateway(page, {
            heldMethods: ["models.authStatus"],
            methodResponses: {
              "config.get": {
                config,
                sourceConfig: config,
                hash: "local-models-placement",
                valid: true,
                issues: [],
              },
            },
          });
          await page.goto(`${suite.server.baseUrl}settings/model-providers`);
          const section = page.locator(".model-providers__local-models");
          const loading = page.locator(".model-providers__loading");
          await section.waitFor();
          await loading.waitFor();
          const before = await section.boundingBox();
          expect(before).not.toBeNull();
          await gateway.waitForRequest("models.authStatus");
          await gateway.resolveDeferred("models.authStatus");
          await loading.waitFor({ state: "detached" });
          await page.evaluate(
            () =>
              new Promise((resolve) => {
                requestAnimationFrame(() => requestAnimationFrame(resolve));
              }),
          );
          expect(await section.boundingBox()).toEqual(before);
        },
      ),
  );
});
