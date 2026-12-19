import fs from "node:fs";
import { createServer, request } from "node:http";
import path from "node:path";
import { expect, it } from "vitest";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.ts";
import { readControlUiE2eDownload } from "../test-helpers/control-ui-e2e-download.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { captureUiProofEnabled, chatMessage } from "./chat-flow.test-support.ts";
import { openChatSidePanelType } from "./chat-side-panel.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "STL preview", startServerBeforeBrowser: true });
const sessionKey = "agent:main:main";
const title = "gear.stl";
const media = `/__openclaw__/assistant-media?source=${title}&mediaTicket=fixture`;
const url = `/api/artifacts/download/stl-fixture/${title}`;
const points = [
  [0, 0, 0],
  [2, 0, 0],
  [0, 2, 0],
  [0, 0, 1],
];
const faces = [
  [0, 1, 2],
  [0, 1, 3],
  [0, 2, 3],
  [1, 2, 3],
].map((indices) => indices.map((index) => points[index]!));
const ascii = Buffer.from(
  `solid part\n${faces.map((face) => `facet normal 0 0 0\nouter loop\n${face.map((point) => `vertex ${point.join(" ")}`).join("\n")}\nendloop\nendfacet`).join("\n")}\nendsolid part\n`,
);
const gear = Buffer.alloc(84 + 50 * faces.length);
gear.writeUInt32LE(faces.length, 80);
faces.forEach((face, i) =>
  face.flat().forEach((value, j) => gear.writeFloatLE(value, 96 + 50 * i + 4 * j)),
);

