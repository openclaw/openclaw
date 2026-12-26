import { execFile } from "node:child_process";
import { copyFile, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect as expectBrowser } from "playwright/test";
import { expect, it } from "vitest";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.ts";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { pairControlUiPage } from "../test-helpers/control-ui-browser-pairing.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { createChatGatewayFixture, runGatewayCli } from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const sessionKey = "agent:main:video-original-proof";
const prompt = "Show the two review clips.";
const caption = "Two clips from the field review.";
const firstName = "orchard.mov";
let instance: OpenClawTestInstance;
const { resources, getClient } = createChatGatewayFixture(() => instance);
const suite = createControlUiE2eSuite({
  name: "Selected video link with a real Gateway",
  startServerBeforeBrowser: true,
  resources,
  async startServer() {
    let reply: string;
    const provider = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((request, response) => {
          void (async () => {
            if (request.method !== "POST" || request.url !== "/v1/responses") {
              request.resume();
              response.writeHead(404).end();
              return;
            }
            const body = await buffer(request);
            const model = asOptionalRecord(JSON.parse(body.toString("utf8")))?.model;
            if (model !== "metadata" && (model !== "echo" || !body.includes(prompt))) {
              throw new Error("Expected the browser's video gallery prompt");
            }
            writeOpenAiResponsesText(response, {
              text: model === "echo" ? reply : "Video gallery proof",
              messageId: "video-" + model,
              responseId: "video-" + model,
            });
          })().catch(() => response.destroy());
        }),
    });
    const close = () =>
      runQaGatewayFixture(
        () => instance?.cleanup(),
        async () => {
          provider.listener.closeAllConnections();
          await provider.releaseListener();
        },
        provider.claim.release,
      );
    try {
      instance = await createOpenClawTestInstance({
        name: "video-original-proof",
        entrypoint: ["dist/index.js"],
        env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, VITEST: undefined },
        config: {
          gateway: { controlUi: { enabled: true } },
          cron: { enabled: false },
          agents: {
            defaults: {
              workspace: "${OPENCLAW_WORKSPACE_DIR}",
              model: "video-fixture/echo",
              utilityModel: "video-fixture/metadata",
              models: {
                "video-fixture/echo": { params: { transport: "sse" } },
                "video-fixture/metadata": { params: { transport: "sse" } },
              },
              modelPolicy: { allow: ["video-fixture/*"] },
            },
          },
          models: {
            catalogRefresh: { enabled: false },
            providers: {
              "video-fixture": {
                api: "openai-responses",
                baseUrl: "http://127.0.0.1:" + provider.claim.port + "/v1",
                apiKey: "synthetic-video-fixture-key",
                request: { allowPrivateNetwork: true },
                models: [
                  { id: "echo", name: "Videos" },
                  { id: "metadata", name: "Metadata" },
                ],
              },
            },
          },
          plugins: { allow: ["openai"] },
        },
      });
      instance.env.OPENCLAW_WORKSPACE_DIR = instance.state.workspaceDir;
      const first = path.join(instance.state.workspaceDir, firstName);
      const second = path.join(instance.state.workspaceDir, "harbor.mp4");
      await promisify(execFile)("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=red:s=320x180:r=12:d=4",
        "-an",
        "-c:v",
        "libx264",
        "-threads",
        "1",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        first,
      ]);
      await copyFile(new URL("./fixtures/video-poster.mp4", import.meta.url), second);
      reply = [caption, "MEDIA:" + first, "MEDIA:" + second].join("\n\n");
      await instance.startGateway();
      return { baseUrl: "http://127.0.0.1:" + instance.port + "/", close };
    } catch (error) {
      return runQaGatewayFixture(async () => {
        throw error;
      }, close);
    }
  },
});

