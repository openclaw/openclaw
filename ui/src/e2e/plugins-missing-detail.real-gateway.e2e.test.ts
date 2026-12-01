import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { expect, it } from "vitest";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.js";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { assertServedUi, pairFixture } from "./chat-lifecycle.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

let instance: OpenClawTestInstance;
const suite = createControlUiE2eSuite({
  name: "Recovery from missing plugin settings through a real Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    // The Plugins hub can load after recovery without making a public registry request.
    const registry = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: [], categories: [] }));
    });
    const closeRegistry = () =>
      new Promise<void>((resolve, reject) => {
        registry.close((error) => (error ? reject(error) : resolve()));
        registry.closeAllConnections();
      });
    const close = () => runQaGatewayFixture(() => instance?.cleanup(), closeRegistry);
    await once(registry.listen(0, "127.0.0.1"), "listening");
    try {
      const address = registry.address();
      if (!address || typeof address === "string") {
        throw new Error("Local registry fixture did not bind a TCP port");
      }
      instance = await createOpenClawTestInstance({
        name: "plugins-missing-detail",
        env: {
          OPENCLAW_CLAWHUB_URL: "http://127.0.0.1:" + address.port,
          CLAWHUB_TOKEN: undefined,
          CLAWHUB_AUTH_TOKEN: undefined,
          OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
        },
        config: {
          gateway: { controlUi: { enabled: true } },
          plugins: { allow: ["memory-core"] },
          agents: { defaults: { model: { primary: "fixture/catalog-only" } } },
          models: { catalogRefresh: { enabled: false } },
          update: { checkOnStart: false },
        },
      });
      await instance.startGateway();
      return { baseUrl: "http://127.0.0.1:" + instance.port + "/", close };
    } catch (error) {
      return await runQaGatewayFixture(async (): Promise<never> => {
        throw error;
      }, close);
    }
  },
});

suite.define(() => {
  it.each([
    { query: "", destination: "/settings/plugins", search: "Search installed plugins" },
    {
      query: "?view=settings",
      destination: "/settings/plugins",
      search: "Search installed plugins",
    },
    { query: "?view=settings&from=plugins", destination: "/plugins", search: "Search plugins" },
  ])("returns to the correct Plugins list in one click from $query", async (scenario) => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      await pairFixture(page, instance);
      const requested = new URL(
        "/settings/plugins/fixture-plugin-not-present" + scenario.query,
        suite.server.baseUrl,
      );
      await page.goto(requested.href);
      await waitForControlUiGatewayReady(page);
      await assertServedUi(page, suite.server.baseUrl);
      const main = page.getByRole("main");
      const missing = main.getByText("This installed plugin could not be found.", { exact: true });
      const back = main.getByRole("link", { name: "Plugins", exact: true });
      await missing.waitFor();
      await back.click();
      await page.waitForURL((url) => url.href !== requested.href);
      expect(new URL(page.url()).pathname).toBe(scenario.destination);
      const search = main.getByRole("searchbox", { name: scenario.search, exact: true });
      await search.waitFor();
      expect(await missing.isVisible()).toBe(false);
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1" && scenario.destination === "/plugins") {
        const frame = await takeControlUiScreenshotFrame(page, page.locator("body"), [search], {
          animations: "disabled",
        });
        await writeFile(path.join(suite.artifactDir, "missing-settings-after.png"), frame.png);
      }
    });
  });
});
