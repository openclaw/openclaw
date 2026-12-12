import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator } from "playwright";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { attachmentImage } from "./chat-attachment-menu.test-support.ts";
import { expectAttachmentErrorToast } from "./chat-attachment-toast.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { themeConfigResponse } from "./theme-typography.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Attachment errors" });
const desktop = { width: 1280, height: 900 };
const mobileViewport = { width: 390, height: 844 };
const attachmentFile = (name: string, content: string | number) => ({
  name,
  mimeType: name.endsWith(".jpg") ? "image/jpeg" : "text/plain",
  buffer: typeof content === "number" ? Buffer.alloc(content) : Buffer.from(content),
});
async function expectToastPosition(toast: Locator, viewport: { width: number; height: number }) {
  const bounds = await toast.boundingBox();
  expect(bounds).not.toBeNull();
  // Inside the shell the center lane centers on the content column, not the window.
  const contentCenter = await toast.evaluate((element) => {
    const style = getComputedStyle(element);
    const nav = Number.parseFloat(style.getPropertyValue("--shell-nav-width")) || 0;
    const dock = Number.parseFloat(style.getPropertyValue("--shell-dock-reserve-right")) || 0;
    return nav + (window.innerWidth - nav - dock) / 2;
  });
  expect(bounds!.x + bounds!.width / 2).toBeCloseTo(contentCenter, 0);
  expect(bounds!.y).toBeLessThan(viewport.height / 4);
}

