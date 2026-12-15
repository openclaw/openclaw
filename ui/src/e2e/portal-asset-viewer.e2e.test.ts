import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import { preview } from "vite";
import { expect, it } from "vitest";
import { handlePortalProxyRequest } from "../../../src/gateway/portals/portal-http-proxy.ts";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.ts";
import { readControlUiE2eDownload } from "../test-helpers/control-ui-e2e-download.ts";
import { resolveAvailableLoopbackPort } from "../test-helpers/control-ui-e2e-port.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { captureUiProofEnabled } from "./chat-flow.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Portal asset viewer" });
const model = {
  name: "part.stl",
  mimeType: "model/stl",
  buffer: Buffer.from(
    "solid part\nfacet normal 0 0 1 outer loop vertex 0 0 0 vertex 2 0 0 vertex 0 1 0 endloop endfacet\nendsolid part",
  ),
};
const text = {
  name: "notes.txt",
  mimeType: "text/plain",
  buffer: Buffer.from('<img src="/never-request-this">\nLocal text'),
};

suite.define(() => {
  it("keeps local files in the selected Portal document", async () => {
    const root = path.resolve(import.meta.dirname, "../../asset-viewer");
    const outDir = path.join(suite.artifactDir, "site");
    // Keep Vitest's development Solid runtime out of the production viewer.
    execFileSync(
      process.execPath,
      ["../scripts/run-node-package-bin.mts", "vite", "build", "asset-viewer", "--outDir", outDir],
      { cwd: path.dirname(root), env: { ...process.env, NODE_ENV: "production" } },
    );
    const port = await resolveAvailableLoopbackPort();
    const site = await preview({
      root,
      build: { outDir },
      preview: { host: "127.0.0.1", port, strictPort: true },
    });
    try {
      const proxy = await reserveTestPortListener({
        offsets: [0],
        createListener: () =>
          createServer((req, res) =>
            handlePortalProxyRequest({
              req,
              res,
              tls: false,
              target: {
                listenPort: req.socket.localPort!,
                target: { kind: "local", port },
                token: "synthetic",
                cookieNamespace: "viewer",
              },
            }),
          ),
      });
      try {
        const publicUrl = `http://127.0.0.1:${proxy.claim.port}/`;
        const tokenQuery = "openclaw_portal=synthetic";
        const portal = {
          id: "viewer",
          title: "Local viewer",
          port,
          listenPort: proxy.claim.port,
          publicUrl,
          tokenQuery,
          url: `${publicUrl}?${tokenQuery}`,
          createdAtMs: 1000,
        };
        expect((await fetch(publicUrl)).status).toBe(401);
        await suite.withPage(
          { ...createControlUiE2eContextOptions(), hasTouch: true },
          async ({ page }) => {
            await installMockGateway(page, {
              featureMethods: [...defaultControlUiFeatureMethods, "portal.list"],
              methodResponses: { "portal.list": { portals: [portal] } },
            });
            await page.goto(`${suite.server.baseUrl}portals`);
            const panel = page.locator(".portals-preview__frame");
            const frame = panel.contentFrame();
            const picker = frame.getByLabel("Choose a local file");
            await picker.waitFor();
            const requests: string[] = [];
            page.context().on("request", (request) => {
              // Control UI preloads its own bundles. Count every viewer request, even back to Control UI.
              if (
                /^https?:/.test(request.url()) &&
                (request.isNavigationRequest() ||
                  request.serviceWorker() ||
                  request.frame() !== page.mainFrame())
              ) {
                requests.push(request.method() + " " + new URL(request.url()).pathname);
              }
            });
            await picker.setInputFiles(model);
            const canvas = frame.locator("canvas");
            await canvas.waitFor();
            await expect.poll(() => canvas.getAttribute("width")).not.toBeNull();
            expect(await frame.getByText("Download original").count()).toBe(0);
            const before = await canvas.screenshot();
            await frame.getByRole("button", { name: "Zoom in" }).tap();
            await expect.poll(async () => !(await canvas.screenshot()).equals(before)).toBe(true);
            if (captureUiProofEnabled) {
              await panel.screenshot({ path: path.join(suite.artifactDir, "model.png") });
            }
            const gl = await canvas.evaluateHandle((node) =>
              (node as HTMLCanvasElement).getContext("webgl2"),
            );
            await picker.setInputFiles(text);
            await expect
              .poll(() => frame.locator("pre").textContent())
              .toBe(text.buffer.toString());
            await expect.poll(() => gl.evaluate((context) => context?.isContextLost())).toBe(true);
            await gl.dispose();
            if (captureUiProofEnabled) {
              await panel.screenshot({ path: path.join(suite.artifactDir, "text.png") });
            }
            expect(requests).toEqual([]);
            const [tab] = await Promise.all([
              page.context().waitForEvent("page"),
              page.locator(".portals-preview__url").click(),
            ]);
            try {
              await tab.waitForLoadState("load");
              const input = tab.getByLabel("Choose a local file");
              await input.waitFor();
              expect(await tab.locator("pre,canvas,bdi").count()).toBe(0);
              requests.length = 0;
              for (const file of [
                model,
                { ...text, name: "binary.txt", buffer: Buffer.from([0, 1]) },
                { ...model, name: "invalid.stl", buffer: Buffer.from("not a mesh") },
                text,
                {
                  name: "unsupported.bin",
                  mimeType: "application/octet-stream",
                  buffer: Buffer.from([0, 1, 2]),
                },
              ]) {
                await input.setInputFiles(file);
                await tab.getByText(file.name, { exact: true }).waitFor();
                await tab
                  .locator(file === model ? "canvas" : file === text ? "pre" : "[role=alert]")
                  .waitFor();
                const [download] = await Promise.all([
                  tab.waitForEvent("download"),
                  tab.getByText("Download original").click(),
                ]);
                expect(download.suggestedFilename()).toBe(file.name);
                expect(await readControlUiE2eDownload(download)).toEqual(file.buffer);
              }
              expect(await tab.locator("canvas,pre").count()).toBe(0);
              if (captureUiProofEnabled) {
                await tab.screenshot({ path: path.join(suite.artifactDir, "unsupported.png") });
              }
              expect(requests).toEqual([]);
            } finally {
              await tab.close();
            }
          },
        );
      } finally {
        proxy.listener.closeAllConnections();
        await proxy.releaseListener();
        await proxy.claim.release();
      }
    } finally {
      await site.close();
    }
  }, 90000);
});