suite.define(() => {
  it.each([
    "file",
    "chat",
    "ascii-file",
    "ascii-chat",
    "invalid",
    "no-webgl",
    "ascii-invalid-chat",
    "ascii-no-webgl-chat",
  ])("opens %s", async (source) => {
    const mobile = source.endsWith("chat");
    await suite.withPage(
      { viewport: { width: mobile ? 390 : 1280, height: 844 }, hasTouch: mobile },
      async ({ page }) => {
        const text = source.startsWith("ascii");
        const invalid = source.includes("invalid");
        const noWebGL = source.includes("no-webgl");
        const originalBytes = text ? ascii : gear;
        const bytes = invalid ? originalBytes.subarray(0, 100) : originalBytes;
        if (noWebGL) {
          await page.addInitScript(() => {
            const get = HTMLCanvasElement.prototype.getContext;
            Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
              value(type: string, ...args: unknown[]) {
                return type === "webgl2" ? null : Reflect.apply(get, this, [type, ...args]);
              },
            });
          });
        }
        const requests: string[] = [];
        page.on("request", (req) => requests.push(req.url()));
        const attachment = {
          kind: "document",
          label: title,
          mimeType: text ? "text/plain" : "model/stl",
          url: media,
        };
        const gateway = await installMockGateway(page, {
          historyMessages: source.endsWith("file")
            ? [chatMessage("assistant", "Open a file.", { timestamp: 1 })]
            : [
                chatMessage("assistant", `Open [${title}](/workspace/${title})`, {
                  timestamp: 1,
                }),
                {
                  role: "user",
                  content: [
                    { type: "text", text: "Check the gear." },
                    { type: "attachment", attachment },
                  ],
                },
              ],
          methodResponses: {
            "sessions.files.list": {
              sessionKey,
              root: "/workspace",
              files: [],
              browser: { path: "", entries: [{ kind: "file", path: title, name: title }] },
            },
            "sessions.files.get": {
              sessionKey,
              root: "/workspace",
              file: {
                path: title,
                workspacePath: title,
                name: title,
                kind: "read",
                missing: false,
                ...(text
                  ? {
                      previewKind: "text",
                      contentEncoding: "utf8",
                      mimeType: "model/stl",
                      content: ascii.toString(),
                    }
                  : { previewKind: "unsupported", mimeType: "model/stl" }),
                size: bytes.length,
              },
            },
            "sessions.files.download": {
              url,
              filename: title,
              mimeType: "application/octet-stream",
              expiresAt: "2099-01-01T00:00:00Z",
            },
          },
        });
        const fileUrl = mobile ? media : url;
        const server = await reserveTestPortListener({
          offsets: [0],
          createListener: () =>
            createServer((req, res) => {
              if (req.url === fileUrl) {
                res.writeHead(200, {
                  "content-type": "application/octet-stream",
                  "content-length": bytes.length,
                  "content-disposition": `attachment; filename="${title}"`,
                  "cache-control": "no-store",
                });
                res.end(bytes);
                return;
              }
              const upstream = request(
                new URL(req.url ?? "/", suite.server.baseUrl),
                {
                  method: req.method,
                  headers: { ...req.headers, host: new URL(suite.server.baseUrl).host },
                },
                (response) => {
                  res.writeHead(response.statusCode ?? 502, response.headers);
                  response.pipe(res);
                },
              );
              upstream.on("error", () => res.destroy());
              res.once("close", () => upstream.destroy());
              req.pipe(upstream);
            }),
        });
        try {
          await page.goto(`http://127.0.0.1:${server.claim.port}/chat`);
          await gateway.waitForRequest("sessions.messages.subscribe");
          const initial = page.url();
          expect(requests.some((resource) => resource.includes("chat-stl-viewer"))).toBe(false);
          if (mobile) {
            await page
              .getByRole("button", { name: `Open ${title} in the side panel`, exact: true })
              .tap();
          } else if (source.endsWith("file")) {
            await openChatSidePanelType(page, "Files");
            await page
              .getByRole("complementary", { name: "Session workspace", exact: true })
              .getByRole("button", { name: title, exact: true })
              .click();
          } else {
            await page.locator(`.chat-thread a[data-file-path="/workspace/${title}"]`).click();
          }
          const panel = page.locator("openclaw-chat-detail-panel:visible");
          await panel.waitFor();
          const canvas = panel.locator("canvas[aria-label='gear.stl']");
          const capture = async (label: string) => {
            if (captureUiProofEnabled) {
              const shot = await takeControlUiScreenshotFrame(page, panel, [panel], {
                animations: "disabled",
              });
              fs.writeFileSync(path.join(suite.artifactDir, `${source}-${label}.png`), shot.png);
            }
          };
          if (invalid || noWebGL) {
            await panel.getByText("Preview unavailable", { exact: true }).waitFor();
            expect(await canvas.count()).toBe(0);
            await capture("fallback");
          } else {
            await canvas.waitFor();
            await expect.poll(() => canvas.evaluate((c) => c.getAttribute("width"))).not.toBeNull();
            await capture("initial");
            const original = await canvas.screenshot({ animations: "disabled" });
            const box = await canvas.boundingBox();
            if (!box) {
              throw new Error("Missing canvas");
            }
            const x = box.x + box.width / 2,
              y = box.y + box.height / 2;
            if (mobile) {
              await panel.getByRole("button", { name: "Zoom in" }).tap();
            } else {
              await page.mouse.move(x, y);
              await page.mouse.down();
              await page.mouse.move(x + 65, y + 55, { steps: 5 });
              await page.mouse.up();
            }
            await expect.poll(async () => (await canvas.screenshot()).equals(original)).toBe(false);
            await capture("moved");
            await panel.getByRole("button", { name: "Reset", exact: true }).click();
            await expect.poll(async () => (await canvas.screenshot()).equals(original)).toBe(true);
            if (source === "ascii-file") {
              await panel.getByRole("button", { name: "Source", exact: true }).click();
              await canvas.waitFor({ state: "detached" });
              await panel.getByRole("button", { name: "Preview", exact: true }).click();
              await canvas.waitFor();
            }
          }
          if (mobile && text) {
            await panel.getByRole("button", { name: "Source", exact: true }).tap();
            await canvas.waitFor({ state: "detached" });
            await expect.poll(() => panel.locator("pre").textContent()).toBe(bytes.toString());
            await capture("source");
          } else if (!text) {
            expect(await panel.getByRole("button", { name: "Source", exact: true }).count()).toBe(
              0,
            );
          }
          const control = mobile
            ? panel.getByRole("link", { name: `Download ${title}`, exact: true })
            : panel.getByRole("button", { name: "Download file", exact: true });
          const [download] = await Promise.all([page.waitForEvent("download"), control.click()]);
          expect((await readControlUiE2eDownload(download)).equals(bytes)).toBe(true);
          expect(page.url()).toBe(initial);
          expect(
            requests.filter(
              (resource) =>
                /^https?:/.test(resource) && new URL(resource).origin !== new URL(initial).origin,
            ),
          ).toEqual([]);
          expect(await gateway.getRequests("portal.open")).toHaveLength(0);
          expect(requests.some((value) => new URL(value).pathname.includes("portal"))).toBe(false);
          if (!mobile) {
            expect((await gateway.getRequests("sessions.files.download")).at(-1)?.params).toEqual({
              sessionKey,
              agentId: "main",
              path: `/workspace/${title}`,
            });
            const context = (await canvas.count())
              ? await canvas.evaluateHandle((node) =>
                  (node as HTMLCanvasElement).getContext("webgl2"),
                )
              : null;
            await page.getByRole("button", { name: `Close tab: ${title}`, exact: true }).click();
            await canvas.waitFor({ state: "detached" });
            if (context) {
              await expect.poll(() => context.evaluate((gl) => gl?.isContextLost())).toBe(true);
              await context.dispose();
            }
          }
        } finally {
          server.listener.closeAllConnections();
          await server.releaseListener();
          await server.claim.release();
        }
      },
    );
  });
});
