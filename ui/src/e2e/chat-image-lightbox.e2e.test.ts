import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserContextOptions, Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { finishElementAnimations } from "../test-helpers/animations.ts";
import { openChatPanels } from "../test-helpers/chat-layout-menu.ts";
import { mediaTicketPayload } from "../test-helpers/control-ui-attachment-fixtures.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  exactButton,
  newChatPage,
  chatMessage,
  scrollChatThreadToTop,
} from "./chat-flow.test-support.ts";
import { polledAttribute, polledText } from "./chat-presentation.test-support.ts";
import { openChatSidePanelType } from "./chat-side-panel.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI image lightbox",
  trackBrowserContexts: true,
  unavailableMessage: (executablePath) => `Playwright Chromium is unavailable at ${executablePath}`,
});
const expectLoadedImage = (image: Locator) =>
  expect
    .poll(() =>
      image.evaluate((element) =>
        element instanceof HTMLImageElement && element.complete ? element.naturalWidth : 0,
      ),
    )
    .toBeGreaterThan(0);
const loadedMedia = (image: Locator) =>
  expect.poll(() =>
    image.evaluate((element) => {
      if (!(element instanceof HTMLImageElement && element.complete && element.naturalWidth > 0)) {
        return null;
      }
      const params = new URL(element.currentSrc).searchParams;
      return { source: params.get("source"), width: params.get("width") };
    }),
  );
const expectFocused = (element: Locator) =>
  expect.poll(() => element.evaluate((node) => node.matches(":focus"))).toBe(true);
const newPage = (options: BrowserContextOptions = {}) =>
  newChatPage(suite, {
    locale: "en-US",
    serviceWorkers: "block",
    viewport: { height: 900, width: 1440 },
    ...options,
  });
const imageDataUrls = (page: Page, sizes: ReadonlyArray<readonly [number, number]>) =>
  page.evaluate(
    (dimensions) =>
      dimensions.map(([width, height], index) => {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const drawing = canvas.getContext("2d")!;
        drawing.fillStyle = `rgb(${index * 30}, 50, 80)`;
        drawing.fillRect(0, 0, width, height);
        return canvas.toDataURL("image/png");
      }),
    sizes,
  );
// A synthetic dashboard gives failure/fallback captures recognizable image content.
const reviewImageDataUrl = (page: Page) =>
  page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 800;
    canvas.height = 480;
    const draw = canvas.getContext("2d")!;
    draw.fillStyle = "#f3f5f9";
    draw.fillRect(0, 0, 800, 480);
    draw.fillStyle = "#17253e";
    draw.fillRect(0, 0, 800, 64);
    draw.fillStyle = "white";
    draw.font = "bold 22px sans-serif";
    draw.fillText("Release quality dashboard", 28, 39);
    draw.fillStyle = "#42526c";
    draw.font = "14px sans-serif";
    draw.fillText("Synthetic preview · Weekly validation", 28, 96);
    ["Passed  128", "Needs review  3", "Coverage  94%"].forEach((label, index) => {
      draw.fillStyle = "white";
      draw.fillRect(28 + index * 252, 116, 236, 72);
      draw.fillStyle = "#17253e";
      draw.font = "bold 19px sans-serif";
      draw.fillText(label, 44 + index * 252, 159);
    });
    draw.fillStyle = "white";
    draw.fillRect(28, 208, 740, 244);
    draw.fillStyle = "#42526c";
    draw.font = "16px sans-serif";
    draw.fillText("Successful checks by day", 48, 240);
    [78, 108, 94, 132, 150, 142, 166].forEach((height, index) => {
      draw.fillStyle = "#326bd1";
      draw.fillRect(74 + index * 96, 418 - height, 52, height);
      draw.fillStyle = "#42526c";
      draw.font = "12px sans-serif";
      draw.fillText(
        ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][index]!,
        87 + index * 96,
        438,
      );
    });
    return canvas.toDataURL("image/png");
  });

// Separate turns outgrow one viewport, and transcript rows mount only near it.
async function revealImage(page: Page, image: string | Locator) {
  const tile = typeof image === "string" ? exactButton(page, `Open image ${image}`) : image;
  await scrollChatThreadToTop(page);
  await expect
    .poll(async () => {
      if ((await tile.count()) > 0) {
        return true;
      }
      await page.mouse.wheel(0, 400);
      return false;
    })
    .toBe(true);
  await tile.scrollIntoViewIfNeeded();
  return tile;
}
const counterValue = (counter: Locator) =>
  expect.poll(async () => (await counter.textContent())?.trim());
