import { readFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { openFromForeground, scenario } from "./command-palette.test-support.ts";
import {
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Client-side video compression" });
const video = readFileSync(new URL("./fixtures/video-poster.mp4", import.meta.url));
const oversized = Buffer.concat([video, Buffer.alloc(256 * 1024)]);
const limit = 128 * 1024;
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const upload = (page: Page, name: string, buffer = oversized) =>
  page
    .locator(".agent-chat__file-input")
    .first()
    .setInputFiles({ name, mimeType: "video/mp4", buffer });

suite.define(() => {
  it("distinguishes same-name retries and keeps the selected attachment after removal", () =>
    suite.withPage({ viewport: { width: 390, height: 844 } }, async ({ page, context }) => {
      const gateway = await installMockGateway(page, { attachmentMaxBytes: limit });
      const release = Promise.withResolvers<void>();
      let workerRequests = 0;
      await context.route("**/chat-attachment-video.worker-*.js", async (route) => {
        if (++workerRequests === 3) {
          await release.promise;
        }
        await route.fulfill({
          contentType: "text/javascript",
          body: 'self.onmessage = () => self.postMessage({ type: "error", reason: "failed" });',
        });
      });
      await page.goto(suite.server.baseUrl + "chat");
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      const draft = "Review both clips.";
      await composer.fill(draft);
      const tiles = page.locator(".chat-attachment-thumb--video");
      const failure = "Couldn’t compress this video. Try again.";
      for (const [index, input] of [
        oversized,
        Buffer.concat([oversized, Buffer.of(1)]),
      ].entries()) {
        await upload(page, "clip.mp4", input);
        await tiles.nth(index).getByRole("button", { name: "Compress to fit" }).click();
        await tiles.nth(index).getByText(failure, { exact: true }).waitFor();
      }
      const one = "Retry compression for attachment 1 of 2: clip.mp4";
      const two = "Retry compression for attachment 2 of 2: clip.mp4";
      expect(await tiles.nth(0).ariaSnapshot()).toContain('button "' + one + '"');
      expect(await tiles.nth(1).ariaSnapshot()).toContain('button "' + two + '"');
      try {
        const target = button(page, two);
        await target.focus();
        await target.press("Enter");
        await expect.poll(() => workerRequests).toBe(3);
        expect(await tiles.nth(1).getByRole("status").textContent()).toContain("Compressing");
        expect(await tiles.nth(0).getByRole("status").textContent()).toBe(failure);
        expect(await button(page, one).isEnabled()).toBe(true);
        expect(await button(page, "Send message").isDisabled()).toBe(true);
        await tiles.nth(0).getByRole("button", { name: "Remove clip.mp4" }).click();
        expect(await tiles.count()).toBe(1);
        expect(await tiles.first().getByRole("status").textContent()).toContain("Compressing");
      } finally {
        release.resolve();
      }
      await button(page, "Retry compression: clip.mp4").waitFor();
      expect(await composer.inputValue()).toBe(draft);
      expect(await gateway.getRequests("chat.send")).toEqual([]);
    }));

  it("explains an oversized video before compression and sends only the prepared copy", () =>
    suite.withPage(
      { viewport: { width: 1280, height: 900 }, colorScheme: "dark" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          ...scenario({
            "sessions.create": { key: "agent:main:dashboard:video", runStarted: true },
          }),
          attachmentMaxBytes: limit,
        });
        const { palette, input } = await openFromForeground(page, suite.server.baseUrl);
        await input.fill("Review this screen recording.");
        await input.evaluate((element, data) => {
          const dataTransfer = new DataTransfer();
          dataTransfer.items.add(
            new File([Uint8Array.fromBase64(data)], "Screen recording.mp4", { type: "video/mp4" }),
          );
          element.dispatchEvent(
            new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }),
          );
        }, oversized.toString("base64"));
        const compress = button(page, "Compress to fit");
        await compress.waitFor();
        const inputBounds = await input.boundingBox();
        await input.press("ControlOrMeta+Enter");
        const notice = palette.locator(".cmd-palette__creation-error");
        await notice.waitFor();
        await page.screenshot({
          path: path.join(suite.artifactDir, "video-offer.png"),
          animations: "disabled",
        });
        const noticeBox = (await notice.boundingBox())!;
        expect(noticeBox.y).toBeGreaterThanOrEqual(0);
        expect(noticeBox.y + noticeBox.height).toBeLessThanOrEqual(inputBounds!.y);
        expect(await input.boundingBox()).toEqual(inputBounds);
        expect(await input.evaluate((element) => element === document.activeElement)).toBe(true);
        expect(await notice.textContent()).toBe(
          "Video is too large to send. Compress a copy or remove it.",
        );
        await page.setViewportSize({ width: 390, height: 844 });
        await page.screenshot({
          path: path.join(suite.artifactDir, "video-offer-mobile.png"),
          animations: "disabled",
        });
        const narrowBox = (await notice.boundingBox())!;
        expect(narrowBox.x).toBeGreaterThanOrEqual(0);
        expect(narrowBox.x + narrowBox.width).toBeLessThanOrEqual(390);
        expect(narrowBox.y).toBeGreaterThanOrEqual(0);
        expect(narrowBox.y + narrowBox.height).toBeLessThanOrEqual((await input.boundingBox())!.y);
        const compression = await holdModuleResponse(page, /chat-attachment-video-[^/]+\.js$/u);
        await compress.click();
        await compression.request;
        await notice.filter({ hasText: "Compressing video…" }).waitFor();
        const start = button(page, "Start new session in background");
        expect(await start.isDisabled()).toBe(true);
        expect(await gateway.getRequests("sessions.create")).toEqual([]);
        compression.release();
        await expect.poll(() => start.isEnabled()).toBe(true);
        expect(await gateway.getRequests("sessions.create")).toEqual([]);
        await start.click();
        const request = await gateway.waitForRequest("sessions.create");
        expect(request.params).toMatchObject({
          message: "Review this screen recording.",
          attachments: [{ fileName: expect.stringMatching(/^Screen recording\.(mp4|webm)$/u) }],
        });
        const { attachments } = request.params as { attachments: Array<{ content: string }> };
        expect(Buffer.from(attachments[0]!.content, "base64").length).toBeGreaterThan(0);
        expect(Buffer.from(attachments[0]!.content, "base64").length).toBeLessThanOrEqual(limit);
      },
    ));

  it("contains the mobile offer, loads the encoder only after consent, and sends a playable copy", () =>
    suite.withPage(
      { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
      async ({ page }) => {
        const requests: string[] = [];
        page.on("request", (request) => requests.push(request.url()));
        const encoderRequests = () =>
          requests.filter((url) => /chat-attachment-video|mediabunny/u.test(url));
        const gateway = await installMockGateway(page, { attachmentMaxBytes: limit });
        await page.goto(suite.server.baseUrl + "chat");
        const composer = page.locator(".agent-chat__composer-combobox textarea");
        const send = button(page, "Send message");
        await composer.fill("A synthetic screen recording.");
        await upload(page, "small.mp4", video);
        await button(page, "Remove small.mp4").waitFor();
        expect(encoderRequests()).toEqual([]);
        const basename = "ScreenRecording_10-21-2026 09-53-48_1";
        await upload(page, basename + ".mp4");
        const compress = button(page, "Compress to fit");
        await compress.waitFor();
        expect(await send.isDisabled()).toBe(true);
        expect(await send.getAttribute("aria-busy")).toBe("false");
        expect(await page.locator(".chat-attachments-status").textContent()).toContain(
          "Compress a copy or remove it.",
        );
        expect(encoderRequests()).toEqual([]);
        const normal = page
          .locator(".chat-attachment-thumb")
          .filter({ has: button(page, "Remove small.mp4") });
        const offer = page.locator(".chat-attachment-thumb").filter({ has: compress });
        await normal.locator(".chat-attachment-file").waitFor();
        const normalBox = (await normal.boundingBox())!;
        const offerBox = (await offer.boundingBox())!;
        expect(offerBox).toMatchObject({ y: normalBox.y, height: normalBox.height });
        const removeIcon = ".chat-attachment-remove svg";
        expect((await offer.locator(removeIcon).boundingBox())?.width).toBe(
          (await normal.locator(removeIcon).boundingBox())?.width,
        );
        expect(
          await offer.locator(".chat-attachment-file__name").evaluate((node) => ({
            clipped: node.scrollWidth > node.clientWidth,
            contained:
              node.getBoundingClientRect().right <=
              node.closest(".chat-attachment-thumb")!.getBoundingClientRect().right,
            text: node.textContent,
          })),
        ).toEqual({ clipped: true, contained: true, text: basename + ".mp4" });
        await button(page, "Remove small.mp4").click();
        expect(await offer.count()).toBe(1);
        await compress.click();
        const draft = "Editable during preparation.";
        await composer.fill(draft);
        await composer.press("End");
        await composer.press("!");
        expect(await composer.inputValue()).toBe(draft + "!");
        const ime = await page.context().newCDPSession(page);
        await ime.send("Input.imeSetComposition", {
          text: "入力",
          selectionStart: 2,
          selectionEnd: 2,
        });
        await page.locator(".chat-attachment-thumb--preparation").waitFor({ state: "detached" });
        expect(await composer.evaluate((element) => element === document.activeElement)).toBe(true);
        expect(await composer.inputValue()).toBe(draft + "!入力");
        await ime.send("Input.insertText", { text: "入力" });
        await ime.detach();
        expect(encoderRequests().length).toBeGreaterThan(0);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        await send.click();
        const request = await gateway.waitForRequest("chat.send");
        const params = request.params as {
          attachments: Array<{ content: string; mimeType: string; fileName: string }>;
        };
        const output = params.attachments[0]!;
        expect([basename + ".mp4", basename + ".webm"]).toContain(output.fileName);
        const bytes = Buffer.from(output.content, "base64");
        expect(bytes.length).toBeGreaterThan(0);
        expect(bytes.length).toBeLessThanOrEqual(limit);
        const playback = await page.evaluate(async (attachment) => {
          const decoded = Uint8Array.from(atob(attachment.content), (char) => char.charCodeAt(0));
          const url = URL.createObjectURL(new Blob([decoded], { type: attachment.mimeType }));
          const player = document.createElement("video");
          player.muted = true;
          player.src = url;
          try {
            await player.play();
            const { videoWidth: width, videoHeight: height, duration } = player;
            return { width, height, duration };
          } finally {
            player.pause();
            player.removeAttribute("src");
            player.load();
            URL.revokeObjectURL(url);
          }
        }, output);
        expect(playback).toMatchObject({ width: 320, height: 180 });
        expect(playback.duration).toBeCloseTo(1, 1);
      },
    ));

  it("explains invalid media and unavailable browser codecs without sending on mobile", () =>
    suite.withPage(
      {
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        colorScheme: "dark",
      },
      async ({ page, context }) => {
        const gateway = await installMockGateway(page, { attachmentMaxBytes: limit });
        let unavailable = true;
        await context.route("**/chat-attachment-video.worker-*.js", async (route) => {
          const response = await route.fetch();
          await route.fulfill({
            response,
            body:
              (unavailable ? "globalThis.VideoEncoder = undefined;\n" : "") +
              (await response.text()),
          });
        });
        await page.goto(suite.server.baseUrl + "chat");
        const composer = page.locator(".agent-chat__composer-combobox textarea");
        const draft = "Keep this draft.";
        await composer.fill(draft);
        const expectError = async (name: string, error: string) => {
          await expect.poll(() => button(page, "Send message").isEnabled()).toBe(true);
          const tile = page
            .locator(".chat-attachment-thumb--error")
            .filter({ has: button(page, `Remove ${name}`) });
          const status = tile.getByRole("status");
          await status.waitFor();
          expect(await status.count()).toBe(1);
          expect(await status.textContent()).toBe(error);
          const bounds = await status.boundingBox();
          expect(bounds?.width).toBeGreaterThan(8);
          expect(bounds?.height).toBeGreaterThan(8);
          const retryName = `Retry compression: ${name}`;
          const retry = tile.getByRole("button", { name: retryName, exact: true });
          await retry.waitFor();
          expect(await button(page, retryName).count()).toBe(1);
          expect(await retry.textContent()).toBe("Retry compression");
          expect(await page.locator(".app-toast").count()).toBe(0);
          expect(await composer.inputValue()).toBe(draft);
        };
        await upload(page, "invalid.mp4", Buffer.alloc(256 * 1024));
        await button(page, "Compress to fit").click();
        const invalidReason = "Couldn’t compress this video. Try again.";
        await expectError("invalid.mp4", invalidReason);
        await upload(page, "unsupported.mp4");
        await button(page, "Compress to fit").click();
        await expectError(
          "unsupported.mp4",
          "This browser can’t compress this video. Attach a smaller video instead.",
        );
        expect(await page.locator(".chat-attachment-thumb--error").count()).toBe(2);
        expect(await button(page, "Retry compression").count()).toBe(0);
        unavailable = false;
        await button(page, "Retry compression: unsupported.mp4").click();
        const removeUnsupported = button(page, "Remove unsupported.mp4");
        await page
          .locator(".chat-attachment-thumb--preparation")
          .filter({ has: removeUnsupported })
          .waitFor({ state: "detached" });
        await removeUnsupported.waitFor();
        await expectError("invalid.mp4", invalidReason);
        expect(await page.locator(".chat-attachment-thumb--error").count()).toBe(1);
        await button(page, "Remove invalid.mp4").click();
        expect(await page.locator(".chat-attachment-thumb--error").count()).toBe(0);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        expect(await button(page, "Send message").isEnabled()).toBe(true);
      },
    ));
});
