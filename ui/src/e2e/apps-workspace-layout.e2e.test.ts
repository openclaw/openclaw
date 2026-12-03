import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Direct App workspace layout" });
const entrypoint = { type: "global" };
const entry = { toolName: "open", title: "Guide", resourceUri: "ui://docs/guide", entrypoint };
const servers = [{ serverName: "docs", label: "Docs", entrypoints: [entry] }];
const launch = { toolResult: { content: [] } };

suite.define(() => {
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