async function installImageGalleries(page: Page) {
  const images = await imageDataUrls(
    page,
    Array.from({ length: 5 }, (_, index) =>
      index % 2 ? ([360, 640] as const) : ([720, 400] as const),
    ),
  );
  const gateway = await installMockGateway(page, {
    // Separate response turns still share the loaded thread gallery.
    historyMessages: [1, 2, 5].flatMap((count) => [
      chatMessage("user", `Show ${count}`, { timestamp: 1_800_000_000_000 + count * 2 }),
      {
        role: "assistant",
        content: images.slice(0, count).map((url, index) => ({
          type: "image",
          url,
          alt: `Gallery ${count} image ${index + 1}`,
        })),
        timestamp: 1_800_000_000_001 + count * 2,
      },
    ]),
  });
  await page.goto(`${suite.server.baseUrl}chat`);
  await gateway.waitForRequest("sessions.messages.subscribe");
}

suite.define(() => {
  it("opens transcript and sidebar images in one accessible modal", async () => {
    const banner = await readFile(path.join(process.cwd(), "docs/assets/openclaw-banner-dark.png"));
    const bannerBase64 = banner.toString("base64");
    const page = await newPage();
    const artifact = {
      id: "artifact-image-lightbox",
      mimeType: "image/png",
      sizeBytes: banner.byteLength,
      title: "openclaw-banner.png",
      type: "image",
    };
    const gateway = await installMockGateway(page, {
      historyMessages: [
        {
          role: "assistant",
          content: [
            {
              type: "image",
              url: `data:image/png;base64,${bannerBase64}`,
              alt: "OpenClaw banner",
            },
          ],
          timestamp: Date.now(),
        },
      ],
      methodResponses: {
        "artifacts.list": {
          artifacts: [{ ...artifact, download: { mode: "bytes" } }],
        },
        "artifacts.download": {
          artifact,
          data: bannerBase64,
          encoding: "base64",
        },
        "sessions.files.list": {
          browser: { entries: [], path: "" },
          files: [],
          root: "/workspace",
          sessionKey: "main",
        },
      },
    });

    await page.goto(`${suite.server.baseUrl}chat`);
    await gateway.waitForRequest("sessions.messages.subscribe");

    const transcriptTrigger = page.getByRole("button", { name: "Open image OpenClaw banner" });
    await transcriptTrigger.waitFor({ state: "visible", timeout: 10_000 });
    const transcriptImage = transcriptTrigger.getByRole("img");
    const contextMenu = await transcriptImage.evaluateHandle((image) => {
      const observed: { event: Event | null } = { event: null };
      image.addEventListener("contextmenu", (event) => (observed.event = event), { once: true });
      return observed;
    });
    try {
      await transcriptImage.click({ button: "right" });
      await expect
        .poll(() => contextMenu.evaluate(({ event }) => event?.defaultPrevented))
        .toBe(false);
    } finally {
      await contextMenu.dispose();
    }
    expect(await page.locator(".chat-reply-context-menu").count()).toBe(0);
    await page.keyboard.press("Escape");
    await transcriptTrigger.click();

    const dialog = page.getByRole("dialog", { name: "Image preview: OpenClaw banner" });
    await dialog.waitFor({ state: "visible" });
    const closeButton = page.getByRole("button", { name: "Close image preview" });
    const downloadImage = exactButton(page, "Download image");
    await downloadImage.waitFor({ state: "visible" });
    expect(await page.getByRole("link", { name: "Open in new tab" }).count()).toBe(0);
    const readControlContrast = () =>
      page.locator("openclaw-image-lightbox").evaluate((lightbox) => {
        return [".download-image", ".close", '[aria-label="Zoom in"]'].map((selector) => {
          const style = getComputedStyle(lightbox.querySelector(selector)!);
          return {
            backdropFilter: style.backdropFilter,
            backgroundColor: style.backgroundColor,
            borderWidth: style.borderWidth,
            color: style.color,
          };
        });
      });
    for (const [theme, backgroundColor] of [
      ["dark", "rgba(255, 255, 255, 0.16)"],
      ["light", "rgba(12, 16, 24, 0.64)"],
    ] as const) {
      await page.evaluate(
        (mode) => document.documentElement.setAttribute("data-theme-mode", mode),
        theme,
      );
      await expect.poll(readControlContrast).toEqual(
        Array.from({ length: 3 }, () =>
          expect.objectContaining({
            backdropFilter: expect.stringContaining("blur(16px)"),
            backgroundColor,
            borderWidth: "0px",
            color: "rgb(255, 255, 255)",
          }),
        ),
      );
    }
    await page.evaluate(() => document.documentElement.setAttribute("data-theme-mode", "dark"));
    const focusIsInsideLightbox = () =>
      page.locator("openclaw-image-lightbox").evaluate((lightbox) => {
        let active: Element | null = document.activeElement;
        while (active instanceof HTMLElement && active.shadowRoot?.activeElement) {
          active = active.shadowRoot.activeElement;
        }
        let node: Node | null = active;
        while (node) {
          if (node === lightbox) {
            return true;
          }
          const root = node.getRootNode();
          node = root instanceof ShadowRoot ? root.host : node.parentNode;
        }
        return false;
      });
    await expectFocused(closeButton);
    const displayedImage = page.getByAltText("OpenClaw banner").last();
    await expectLoadedImage(displayedImage);
    await page
      .locator("openclaw-image-lightbox openclaw-modal-dialog > dialog")
      .evaluate(finishElementAnimations);
    const desktopBox = await page.locator("openclaw-image-lightbox .lightbox").boundingBox();
    const viewport = page.viewportSize();
    expect(desktopBox).toMatchObject({
      x: 0,
      y: 0,
      width: viewport?.width,
      height: viewport?.height,
    });
    const requestedDownload = page.waitForEvent("download");
    await downloadImage.click();
    expect((await requestedDownload).suggestedFilename()).toBe("OpenClaw banner.png");
    await closeButton.focus();
    await page.keyboard.press("Tab");
    await expect.poll(focusIsInsideLightbox).toBe(true);
    await page.keyboard.press("Shift+Tab");
    await expect.poll(focusIsInsideLightbox).toBe(true);
    await page.keyboard.press("Escape");
    await expect.poll(() => dialog.count()).toBe(0);
    await expectFocused(transcriptTrigger);

    await openChatSidePanelType(page, "Files");
    const artifactRow = page
      .locator(".workspace-desktop")
      .getByRole("button", { name: "openclaw-banner.png", exact: true });
    await artifactRow.waitFor({ state: "visible", timeout: 10_000 });
    await artifactRow.click();
    const sidebarTrigger = page
      .getByRole("button", { name: "Open image openclaw-banner.png", exact: true })
      .filter({ has: page.getByRole("img", { name: "openclaw-banner.png", exact: true }) });
    await sidebarTrigger.waitFor({ state: "visible", timeout: 10_000 });

    await sidebarTrigger.click();
    const sidebarDialog = page.getByRole("dialog", {
      name: "Image preview: openclaw-banner.png",
    });
    await sidebarDialog.waitFor({ state: "visible" });
    await page.getByRole("button", { name: "Close image preview" }).click();
    await expect.poll(() => sidebarDialog.count()).toBe(0);
    await expectFocused(sidebarTrigger);

    await page.setViewportSize({ height: 844, width: 390 });
    await openChatPanels(page, "mobile");
    await sidebarTrigger.click();
    await sidebarDialog.waitFor({ state: "visible" });
    await page
      .locator("openclaw-image-lightbox openclaw-modal-dialog > dialog")
      .evaluate(finishElementAnimations);
    await page.locator("openclaw-image-lightbox").evaluate((lightbox) => {
      lightbox.style.setProperty("--safe-area-top", "18px");
      lightbox.style.setProperty("--safe-area-right", "12px");
      lightbox.style.setProperty("--safe-area-bottom", "22px");
      lightbox.style.setProperty("--safe-area-left", "12px");
      lightbox.setAttribute(
        "src",
        "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='600' height='1200'%3E%3Crect width='600' height='1200' fill='%2386a5ff'/%3E%3C/svg%3E",
      );
    });
    await expect
      .poll(() =>
        page
          .locator("openclaw-image-lightbox .image")
          .evaluate((image) =>
            image instanceof HTMLImageElement && image.complete ? image.naturalHeight : 0,
          ),
      )
      .toBe(1200);
    const mobileBox = await page.locator("openclaw-image-lightbox .lightbox").boundingBox();
    const mobileImage = page.locator("openclaw-image-lightbox .image");
    const readMobileLayout = () =>
      page.locator("openclaw-image-lightbox .stage").evaluate((stage) => {
        const root = stage.closest("openclaw-image-lightbox");
        const image = stage.querySelector("img");
        const header = root?.querySelector(".header");
        const controls = root?.querySelector(".zoom-controls");
        if (!image || !header || !controls) {
          throw new Error("missing lightbox geometry");
        }
        const rect = (element: Element) => {
          const box = element.getBoundingClientRect();
          return { bottom: box.bottom, left: box.left, right: box.right, top: box.top };
        };
        const imageBox = rect(image);
        const stageBox = rect(stage);
        const overlaps = (other: ReturnType<typeof rect>) =>
          Math.min(imageBox.right, other.right) > Math.max(imageBox.left, other.left) &&
          Math.min(imageBox.bottom, other.bottom) > Math.max(imageBox.top, other.top);
        return {
          image: imageBox,
          stage: stageBox,
          overlapsControls: overlaps(rect(controls)),
          overlapsHeader: overlaps(rect(header)),
        };
      });
    const mobileImageLayout = await readMobileLayout();
    const mobileViewport = await page.evaluate(() => ({
      height: window.innerHeight,
      width: window.innerWidth,
    }));
    expect(mobileBox?.width).toBeCloseTo(mobileViewport.width, 0);
    expect(mobileBox?.height).toBeCloseTo(mobileViewport.height, 0);
    expect(mobileImageLayout.image.left).toBeGreaterThanOrEqual(mobileImageLayout.stage.left);
    expect(mobileImageLayout.image.right).toBeLessThanOrEqual(mobileImageLayout.stage.right);
    expect(mobileImageLayout.image.top).toBeGreaterThanOrEqual(mobileImageLayout.stage.top);
    expect(mobileImageLayout.image.bottom).toBeLessThanOrEqual(mobileImageLayout.stage.bottom);
    expect(mobileImageLayout).toMatchObject({ overlapsHeader: false, overlapsControls: false });
    await page.setViewportSize({ height: 500, width: 932 });
    const landscapeLayout = await readMobileLayout();
    expect(landscapeLayout).toMatchObject({ overlapsHeader: false, overlapsControls: false });
    await page.setViewportSize({ height: 844, width: 390 });
    const readMobileScale = () =>
      mobileImage.evaluate((image) =>
        Number(new DOMMatrixReadOnly(getComputedStyle(image).transform).a.toFixed(2)),
      );
    await mobileImage.dblclick();
    await expect.poll(readMobileScale).toBeGreaterThan(1);
    await page.getByRole("button", { name: "Reset zoom" }).click();
    await expect.poll(readMobileScale).toBe(1);
    await page.getByRole("button", { name: "Zoom in" }).click();
    await expect.poll(readMobileScale).toBeGreaterThan(1);
    const zoomedImageBox = await mobileImage.boundingBox();
    expect((zoomedImageBox?.x ?? 0) + (zoomedImageBox?.width ?? 0)).toBeGreaterThan(0);
    expect((zoomedImageBox?.y ?? 0) + (zoomedImageBox?.height ?? 0)).toBeGreaterThan(0);
    expect(zoomedImageBox?.x ?? mobileViewport.width).toBeLessThan(mobileViewport.width);
    expect(zoomedImageBox?.y ?? mobileViewport.height).toBeLessThan(mobileViewport.height);
    await page.keyboard.press("Escape");
    await expect.poll(() => sidebarDialog.count()).toBe(0);
  });

  it("navigates inbound MEDIA renditions in their message after history reload", async () => {
    // Don't let the outgoing crossfade keep the neighboring image alive during GC.
    const page = await newPage({ reducedMotion: "reduce" });
    const names = ["before", "after", "hover"];
    const images = (
      await imageDataUrls(
        page,
        names.map(() => [800, 480] as const),
      )
    ).map((dataUrl) => dataUrl.split(",")[1]!);
    const sources = names.map((name) => "media://inbound/" + name + ".png");
    const mediaRequests: { source: string; variant: string | null; width: string | null }[] = [];
    const metadataSources: string[] = [];
    const renditionSources = () =>
      mediaRequests.filter((request) => request.width === "1920").map((request) => request.source);
    await page.route("**/__openclaw__/assistant-media?**", async (route) => {
      const url = new URL(route.request().url());
      const index = sources.indexOf(url.searchParams.get("source") ?? "");
      expect(index).toBeGreaterThanOrEqual(0);
      if (url.searchParams.get("meta") === "1") {
        metadataSources.push(sources[index]!);
        await route.fulfill({
          json: mediaTicketPayload("gallery-proof", 300_000),
        });
      } else {
        expect(url.searchParams.get("mediaTicket")).toBe("gallery-proof");
        mediaRequests.push({
          source: sources[index]!,
          variant: url.searchParams.get("variant"),
          width: url.searchParams.get("width"),
        });
        await route.fulfill({
          contentType: "image/png",
          body: Buffer.from(images[index]!, "base64"),
        });
      }
    });
    const gateway = await installMockGateway(page, {
      historyMessages: [
        chatMessage(
          "assistant",
          "Three image attachments in one reply.\n\n" +
            sources.map((source) => "MEDIA:" + source).join("\n"),
          { timestamp: 1_800_000_000_000 },
        ),
      ],
    });
    await page.goto(suite.server.baseUrl + "chat");
    await gateway.waitForRequest("sessions.messages.subscribe");
    const trigger = exactButton(page, "Open image before.png");
    const lightbox = page.locator("openclaw-image-lightbox");
    const image = lightbox.locator(".image");
    const protocol = await page.context().newCDPSession(page);
    for (const reloaded of [false, true]) {
      if (reloaded) {
        await page.reload();
      }
      await trigger.click();
      await lightbox.getByRole("dialog").waitFor({ state: "visible" });
      await loadedMedia(image).toEqual({ source: sources[0], width: "1920" });
      expect(renditionSources()).toEqual([sources[0]]);
      expect(mediaRequests.every((request) => request.variant === "thumbnail")).toBe(true);
      const third = exactButton(lightbox, "Show image 3: hover.png");
      await loadedMedia(third.locator("img")).toEqual({ source: sources[2], width: "480" });
      await third.click();
      await polledAttribute(image, "alt").toBe("hover.png");
      await polledText(lightbox.locator(".gallery-counter")).toContain("3 / 3");
      await loadedMedia(image).toEqual({ source: sources[2], width: "1920" });
      expect(renditionSources()).toEqual([sources[0], sources[2]]);
      await page.keyboard.press("ArrowLeft");
      await polledAttribute(image, "alt").toBe("after.png");
      await loadedMedia(image).toEqual({ source: sources[1], width: "1920" });
      expect(renditionSources()).toEqual([sources[0], sources[2], sources[1]]);
      // Routing disables HTTP caching: an unretained neighbor would be fetched again.
      await protocol.send("HeapProfiler.collectGarbage");
      await page.keyboard.press("ArrowRight");
      await loadedMedia(image).toEqual({ source: sources[2], width: "1920" });
      await page.keyboard.press("ArrowLeft");
      await loadedMedia(image).toEqual({ source: sources[1], width: "1920" });
      expect(renditionSources()).toEqual([sources[0], sources[2], sources[1]]);
      expect(metadataSources.toSorted()).toEqual(sources.toSorted());
      expect(mediaRequests.every((request) => request.variant === "thumbnail")).toBe(true);
      const requestedDownload = page.waitForEvent("download");
      await exactButton(lightbox, "Download image").click();
      expect((await requestedDownload).suggestedFilename()).toBe("after.png");
      expect(mediaRequests.filter((request) => request.variant !== "thumbnail")).toEqual([
        { source: sources[1], variant: null, width: null },
      ]);
      mediaRequests.length = 0;
      metadataSources.length = 0;
      await page.keyboard.press("Escape");
      await expect.poll(() => lightbox.count()).toBe(0);
      await expectFocused(trigger);
    }
  });

  it.each([1440, 390])(
    "keeps failed image selection clear of thumbnails at %s px",
    async (width) => {
      const page = await newPage({ viewport: { width, height: 844 }, reducedMotion: "reduce" });
      const data = await reviewImageDataUrl(page);
      const sources = ["media://inbound/retained.png", "media://inbound/unavailable.png"];
      let unavailable = true;
      await page.route("**/__openclaw__/assistant-media?**", async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get("meta") === "1") {
          await route.fulfill({ json: mediaTicketPayload("failed-selection-proof", 300_000) });
        } else if (
          unavailable &&
          url.searchParams.get("source") === sources[1] &&
          url.searchParams.get("width") !== "480"
        ) {
          await route.fulfill({ status: 503 });
        } else {
          await route.fulfill({
            contentType: "image/png",
            body: Buffer.from(data!.split(",")[1]!, "base64"),
          });
        }
      });
      const gateway = await installMockGateway(page, {
        historyMessages: [
          chatMessage("assistant", sources.map((source) => "MEDIA:" + source).join("\n")),
        ],
      });
      await page.goto(suite.server.baseUrl + "chat");
      await gateway.waitForRequest("sessions.messages.subscribe");
      await exactButton(page, "Open image retained.png").click();
      const lightbox = page.locator("openclaw-image-lightbox");
      const image = lightbox.locator(".stage .image");
      await expectLoadedImage(image);
      await exactButton(lightbox, "Show image 2: unavailable.png").click();
      const error = lightbox.getByRole("alert");
      await polledText(error).toContain("Couldn’t load this image");
      await polledAttribute(image, "alt").toBe("retained.png");
      await counterValue(lightbox.locator(".gallery-counter")).toBe("1 / 2");
      const frame = await takeControlUiScreenshotFrame(
        page,
        lightbox.locator(".lightbox"),
        [image, error, lightbox.locator(".gallery-thumbnails")],
        { animations: "disabled" },
      );
      await writeFile(path.join(suite.artifactDir, "selection-error-" + width + ".png"), frame.png);
      if (width === 390) {
        await page.setViewportSize({ width: 568, height: 250 });
        expect((await image.boundingBox())!.height).toBeGreaterThan(32);
        await page.setViewportSize({ width, height: 844 });
      }
      await error.evaluate((element) => {
        element.textContent =
          "Couldn’t load this image. Your current image is still available. Try choosing the unavailable image again when its connection recovers.";
      });
      const errorBox = (await error.boundingBox())!;
      const stripBox = (await lightbox.locator(".gallery-thumbnails").boundingBox())!;
      expect(errorBox.y + errorBox.height).toBeLessThanOrEqual(stripBox.y);
      expect(errorBox.y).toBeGreaterThanOrEqual(0);
      await exactButton(lightbox, "Zoom in").click();
      await expect
        .poll(() => exactButton(lightbox, "Reset zoom").textContent())
        .not.toContain("100%");
      unavailable = false;
      await exactButton(lightbox, "Show image 2: unavailable.png").click();
      await polledAttribute(image, "alt").toBe("unavailable.png");
      await loadedMedia(image).toMatchObject({ source: sources[1] });
      await counterValue(lightbox.locator(".gallery-counter")).toBe("2 / 2");
      await expect.poll(() => error.count()).toBe(0);
      await page.keyboard.press("Escape");
      await expect.poll(() => lightbox.count()).toBe(0);
    },
  );

  it("opens an unmounted local image only after selecting its numbered placeholder", async () => {
    const page = await newPage({ reducedMotion: "reduce" });
    const data = await reviewImageDataUrl(page);
    const local = "/workspace/chart-2.png";
    const requests: URL[] = [];
    await page.route("**/__openclaw__/assistant-media?**", async (route) => {
      const url = new URL(route.request().url());
      requests.push(url);
      await route.fulfill(
        url.searchParams.get("meta") === "1"
          ? { json: mediaTicketPayload("local-selection", 300_000) }
          : { contentType: "image/png", body: Buffer.from(data!.split(",")[1]!, "base64") },
      );
    });
    const gateway = await installMockGateway(page, {
      historyMessages: [
        chatMessage("assistant", "MEDIA:" + local, { id: "local-message" }),
        ...Array.from({ length: 16 }, (_, index) =>
          chatMessage(
            index % 2 ? "assistant" : "user",
            "Review note " + index + "\n\n" + "Earlier context. ".repeat(100),
          ),
        ),
        { role: "assistant", content: [{ type: "image", url: data, alt: "Current screenshot" }] },
      ],
    });
    await page.goto(suite.server.baseUrl + "chat");
    await gateway.waitForRequest("sessions.messages.subscribe");
    await exactButton(page, "Open image Current screenshot").click();
    const lightbox = page.locator("openclaw-image-lightbox");
    const placeholder = exactButton(lightbox, "Show image 1: chart-2.png");
    await placeholder.waitFor();
    await polledText(placeholder).toBe("1");
    expect(await exactButton(page, "Open image chart-2.png").count()).toBe(0);
    const frame = await takeControlUiScreenshotFrame(
      page,
      lightbox.locator(".lightbox"),
      [lightbox.locator(".stage .image"), placeholder],
      { animations: "disabled" },
    );
    await writeFile(path.join(suite.artifactDir, "local-placeholder.png"), frame.png);
    expect(requests).toHaveLength(0);
    await placeholder.click();
    await polledAttribute(lightbox.locator(".stage .image"), "alt").toBe("chart-2.png");
    await counterValue(lightbox.locator(".gallery-counter")).toBe("1 / 2");
    expect(requests.filter((url) => url.searchParams.get("meta") !== "1")).toHaveLength(1);
    expect(
      requests.every(
        (url) => url.searchParams.get("source") === local && !url.searchParams.has("variant"),
      ),
    ).toBe(true);
    await page.keyboard.press("Escape");
    await expect.poll(() => lightbox.count()).toBe(0);
  });

  it("navigates inline, user, and assistant images across turns in transcript order", async () => {
    const page = await newPage();
    const [before, after, detail, mobile, separate, inbound] = await imageDataUrls(
      page,
      Array.from({ length: 6 }, (_, index) =>
        index % 2 ? ([36, 64] as const) : ([72, 40] as const),
      ),
    );
    const image = (url: string | undefined, alt: string) => ({ type: "image", url, alt });
    const mediaMessage = (role: string, ...content: unknown[]) => ({ role, content });
    const gateway = await installMockGateway(page, {
      historyMessages: [
        mediaMessage("user", image(inbound, "User image")),
        mediaMessage(
          "assistant",
          { type: "text", text: "**Before**" },
          image(before, "Turn before"),
          { type: "text", text: "**After**" },
          image(after, "Turn after"),
        ),
        chatMessage(
          "assistant",
          `![Inline first](${before})\n\n![Inline second](${after})\n\n![Inline first](${before})\n\n[![Linked image](${before})](https://example.com/)\n\n\`![Code only](${after})\``,
        ),
        { role: "assistant", content: [image(detail, "Turn detail")] },
        mediaMessage("assistant", image(mobile, "Turn mobile")),
        chatMessage("user", "A separate turn."),
        mediaMessage("assistant", image(separate, "Separate turn")),
      ].map((message, index) =>
        Object.assign(message, { timestamp: 1_800_000_000_000 + index * 1_000 }),
      ),
    });
    await page.goto(`${suite.server.baseUrl}chat`);
    await gateway.waitForRequest("sessions.messages.subscribe");
    const lightbox = page.locator("openclaw-image-lightbox");
    const counter = lightbox.locator(".gallery-counter");
    const shown = lightbox.locator(".image");
    const titles = [
      "User image",
      "Turn before",
      "Turn after",
      "Inline first",
      "Inline second",
      "Inline first",
      "Turn detail",
      "Turn mobile",
      "Separate turn",
    ];
    const expectPosition = async (index: number) => {
      await counterValue(counter).toBe(`${index + 1} / ${titles.length}`);
      await polledAttribute(shown, "alt").toBe(titles[index]);
    };
    for (const [start, direction] of [
      [0, 1],
      [8, -1],
    ] as const) {
      const trigger = await revealImage(page, titles[start]!);
      await trigger.click();
      await expectPosition(start);
      for (let index = start + direction; index >= 0 && index < titles.length; index += direction) {
        await page.keyboard.press(direction === 1 ? "ArrowRight" : "ArrowLeft");
        await expectPosition(index);
      }
      const endpoint = direction === 1 ? titles.length - 1 : 0;
      expect(
        await exactButton(lightbox, direction === 1 ? "Next image" : "Previous image").isDisabled(),
      ).toBe(true);
      await page.keyboard.press(direction === 1 ? "ArrowRight" : "ArrowLeft");
      await expectPosition(endpoint);
      await page.keyboard.press("Escape");
      await expect.poll(() => lightbox.count()).toBe(0);
      await expectFocused(trigger);
    }
    // Open a structured interior slot and both exact duplicate inline slots.
    const inline = page.locator(".markdown-inline-image-button");
    await revealImage(page, inline.first());
    expect(await inline.count()).toBe(3);
    for (const [trigger, index] of [
      [exactButton(page, "Open image Turn detail"), 6],
      [inline.nth(0), 3],
      [inline.nth(2), 5],
    ] as const) {
      await trigger.scrollIntoViewIfNeeded();
      await trigger.click();
      await expectPosition(index);
      await page.keyboard.press("ArrowLeft");
      await expectPosition(index - 1);
      await page.keyboard.press("Escape");
      await expectFocused(trigger);
    }
  });

  it("jumps between loaded chat images through the thumbnail strip", async () => {
    const page = await newPage({ reducedMotion: "reduce" });
    await installImageGalleries(page);
    const trigger = await revealImage(page, "Gallery 1 image 1");
    await trigger.click();
    const lightbox = page.locator("openclaw-image-lightbox");
    const image = lightbox.locator(".image");
    await expectLoadedImage(image);
    const capture = async (name: string) => {
      const frame = await takeControlUiScreenshotFrame(
        page,
        lightbox.locator(".lightbox"),
        [image, exactButton(lightbox, "Close image preview")],
        { animations: "disabled" },
      );
      await writeFile(path.join(suite.artifactDir, name + ".png"), frame.png);
    };
    await capture("desktop");
    const thumbnails = lightbox.locator(".gallery-thumbnail");
    await expect.poll(() => thumbnails.count()).toBe(8);
    await thumbnails.nth(7).click();
    await counterValue(lightbox.locator(".gallery-counter")).toBe("8 / 8");
    await polledAttribute(image, "alt").toBe("Gallery 5 image 5");
    await polledAttribute(thumbnails.nth(7), "aria-current").toBe("true");
    await exactButton(lightbox, "Zoom in").click();
    await thumbnails.nth(1).click();
    await counterValue(lightbox.locator(".gallery-counter")).toBe("2 / 8");
    await polledText(exactButton(lightbox, "Reset zoom")).toContain("100%");
    await page.setViewportSize({ width: 390, height: 844 });
    await thumbnails.nth(7).click();
    await counterValue(lightbox.locator(".gallery-counter")).toBe("8 / 8");
    await page.keyboard.press("ArrowLeft");
    await counterValue(lightbox.locator(".gallery-counter")).toBe("7 / 8");
    await polledAttribute(thumbnails.nth(6), "aria-current").toBe("true");
    await thumbnails.nth(0).focus();
    await page.keyboard.press("Enter");
    await counterValue(lightbox.locator(".gallery-counter")).toBe("1 / 8");
    await capture("mobile");
    await page.keyboard.press("Escape");
    await expect.poll(() => lightbox.count()).toBe(0);
    await expectFocused(trigger);
  });

  it("navigates the loaded thread and restores the original tile focus", async () => {
    const page = await newPage();
    await installImageGalleries(page);
    const lightbox = page.locator("openclaw-image-lightbox");
    const counter = lightbox.locator(".gallery-counter");
    const previous = exactButton(lightbox, "Previous image");
    const next = exactButton(lightbox, "Next image");
    const image = lightbox.locator(".image");
    for (const [count, openedIndex, position] of [
      [1, 1, 1],
      [2, 2, 3],
      [5, 2, 5],
    ] as const) {
      const trigger = await revealImage(page, `Gallery ${count} image ${openedIndex}`);
      await trigger.click();
      await lightbox.getByRole("dialog").waitFor({ state: "visible" });
      await counterValue(counter).toBe(`${position} / 8`);
      await expectLoadedImage(image);
      for (let index = position; index > 1; index--) {
        await page.keyboard.press("ArrowLeft");
        await counterValue(counter).toBe(`${index - 1} / 8`);
      }
      await polledAttribute(image, "alt").toBe("Gallery 1 image 1");
      expect(await previous.isDisabled()).toBe(true);
      await page.keyboard.press("ArrowLeft");
      expect((await counter.textContent())?.trim()).toBe("1 / 8");
      await lightbox.locator("openclaw-modal-dialog > dialog").evaluate(finishElementAnimations);
      for (let index = 2; index <= 8; index++) {
        await next.click();
        await counterValue(counter).toBe(`${index} / 8`);
        await expectLoadedImage(image);
      }
      await polledAttribute(image, "alt").toBe("Gallery 5 image 5");
      expect(await next.isDisabled()).toBe(true);
      await page.keyboard.press("ArrowRight");
      expect((await counter.textContent())?.trim()).toBe("8 / 8");
      await page.keyboard.press("Escape");
      await expect.poll(() => lightbox.count()).toBe(0);
      await expectFocused(trigger);
    }
  });

  it("tracks touch swipes, cancels short and vertical gestures, and preserves pinch zoom", async () => {
    const page = await newPage({
      hasTouch: true,
      isMobile: true,
      viewport: { height: 844, width: 390 },
    });
    await installImageGalleries(page);
    await exactButton(page, "Open image Gallery 5 image 2").click();
    const lightbox = page.locator("openclaw-image-lightbox");
    const counter = lightbox.locator(".gallery-counter");
    const image = lightbox.locator(".image");
    await counterValue(counter).toBe("5 / 8");
    await expect.poll(() => exactButton(lightbox, "Zoom in").isEnabled()).toBe(true);
    await lightbox.locator("openclaw-modal-dialog > dialog").evaluate(finishElementAnimations);
    const touch = await page.context().newCDPSession(page);
    const readSlideOffset = () =>
      lightbox
        .locator(".slide")
        .evaluate((element) => new DOMMatrixReadOnly(getComputedStyle(element).transform).m41);
    const readScale = () =>
      image.evaluate((element) => new DOMMatrixReadOnly(getComputedStyle(element).transform).a);
    const center = async () => {
      const box = await image.boundingBox();
      if (!box) {
        throw new Error("missing gallery image geometry");
      }
      return { x: box.x + box.width / 2, y: box.y + box.height / 2, id: 1 };
    };
    const swipe = async (dx: number, dy = 0, inspectDrag = false, cancel = false) => {
      const point = await center();
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      for (let step = 1; step <= 5; step++) {
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ ...point, x: point.x + (dx * step) / 5, y: point.y + (dy * step) / 5 }],
        });
      }
      if (inspectDrag) {
        await expect.poll(readSlideOffset).toBeLessThan(-30);
      }
      await touch.send("Input.dispatchTouchEvent", {
        type: cancel ? "touchCancel" : "touchEnd",
        touchPoints: [],
      });
      await expect.poll(readSlideOffset).toBe(0);
    };
    for (const button of ["Previous image", "Next image"]) {
      expect(
        await exactButton(lightbox, button).evaluate(
          (element) => getComputedStyle(element).opacity,
        ),
      ).toBe("1");
    }
    await swipe(-24);
    expect((await counter.textContent())?.trim()).toBe("5 / 8");
    await swipe(-30, 120);
    expect((await counter.textContent())?.trim()).toBe("5 / 8");
    await swipe(-130, 0, true, true);
    expect((await counter.textContent())?.trim()).toBe("5 / 8");
    await swipe(-130, 0, true);
    await counterValue(counter).toBe("6 / 8");

    await exactButton(lightbox, "Zoom in").click();
    await expect.poll(readScale).toBeGreaterThan(1);
    await swipe(-130);
    expect((await counter.textContent())?.trim()).toBe("6 / 8");
    await exactButton(lightbox, "Reset zoom").click();
    await expect.poll(readScale).toBe(1);
    const point = await center();
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [
        { ...point, x: point.x - 30 },
        { ...point, id: 2, x: point.x + 30 },
      ],
    });
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [
        { ...point, x: point.x - 100 },
        { ...point, id: 2, x: point.x + 100 },
      ],
    });
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(readScale).toBeGreaterThan(1);
    expect((await counter.textContent())?.trim()).toBe("6 / 8");
    await exactButton(lightbox, "Reset zoom").click();
    await expect.poll(readScale).toBe(1);

    await page.evaluate(() => {
      document.documentElement.dir = "rtl";
    });
    const headerOverlaps = () =>
      lightbox.evaluate((element) => {
        const counterBounds = element.querySelector(".gallery-counter")!.getBoundingClientRect();
        const actions = element.querySelector(".actions")!.getBoundingClientRect();
        return (
          Math.min(counterBounds.right, actions.right) >
            Math.max(counterBounds.left, actions.left) &&
          Math.min(counterBounds.bottom, actions.bottom) > Math.max(counterBounds.top, actions.top)
        );
      });
    await expect.poll(headerOverlaps).toBe(false);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await swipe(130);
    await counterValue(counter).toBe("7 / 8");
    await page.keyboard.press("ArrowLeft");
    await counterValue(counter).toBe("8 / 8");
    await page.keyboard.press("ArrowLeft");
    expect((await counter.textContent())?.trim()).toBe("8 / 8");
    await page.keyboard.press("ArrowRight");
    await counterValue(counter).toBe("7 / 8");
    await swipe(-130);
    await counterValue(counter).toBe("6 / 8");
    await page.setViewportSize({ width: 568, height: 250 });
    await exactButton(lightbox, "Next image").tap();
    await counterValue(counter).toBe("7 / 8");
    await exactButton(lightbox, "Previous image").tap();
    await counterValue(counter).toBe("6 / 8");
    await exactButton(lightbox, "Close image preview").click();
    await expect.poll(() => lightbox.count()).toBe(0);
    await touch.detach();
  });
});
