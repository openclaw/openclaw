import fs from "node:fs/promises";
import path from "node:path";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/ext-apps/app-bridge";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { useCanvasSandboxFixture } from "./canvas-sandbox.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Direct App workspace layout" });
const sandboxDocument = useCanvasSandboxFixture();
const html =
  "<!doctype html><h1>Release handbook</h1><p>Review the release checklist for the documentation handoff.</p><button onclick=\"this.textContent='Checklist reviewed'\">Review checklist</button>" +
  '<script>const send = message => parent.postMessage({jsonrpc:"2.0",...message}, "*");' +
  'addEventListener("message", event => {if(event.data?.id===1 && event.data.result) send({method:"ui/notifications/initialized",params:{}});});' +
  'send({id:1,method:"ui/initialize",params:{protocolVersion:' +
  JSON.stringify(LATEST_PROTOCOL_VERSION) +
  ',appInfo:{name:"Release handbook",version:"1"},appCapabilities:{}}});</script>';

suite.define(() => {
  it.each([390, 1280])("keeps the direct app's content reachable at %ipx", async (width) => {
    await suite.withPage(
      { viewport: { width, height: width === 390 ? 844 : 900 } },
      async ({ page }) => {
        await installMockGateway(page, {
          featureMethods: ["mcp.app.discover", "mcp.app.launch", "mcp.app.view"],
          methodResponses: {
            "mcp.app.discover": {
              servers: [
                {
                  serverName: "release",
                  label: "Release engineering",
                  entrypoints: [
                    {
                      toolName: "handbook",
                      title: "Release handbook",
                      resourceUri: "ui://release/handbook",
                      entrypoint: { type: "global" },
                    },
                  ],
                },
              ],
            },
            "mcp.app.launch": { viewId: "release-view" },
            "mcp.app.view": {
              ...sandboxDocument(html),
              appIdentity: { label: "Release handbook" },
              toolInput: {},
              toolResult: { content: [] },
            },
          },
        });
        await page.goto(suite.server.baseUrl + "apps?server=release&tool=handbook&path=/");
        const workspace = page.locator("openclaw-apps-page");
        const outer = workspace.locator("mcp-app-view iframe");
        const app = outer.contentFrame().frameLocator("iframe");
        const review = app.getByRole("button", { name: "Review checklist" });
        await review.waitFor();
        await review.scrollIntoViewIfNeeded();
        const frame = await takeControlUiScreenshotFrame(page, workspace, [workspace], {
          animations: "disabled",
        });
        const geometry = await outer.evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return {
            left: rect.left,
            right: rect.right,
            width: rect.width,
            viewportWidth: innerWidth,
            documentWidth: document.documentElement.scrollWidth,
            leftEdgeReachable:
              document.elementFromPoint(Math.max(0, rect.left) + 2, rect.top + 20) === element,
          };
        });
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          await fs.writeFile(path.join(suite.artifactDir, `app-${width}.png`), frame.png);
          await fs.writeFile(
            path.join(suite.artifactDir, `app-${width}.json`),
            JSON.stringify(geometry, null, 2),
          );
        }
        expect.soft(geometry.left).toBeGreaterThanOrEqual(0);
        expect.soft(geometry.right).toBeLessThanOrEqual(width);
        expect.soft(geometry.documentWidth).toBeLessThanOrEqual(width);
        expect.soft(geometry.leftEdgeReachable).toBe(true);
        if (width === 1280) {
          expect(geometry.width).toBe(480);
        }
        await review.click();
        await app.getByRole("button", { name: "Checklist reviewed" }).waitFor();
      },
    );
  });
});
