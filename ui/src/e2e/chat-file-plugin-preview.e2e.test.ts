import { expect, it } from "vitest";
import { controlUiPluginAssetPrefix } from "../../../src/gateway/control-ui-plugin-assets-contract.js";
import {
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Chat inline file plugin preview" });
const sessionKey = "agent:main:cad-inline-preview";
const pluginId = "cad-preview-fixture";
const revision = "cad-fixture-1";
const entryUrl = `${controlUiPluginAssetPrefix(pluginId)}${revision}/index.js`;

const pluginModuleSource = `
export default {
  id: ${JSON.stringify(pluginId)},
  activate(host) {
    host.ui.registerFilePreviewRenderer({
      id: "cad-3d-preview",
      extensions: ["glb", "stl", "step", "kicad_pcb", "kicad_sch"],
      mount(container, { name, bytes }) {
        const root = document.createElement("div");
        root.dataset.cadPreviewName = name;
        root.dataset.cadPreviewBytes = String(bytes.byteLength);
        root.textContent = \`Preview: \${name} (\${bytes.byteLength} B)\`;
        container.replaceChildren(root);
        return () => {
          root.remove();
        };
      },
    });
  },
};
`;

function sampleGlbBytes(): Buffer {
  const json = Buffer.from('{"asset":{"version":"2.0"}} ');
  const bytes = Buffer.alloc(20 + json.length);
  bytes.writeUInt32LE(0x46546c67, 0);
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(json.length, 12);
  bytes.writeUInt32LE(0x4e4f534a, 16);
  json.copy(bytes, 20);
  return bytes;
}

suite.define(() => {
  it("renders CAD/KiCad file-link chips, inline plugin attachment previews, and expanded sidebar previews", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, colorScheme: "dark", serviceWorkers: "block" },
      async ({ page }) => {
        const glb = sampleGlbBytes();
        await page.route(`**${entryUrl}`, async (route) => {
          await route.fulfill({
            status: 200,
            contentType: "application/javascript; charset=utf-8",
            body: pluginModuleSource,
          });
        });
        await page.route("**/media/sample-board-3d.glb", async (route) => {
          await route.fulfill({
            status: 200,
            contentType: "model/gltf-binary",
            body: glb,
          });
        });
        const now = Date.now();
        await installMockGateway(page, {
          agentModel: "openai/gpt-5.4",
          sessionKey,
          featureMethods: [
            ...new Set([
              ...defaultControlUiFeatureMethods,
              "plugins.controlUi.list",
              "plugins.controlUi.report",
            ]),
          ],
          methodResponses: {
            "plugins.controlUi.list": {
              revision,
              plugins: [
                {
                  pluginId,
                  name: "3D & KiCad preview",
                  revision,
                  entryUrl,
                  imports: [],
                  styles: [],
                  uiCapabilities: ["inline"],
                },
              ],
              diagnostics: [],
              inlineViews: [],
            },
            "plugins.controlUi.report": { ok: true },
          },
          historyMessages: [
            {
              role: "user",
              content: "Share the updated board assembly preview and workspace links.",
              timestamp: now,
            },
            {
              role: "assistant",
              content: [
                {
                  type: "text",
                  text: "Updated files ready to inspect: `samples/board-3d.glb`, `samples/sensor.kicad_pcb`, and `README.md`.",
                },
                {
                  type: "attachment",
                  attachment: {
                    kind: "document",
                    label: "sample-board-3d.glb",
                    mimeType: "model/gltf-binary",
                    url: "/media/sample-board-3d.glb",
                    sizeBytes: glb.byteLength,
                  },
                },
              ],
              timestamp: now + 1,
            },
          ],
        });

        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey, "chat"));
        const pane = page.locator(".chat-pane-cache__pane--active");
        const modelLink = pane.locator('a.markdown-file-link[data-file-kind="model"]');
        const circuitLink = pane.locator('a.markdown-file-link[data-file-kind="circuit"]');
        const markdownLink = pane.locator('a.markdown-file-link[data-file-kind="markdown"]');
        const inlineCard = pane.locator(".chat-assistant-attachment-card--plugin-preview");
        const inlineViewport = inlineCard.locator('[data-cad-preview-name="sample-board-3d.glb"]');

        await modelLink.waitFor();
        await circuitLink.waitFor();
        await markdownLink.waitFor();
        await inlineViewport.waitFor();

        expect(await inlineViewport.getAttribute("data-cad-preview-bytes")).toBe(
          String(glb.byteLength),
        );
        const [modelBackground, markdownBackground] = await Promise.all([
          modelLink.evaluate((el) => getComputedStyle(el).backgroundColor),
          markdownLink.evaluate((el) => getComputedStyle(el).backgroundColor),
        ]);
        expect(modelBackground).not.toBe("rgba(0, 0, 0, 0)");
        expect(markdownBackground).toBe("rgba(0, 0, 0, 0)");

        await inlineCard.locator(".chat-assistant-attachment-card__expand").click();
        const sidebarViewport = page.locator(
          '.sidebar-attachment-preview__plugin [data-cad-preview-name="sample-board-3d.glb"]',
        );
        await sidebarViewport.waitFor();
        expect(await sidebarViewport.getAttribute("data-cad-preview-bytes")).toBe(
          String(glb.byteLength),
        );
      },
    );
  });
});