suite.define(() => {
  it.each([
    { locale: "zh-CN", viewport: desktop },
    { locale: "en", viewport: mobileViewport },
    { locale: "ar", viewport: desktop },
    { locale: "fa", viewport: mobileViewport },
  ])("keeps failed gallery images readable and retryable in $locale", ({ locale, viewport }) =>
    suite.withPage({ locale, viewport, colorScheme: "light" }, async ({ page }) => {
      await page.addInitScript((value) => {
        localStorage.setItem("openclaw.i18n.locale", value);
      }, locale);
      const source = "/api/chat/media/outgoing/agent%3Amain%3Amain/gallery-failure/full";
      let recover = false;
      let requests = 0;
      await page.route("**/api/chat/media/outgoing/**", async (route) => {
        requests++;
        await route.fulfill(
          recover
            ? { body: attachmentImage("image.png").buffer, contentType: "image/png" }
            : { status: 404, body: "Not Found" },
        );
      });
      const previews = await page.evaluate(() =>
        ["CAP", "STICKERS"].map((label, index) => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 256;
          const context = canvas.getContext("2d")!;
          context.fillStyle = index ? "#24385b" : "#d3ded1";
          context.fillRect(0, 0, 256, 256);
          context.fillStyle = index ? "#ffffff" : "#24352b";
          context.font = "bold 30px sans-serif";
          context.textAlign = "center";
          context.fillText(label, 128, 138);
          return { type: "image", url: canvas.toDataURL(), alt: label };
        }),
      );
      await installMockGateway(page, {
        methodResponses: { "config.get": themeConfigResponse("claw", "light") },
        historyMessages: [
          {
            role: "user",
            content: [
              ...previews,
              { type: "image", url: source, fileName: "image.png", mimeType: "image/png" },
              { type: "text", text: "Use these three images for the next design." },
            ],
          },
          { role: "assistant", content: "The reference images are attached above." },
        ],
      });
      await page.goto(suite.server.baseUrl + "chat");
      const gallery = page.locator(".chat-group.user .chat-message-images--gallery");
      const card = gallery.locator(".chat-image-frame--compact");
      const retry = card.locator(".chat-assistant-attachment-card__retry");
      await retry.waitFor();
      await expect.poll(() => page.locator("html").getAttribute("lang")).toBe(locale);
      const direction = locale === "ar" || locale === "fa" ? "rtl" : "ltr";
      await expect.poll(() => page.locator("html").getAttribute("dir")).toBe(direction);
      const reason = card.locator(".chat-assistant-attachment-card__status-reason");
      const title = card.locator(".chat-assistant-attachment-card__title");
      const menu = card.locator(".chat-image-actions");
      const frame = await takeControlUiScreenshotFrame(page, gallery, [retry], {
        elements: [card, reason, retry, title, menu],
        animations: "disabled",
      });
      await writeFile(path.join(suite.artifactDir, `gallery-failure-${locale}.png`), frame.png);
      await writeFile(
        path.join(suite.artifactDir, `gallery-failure-${locale}.json`),
        JSON.stringify(frame.elements.map(({ bounds }) => bounds)),
      );
      const [cardBounds, reasonBounds, retryBounds] = frame.elements.map(({ bounds }) => bounds);
      const menuBounds = frame.elements[4]!.bounds;
      // The title content must end before the physical-right menu, including in RTL.
      const titleRight = await title.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        return bounds.right - Number.parseFloat(getComputedStyle(element).paddingRight);
      });
      expect(titleRight).toBeLessThanOrEqual(menuBounds!.x);
      // The error uses the tile, not the filename's icon/menu gutter.
      expect(reasonBounds!.width).toBeGreaterThanOrEqual(cardBounds!.width - 28);
      expect(retryBounds!.x).toBeGreaterThanOrEqual(cardBounds!.x);
      expect(retryBounds!.x + retryBounds!.width).toBeLessThanOrEqual(
        cardBounds!.x + cardBounds!.width,
      );
      expect(await retry.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      if (direction === "ltr") {
        const label = retry.locator(".chat-assistant-attachment-card__action-label");
        expect(
          await label.evaluate((element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            return range.getClientRects().length;
          }),
        ).toBe(1);
      }
      const attempts = requests;
      recover = true;
      await retry.click();
      await expect.poll(() => requests).toBeGreaterThan(attempts);
      await expect.poll(() => gallery.locator(".chat-image-frame--compact").count()).toBe(0);
      await expect.poll(() => gallery.locator("img").count()).toBe(3);
    }),
  );

  it.each([
    ["chat", "desktop", desktop, "claw", "dark"],
    ["chat", "mobile", mobileViewport, "claw", "dark"],
    ["new", "mobile", mobileViewport, "claw", "dark"],
    ["chat", "desktop-light", desktop, "claw", "light"],
    ["chat", "mobile-beacon", mobileViewport, "beacon", "dark"],
  ] as const)(
    "rejects oversized files with a centered toast and preserves the %s composer on %s",
    (route, _device, viewport, theme, mode) =>
      suite.withPage(
        {
          viewport,
          isMobile: viewport.width === 390,
          hasTouch: viewport.width === 390,
          colorScheme: mode,
        },
        async ({ page }) => {
          const gateway = await installMockGateway(page, {
            attachmentMaxBytes: 1024,
            methodResponses: { "config.get": themeConfigResponse(theme, mode) },
            agentModel: "demo/model",
            models: [{ id: "model", name: "Demo", provider: "demo" }],
            historyMessages: [{ role: "assistant", content: "Ready for attachments." }],
          });
          await page.goto(suite.server.baseUrl + route);
          await expect
            .poll(() => page.locator("html").getAttribute("data-theme"))
            .toBe(theme === "claw" ? mode : theme);
          if (route === "chat") {
            await page.getByText("Ready for attachments.", { exact: true }).waitFor();
          }
          const composer = page.locator(".agent-chat__composer-combobox textarea").first();
          const input = page.locator(".agent-chat__file-input").first();
          const oversized = attachmentFile("holiday-photo.jpg", 2048);
          await input.setInputFiles(oversized);
          const toast = page.locator(".app-toast");
          await toast.waitFor();
          await expectAttachmentErrorToast(toast, theme === "beacon" ? 7 : 4.5);
          expect(await toast.locator(".app-toast__message").textContent()).toBe(
            "Over the size limit.",
          );
          expect(await toast.locator(".app-toast__description").textContent()).toBe(
            "Try a smaller file.",
          );
          await expectToastPosition(toast, viewport);
          expect(await toast.getAttribute("role")).toBe("alert");
          expect(await toast.getAttribute("aria-live")).toBe("assertive");
          expect(await composer.inputValue()).toBe("");
          expect(await page.locator(".chat-attachment-thumb").count()).toBe(0);
          expect(await page.locator(".chat-attachment-failures").count()).toBe(0);
          await toast.getByRole("button", { name: "Dismiss", exact: true }).click();
          await toast.waitFor({ state: "detached" });

          await composer.fill("Keep my draft and valid attachments.");
          await input.setInputFiles(attachmentFile("kept.txt", "keep"));
          await page.getByRole("button", { name: "Remove kept.txt", exact: true }).waitFor();
          await input.setInputFiles([oversized, attachmentFile("next.txt", "next")]);
          await toast.waitFor();
          await page.getByRole("button", { name: "Remove next.txt", exact: true }).waitFor();
          await expect
            .poll(() => page.locator('.chat-attachment-thumb[aria-busy="false"]').count())
            .toBe(2);
          expect(await composer.inputValue()).toBe("Keep my draft and valid attachments.");
          expect(
            await page.getByRole("button", { name: "Remove kept.txt", exact: true }).count(),
          ).toBe(1);
          expect(
            await page
              .getByRole("button", { name: "Remove holiday-photo.jpg", exact: true })
              .count(),
          ).toBe(0);
          expect(await page.locator(".chat-attachment-failures").count()).toBe(0);
          expect(await gateway.getRequests("chat.send")).toEqual([]);
          if (route === "chat") {
            await page.getByRole("button", { name: "Send message", exact: true }).click();
            const request = await gateway.waitForRequest("chat.send");
            expect(request.params).toMatchObject({
              message: "Keep my draft and valid attachments.",
              attachments: [{ fileName: "kept.txt" }, { fileName: "next.txt" }],
            });
          }
        },
      ),
  );
  it.each([
    { device: "desktop", viewport: desktop, mobile: false },
    { device: "mobile", viewport: mobileViewport, mobile: true },
  ])("reports a read failure only in a toast on $device", ({ viewport, mobile }) =>
    suite.withPage(
      { viewport, isMobile: mobile, hasTouch: mobile, colorScheme: "dark" },
      async ({ page }) => {
        await page.addInitScript(() => {
          const NativeFileReader = FileReader;
          window.FileReader = class extends NativeFileReader {
            override readAsDataURL(file: Blob) {
              if (file instanceof File && file.name === "unreadable.txt") {
                queueMicrotask(() => this.dispatchEvent(new ProgressEvent("error")));
              } else {
                super.readAsDataURL(file);
              }
            }
          };
        });
        const gateway = await installMockGateway(page, {
          historyMessages: [{ role: "assistant", content: "Ready for attachments." }],
        });
        await page.goto(suite.server.baseUrl + "chat");
        const composer = page.locator(".agent-chat__composer-combobox textarea");
        const send = page.getByRole("button", { name: "Send message", exact: true });
        const input = page.locator(".agent-chat__file-input");
        await composer.fill("Keep this draft after the read fails.");
        await input.setInputFiles(attachmentFile("unreadable.txt", "unreadable"));
        await expect.poll(() => send.isEnabled()).toBe(true);
        const toast = page.locator(".app-toast");
        await toast.getByText("Couldn’t attach this file.", { exact: true }).waitFor();
        expect(await toast.locator(".app-toast__description").textContent()).toBe(
          "Try adding it again.",
        );
        await expectAttachmentErrorToast(toast);
        await expectToastPosition(toast, viewport);
        expect(await page.locator(".chat-attachment-thumb").count()).toBe(0);
        expect(await page.locator(".chat-attachment-failures").count()).toBe(0);
        expect(await composer.inputValue()).toBe("Keep this draft after the read fails.");
        await input.setInputFiles(attachmentFile("valid.txt", "valid"));
        await page.getByRole("button", { name: "Remove valid.txt", exact: true }).waitFor();
        await expect.poll(() => send.isEnabled()).toBe(true);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
      },
    ),
  );
  it("downloads the original only on request when a preview is unavailable", () =>
    suite.withPage(
      { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
      async ({ page }) => {
        const id = crypto.randomUUID();
        const source = `/api/chat/media/outgoing/agent%3Amain%3Amain/${id}/full`;
        const artifactId = `artifact_managed_image_${id}`;
        const image = {
          type: "image",
          artifactId,
          url: source,
          alt: "Holiday photo",
          mimeType: "image/png",
          width: 1600,
          height: 1000,
        };
        const bytes = attachmentImage("original.png").buffer;
        const requests: string[] = [];
        await page.route("**/api/chat/media/outgoing/**", async (route) => {
          const variant = new URL(route.request().url()).pathname.split("/").at(-1)!;
          requests.push(variant);
          await route.fulfill(
            variant === "thumbnail"
              ? { status: 404, body: "Not Found" }
              : { body: bytes, contentType: "image/png" },
          );
        });
        await installMockGateway(page, {
          agentModel: "demo/model",
          models: [{ id: "model", name: "Demo", provider: "demo" }],
          historyMessages: [{ role: "assistant", content: [image], timestamp: 1 }],
          methodResponses: {
            "artifacts.download": {
              artifact: {
                id: artifactId,
                type: "image",
                title: "Holiday photo",
                mimeType: "image/png",
                download: { mode: "url" },
              },
              url: `${source}?mediaTicket=demo-ticket`,
            },
          },
        });
        await page.goto(suite.server.baseUrl + "chat");
        const card = page.locator(".chat-image-frame--compact");
        await card.waitFor({ state: "visible" });
        expect(requests).toEqual(["thumbnail"]);
        await card.getByRole("button", { name: "Image actions" }).click();
        const download = page.waitForEvent("download");
        await card.getByRole("menuitem", { name: "Download image" }).click();
        expect((await download).suggestedFilename()).toBe("Holiday photo.png");
        expect(requests).toEqual(["thumbnail", "full"]);
      },
    ));
});