suite.define(() => {
  it("opens the playing clip in a new tab after returning to it in the gallery", async (test) => {
    await suite.runScenario(test, {
      retainedState: () => instance.stateDir,
      run: async () => {
        await getClient().request("sessions.create", {
          key: sessionKey,
          agentId: "main",
          label: "Video gallery",
        });
        await suite.withPage(
          {
            locale: "en-US",
            colorScheme: "dark",
            viewport: { width: 1440, height: 980 },
            serviceWorkers: "block",
          },
          async ({ page }) => {
            await pairControlUiPage(page, (args) => runGatewayCli(instance, args));
            await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
            await waitForControlUiGatewayReady(page);
            await page.getByRole("textbox", { name: "Chat composer", exact: true }).fill(prompt);
            await page.getByRole("button", { name: "Send message", exact: true }).click();
            const replyBubble = page
              .locator(".chat-group.assistant .chat-bubble")
              .filter({ hasText: caption });
            const firstInline = replyBubble.locator("video").first();
            await expect
              .poll(() => firstInline.evaluate((video: HTMLVideoElement) => video.readyState))
              .toBeGreaterThanOrEqual(2);
            await replyBubble
              .getByRole("button", { name: "Expand " + firstName + " in the media overlay" })
              .click();
            const viewer = page.locator("openclaw-image-lightbox");
            const player = viewer.locator("video");
            await expectBrowser(player).toHaveJSProperty("duration", 4);
            await viewer.getByRole("button", { name: "Next", exact: true }).click();
            await expectBrowser(player).toHaveJSProperty("duration", 1);
            await viewer.getByRole("button", { name: "Previous", exact: true }).click();
            await expect
              .poll(() =>
                player.evaluate((video: HTMLVideoElement) => {
                  if (video.readyState < 2 || video.duration !== 4) {
                    return false;
                  }
                  const canvas = document.createElement("canvas");
                  const context = canvas.getContext("2d")!;
                  context.drawImage(video, 0, 0);
                  const [red, green, blue] = context.getImageData(20, 20, 1, 1).data;
                  return red! > 200 && green! < 30 && blue! < 30;
                }),
              )
              .toBe(true);
            if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
              await page.screenshot({
                path: path.join(suite.artifactDir, "returned-clip.png"),
                animations: "disabled",
              });
            }
            const original = viewer.getByRole("link", { name: "Open in new tab", exact: true });
            await expectBrowser(original).toBeEnabled();
            const [opened] = await Promise.all([page.waitForEvent("popup"), original.click()]);
            await expectBrowser(opened.locator("video")).toHaveJSProperty("duration", 4);
            await opened.close();
          },
        );
      },
    });
  }, 120_000);

  it("shows a saved QuickTime recording beside an image without requesting playback", async (test) => {
    await suite.runScenario(test, {
      retainedState: () => instance.stateDir,
      run: async () => {
        const key = "agent:main:video-preview-proof";
        const name = "Screen Recording 2025-06-17 at 14.28.51.mov";
        const file = path.join(instance.state.workspaceDir, name);
        await promisify(execFile)("ffmpeg", [
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=s=640x360:r=12:d=6",
          "-c:v",
          "libx264",
          "-threads",
          "1",
          file,
        ]);
        const recording = await readFile(file);
        await getClient().request("sessions.create", { key, agentId: "main", label: "Uploads" });
        await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
          await pairControlUiPage(page, (args) => runGatewayCli(instance, args));
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
          await waitForControlUiGatewayReady(page);
          const requests: (string | undefined)[] = [];
          page.on("request", (request) => {
            const url = new URL(request.url());
            if (url.searchParams.get("filename") === name && !url.searchParams.has("meta")) {
              requests.push(
                url.searchParams.has("playback") ? "playback" : request.headers().range,
              );
            }
          });
          await page
            .locator(".agent-chat__file-input")
            .first()
            .setInputFiles([
              {
                name: "image.png",
                mimeType: "image/png",
                buffer: await readFile("ui/public/apple-touch-icon.png"),
              },
              { name, mimeType: "video/quicktime", buffer: recording },
            ]);
          await page.getByRole("textbox", { name: "Chat composer", exact: true }).fill(prompt);
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          const gallery = page.locator(".chat-group.user .chat-message-images");
          const play = gallery.getByRole("button", { name: `Play: ${name}`, exact: true });
          const download = gallery.getByRole("link", { name: `Download ${name}`, exact: true });
          const expectPoster = async () => {
            await expectBrowser(download).toHaveAttribute("href", /assistant-media\?/u);
            await expectBrowser(download).toHaveAttribute("download", name);
            await expectBrowser(play.locator("img")).toBeVisible();
            await expectBrowser(play).toHaveAttribute("title", name);
            await expectBrowser(gallery.locator("video")).toHaveCount(0);

            let bytes = 0;
            for (const range of requests.splice(0)) {
              const match = /^bytes=(\d+)-(\d+)$/u.exec(range ?? "");
              expect(match).not.toBeNull();
              bytes += Number(match?.[2]) - Number(match?.[1]) + 1;
            }
            expect(bytes).toBeLessThan(recording.length);
          };
          await expectPoster();
          await page.reload();
          await waitForControlUiGatewayReady(page);
          await expect.poll(() => requests.length).toBeGreaterThan(0);
          await expectPoster();
        });
      },
    });
  }, 120_000);
});
