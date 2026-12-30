import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { installNativeWebChrome } from "./native-nav.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Direct App workspace layout" });
const entrypoint = { type: "global" };
const entry = { toolName: "open", title: "Guide", resourceUri: "ui://docs/guide", entrypoint };
const servers = [{ serverName: "docs", label: "Docs", entrypoints: [entry] }];
const launch = { toolResult: { content: [] } };

suite.define(() => {
  it.each([true, false])(
    "keeps direct app links below the macOS controls (available: %s)",
    async (available) => {
      await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
        await installNativeWebChrome(page);
        await installMockGateway(page, {
          featureMethods: ["mcp.app.discover", "mcp.app.launch"],
          methodResponses: {
            "mcp.app.discover": { servers: available ? servers : [] },
            "mcp.app.launch": launch,
          },
        });
        await page.goto(suite.server.baseUrl + "apps?server=docs&tool=open");
        const main = page.getByRole("main");
        const item = available
          ? main.getByRole("button", { name: "Actions for Main" })
          : main.getByRole("alert");
        await item.waitFor();
        const controls = (await page.locator(".macos-titlebar-controls").boundingBox())!;
        expect((await item.boundingBox())!.y).toBeGreaterThanOrEqual(controls.y + controls.height);
      });
    },
  );

  it("keeps direct app content on screen on phones", async () => {
    await suite.withPage({ viewport: { width: 390, height: 844 } }, async ({ page }) => {
      await installMockGateway(page, {
        featureMethods: ["mcp.app.discover", "mcp.app.launch"],
        methodResponses: { "mcp.app.discover": { servers }, "mcp.app.launch": launch },
      });
      await page.goto(suite.server.baseUrl + "apps?server=docs&tool=open");
      const notice = page.getByText("App action completed.", { exact: true });
      expect((await notice.boundingBox())?.x).toBeGreaterThanOrEqual(0);
    });
  });
});
