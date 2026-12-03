import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { getImageMetadata } from "openclaw/plugin-sdk/media-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../test-support.js";
import { createBrowserTool } from "./browser-tool.js";
import { createCdpFixture } from "./browser/cdp.test-support.js";
import type { BrowserActionPathResult } from "./browser/client-actions-types.js";
import { withChromiumPage } from "./browser/pw-chromium.test-support.js";
import { stopBrowserControlService } from "./control-service.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const servers = createCdpFixture({});
const test = it.runIf(process.env.OPENCLAW_BROWSER_SNAPSHOT_E2E === "1");
const html = `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;background:white}body{height:2200px}
button{position:absolute;left:1400px;top:800px;width:160px;height:80px;border:0;background:rgb(224,30,40);color:white;font:24px sans-serif}
output{font:24px sans-serif}</style><button id="target" onclick="document.querySelector('output').value='HIT'">Target</button><output>READY</output><script>
document.addEventListener('click', event => {
  document.querySelector('output').dataset.target = event.target.id || event.target.tagName;
});</script>`;

afterEach(async () => {
  await stopBrowserControlService();
  clearRuntimeConfigSnapshot();
  await servers.close();
});

test.each([
  { name: "dpr1-capped", dpr: 1 },
  { name: "dpr1-unscaled-playwright", dpr: 1, cap: 2400 },
  { name: "dpr2-capped", dpr: 2 },
  { name: "dpr2-playwright-labels", dpr: 2, labels: true },
])(
  "maps delivered screenshot pixels to a real target: $name",
  async (options) => {
    const server = await servers.listenHttp((_req, res) =>
      res.writeHead(200, { "Content-Type": "text/html" }).end(html),
    );
    await withChromiumPage(
      tempDirs.make("screenshot-coordinates-"),
      "",
      async ({ page, target }) => {
        await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
        setRuntimeConfigSnapshot({
          browser: {
            enabled: true,
            defaultProfile: "fixture",
            ssrfPolicy: { allowedHostnames: ["127.0.0.1"] },
            profiles: { fixture: { cdpUrl: target.cdpUrl, color: "#123456", attachOnly: true } },
          },
          agents: { defaults: options.cap ? { imageMaxDimensionPx: options.cap } : {} },
          tools: { media: { image: { enabled: false } } },
        });
        const tool = createBrowserTool({ agentId: "main" });
        const execute = (params: Record<string, unknown>) =>
          tool.execute("screenshot-proof", {
            target: "host",
            targetId: target.targetId,
            profile: "fixture",
            ...params,
          });
        if (options.labels) {
          // OpenClaw's device owner preserves DPR through its Playwright captures.
          await execute({ action: "emulate", device: "Desktop Chrome HiDPI" });
          // Resizing to a different viewport intentionally clears device emulation.
          // Keep the descriptor's 1280x720 CSS viewport and move the fixture into it.
          await page.locator("button").evaluate((button) => {
            button.style.left = "1120px";
            button.style.top = "600px";
            button.style.width = "80px";
            button.style.height = "40px";
          });
        }
        // Exercise native CDP and non-owned Playwright with page-overridden globals.
        if (options.cap) {
          await execute({ action: "act", request: { kind: "clickCoords", x: 0, y: 0 } });
        }
        if (!options.labels) {
          await page.evaluate(() => {
            Object.defineProperty(window, "innerWidth", { value: 960 });
            Object.defineProperty(window, "innerHeight", { value: 540 });
          });
        }
        const shot = await execute({ action: "screenshot", labels: options.labels });
        const image = shot.content.find((block) => block.type === "image");
        if (!image || image.type !== "image") {
          throw new Error("Missing screenshot image");
        }
        const buffer = Buffer.from(image.data, "base64");
        const pixels = await getImageMetadata(buffer);
        if (!pixels) {
          throw new Error("Cannot decode delivered image");
        }
        // Locate the button in the actual sanitized bytes, not its DOM box or annotations.
        const center = await page.evaluate(async ({ data, mimeType }) => {
          const img = new Image();
          img.src = `data:${mimeType};base64,${data}`;
          await img.decode();
          const canvas = document.createElement("canvas");
          canvas.width = img.width;
          canvas.height = img.height;
          const ctx = canvas.getContext("2d")!;
          ctx.drawImage(img, 0, 0);
          const rgba = ctx.getImageData(0, 0, img.width, img.height).data;
          let x = 0,
            y = 0,
            count = 0;
          for (let row = 0; row < img.height; row++) {
            for (let col = 0; col < img.width; col++) {
              const i = (row * img.width + col) * 4;
              if (rgba[i]! > 170 && rgba[i + 1]! < 90 && rgba[i + 2]! < 100) {
                x += col;
                y += row;
                count++;
              }
            }
          }
          return { x: Math.round(x / count), y: Math.round(y / count) };
        }, image);
        const click = async (x: number, y: number) => {
          await page.locator("output").evaluate((output) => {
            output.textContent = "READY";
            delete output.dataset.target;
          });
          await execute({ action: "act", request: { kind: "clickCoords", x, y } });
          return {
            outcome: await page.locator("output").textContent(),
            target: await page.locator("output").getAttribute("data-target"),
          };
        };
        const rawHit = await click(center.x, center.y);
        const text = shot.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n");
        // The conversion must be recoverable from model-visible text and final image alone.
        const viewport = /Viewport: (\d+)x(\d+) CSS pixels/.exec(text);
        expect(viewport).not.toBeNull();
        const width = Number(viewport?.[1]);
        const height = Number(viewport?.[2]);
        const converted = {
          x: Math.round((center.x * width) / pixels.width),
          y: Math.round((center.y * height) / pixels.height),
        };
        const convertedHit = await click(converted.x, converted.y);
        const details = shot.details as BrowserActionPathResult;
        const expectedViewport = options.labels
          ? { width: 1280, height: 720 }
          : { width: 1920, height: 1080 };
        expect(await page.evaluate(() => devicePixelRatio)).toBe(options.dpr);
        expect({ width, height }).toEqual(expectedViewport);
        expect(pixels).toEqual(
          options.cap ? { width: 1920, height: 1080 } : { width: 1200, height: 675 },
        );
        expect(rawHit).toEqual(
          options.cap ? { outcome: "HIT", target: "target" } : { outcome: "READY", target: "BODY" },
        );
        expect(convertedHit).toEqual({ outcome: "HIT", target: "target" });
        expect(text).toContain(`x * ${width} / imageWidth, y * ${height} / imageHeight`);
        expect(text).toContain(`Image returned: ${pixels.width}x${pixels.height} pixels`);
        if (options.labels) {
          const saved = await getImageMetadata(await fs.readFile(details.path));
          expect(saved).toEqual({ width: 2000, height: 1125 });
          // Neither the saved capture's size nor DPR describes the delivered image.
          for (const wrong of [
            { x: Math.round((center.x * width) / 2000), y: Math.round((center.y * height) / 1125) },
            { x: Math.round(center.x / options.dpr), y: Math.round(center.y / options.dpr) },
          ]) {
            expect(await click(wrong.x, wrong.y)).toEqual({ outcome: "READY", target: "BODY" });
          }
          const annotation = details.annotations?.find(({ name }) => name === "Target");
          expect(annotation?.ref).toBeTruthy();
          expect(details.labels).toBe(true);
          await page.locator("output").evaluate((output) => {
            output.textContent = "READY";
          });
          await execute({ action: "act", request: { kind: "click", ref: annotation!.ref } });
          expect(await page.locator("output").textContent()).toBe("HIT");
          expect(await page.locator("output").getAttribute("data-target")).toBe("target");
          // Other crop/full-page/zoom modes are covered at the real capture route.
          const crop = await execute({ action: "screenshot", ref: annotation!.ref, labels: true });
          expect(crop.content.some((block) => block.type === "image")).toBe(true);
          expect(crop.details).not.toHaveProperty("viewport");
          expect(crop.content).toContainEqual({
            type: "text",
            text: expect.stringContaining("No viewport coordinate mapping"),
          });
        }
      },
      { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: options.dpr },
    );
  },
  60_000,
);
