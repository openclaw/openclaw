/* @vitest-environment jsdom */

import { Blob as RuntimeBlob } from "node:buffer";
import { expectDefined } from "@openclaw/normalization-core";
import { createRoot } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import { createImageLightboxGallery } from "../../../components/image-lightbox-gallery.ts";
import type { ImageLightboxItem } from "../../../components/image-lightbox.types.ts";
import { cleanupSolid } from "../../../test-helpers/mount-solid.ts";
import { mountSolid } from "../../../test-helpers/solid-render.tsx";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { MessageGroup } from "./chat-message-group-view.tsx";
import { loadGalleryImage } from "./chat-message-image-open.runtime.ts";
import { readImageOriginalBlob } from "./chat-message-image-open.ts";
import { MessageImages, type MessageImagesProps } from "./chat-message-images-solid.tsx";
import {
  imageResponse,
  managedSource,
  stubObjectUrls,
  ticketResponse,
} from "./chat-message-media.test-helpers.ts";
import {
  releaseChatMediaResourceOwner,
  type ImageBlock,
  type ImageRenderOptions,
} from "./chat-message-media.ts";
import {
  createAssistantMessage,
  createAttachmentBlock,
  createMessageGroup,
  createUserMessage,
} from "./chat-message.test-support.ts";

let container: HTMLDivElement;
let onMediaChange: () => void;
let imageView: ReturnType<typeof mountSolid<MessageImagesProps>> | undefined;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  onMediaChange = vi.fn();
  vi.stubGlobal("devicePixelRatio", 1);
  vi.stubGlobal("innerWidth", 390);
  vi.stubGlobal("innerHeight", 844);
  imageView = undefined;
});

afterEach(() => {
  cleanupSolid();
  releaseChatMediaResourceOwner(onMediaChange);
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function renderImages(images: ImageBlock[], options: ImageRenderOptions) {
  const props = { images, options };
  if (imageView) {
    imageView.update(props);
  } else {
    imageView = mountSolid(MessageImages, props, container);
  }
}

function stubImageDecoding(blobPrefix: string, decode: () => Promise<void>) {
  let blobIndex = 0;
  stubObjectUrls(() => `${blobPrefix}-${blobIndex++}`);
  vi.stubGlobal(
    "Image",
    class {
      src = "";
      decode = decode;
    },
  );
}

async function whenImageAppears(draw: () => void) {
  const ready = createDeferred();
  const observer = new MutationObserver(() => {
    if (container.querySelector(".chat-message-image")) {
      ready.resolve();
    }
  });
  observer.observe(container, { childList: true, subtree: true });
  try {
    draw();
    await ready.promise;
  } finally {
    observer.disconnect();
  }
}

function createGallery() {
  let controller: ReturnType<typeof createImageLightboxGallery>;
  let close = () => {};
  let opened: ImageLightboxItem | undefined;
  return {
    get controller() {
      return controller;
    },
    onOpenImage: vi.fn((item: ImageLightboxItem) => {
      opened?.release?.();
      opened = item;
      close();
      controller = createRoot((dispose) => {
        close = dispose;
        return createImageLightboxGallery();
      });
      controller.reset(item.gallery, item);
    }),
    dispose: () => {
      close();
      opened?.release?.();
    },
  };
}

describe("message image gallery loading", () => {
  it.each([false, true])("reads full original bytes for managed=%s images", async (managed) => {
    const source = managed ? managedSource() : "https://images.example.test/original.png";
    stubObjectUrls();
    const fetchImage = vi.fn(async () => imageResponse());
    vi.stubGlobal("fetch", fetchImage);

    const blob = await readImageOriginalBlob(
      { url: source, mimeType: "image/png" },
      { mediaOwner: onMediaChange },
    );

    expect(blob.type).toBe("image/png");
    expect(await blob.text()).toBe("png");
    expect(fetchImage).toHaveBeenCalledOnce();
    expect(fetchImage.mock.calls[0]).toEqual([
      source,
      expect.objectContaining(
        managed
          ? { method: "GET", credentials: "same-origin", signal: expect.any(AbortSignal) }
          : { credentials: "same-origin", referrerPolicy: "no-referrer" },
      ),
    ]);
  });

  it("rejects an unsuccessful original image download", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    await expect(
      readImageOriginalBlob({ url: "https://images.example.test/unavailable.png" }),
    ).rejects.toThrow("Image download failed");
  });

  it("renders canonical inbound transcript images through the authenticated media route", async () => {
    const source = `media://inbound/${crypto.randomUUID()}.png`;
    const filename = "café 雪 🦞.png";
    const opened = createDeferred();
    const onOpenImage = vi.fn(() => opened.resolve());
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const mediaUrl = new URL(url, "http://control.test");
      expect(mediaUrl.searchParams.get("source")).toBe(source);
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-auth-token");
      return ticketResponse("ticket-inbound");
    });
    vi.stubGlobal("fetch", fetchMock);
    const message = createUserMessage("", {
      id: "user-inbound-media-ref",
      __openclaw: { media: [{ path: source, contentType: "image/png", fileName: filename }] },
    });
    await whenImageAppears(() =>
      renderMessage(message, "user", {
        showReasoning: true,
        resourceBasePath: "/openclaw",
        assistantAttachmentAuthToken: "test-auth-token",
        mediaOwner: onMediaChange,
        onOpenImage,
      }),
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const expectedSrc = `/openclaw/__openclaw__/assistant-media?source=${encodeURIComponent(source)}&mediaTicket=ticket-inbound&${new URLSearchParams({ filename })}`;
    expect(
      container.querySelector<HTMLImageElement>(".chat-message-image")?.getAttribute("src"),
    ).toBe(`${expectedSrc}&variant=thumbnail&width=480&v=5`);
    expect(container.querySelector(".chat-message-image")?.getAttribute("srcset")).toBe(
      `${expectedSrc}&variant=thumbnail&width=480&v=5 1x, ${expectedSrc}&variant=thumbnail&width=960&v=5 2x`,
    );
    const tile = container.querySelector<HTMLButtonElement>(".chat-message-image-button");
    expect(tile).not.toBeNull();
    expect(tile?.getAttribute("aria-label")).toBe(`Open image ${filename}`);
    expect(container.querySelector(".chat-message-image")?.getAttribute("alt")).toBe(filename);
    tile!.click();
    await opened.promise;
    expect(onOpenImage).toHaveBeenCalledWith(
      expect.objectContaining({
        src: new URL(`${expectedSrc}&variant=thumbnail&width=480&v=5`, window.location.href).href,
        title: filename,
      }),
    );
  });

  it.each(["png", "gif"] as const)(
    "keeps legacy local %s images on one native source without an upgrade",
    async (extension) => {
      const source = "/workspace/legacy-" + crypto.randomUUID() + "." + extension;
      const fetchMetadata = vi.fn(async () => ticketResponse("legacy-ticket"));
      vi.stubGlobal("fetch", fetchMetadata);
      const onOpenImage = vi.fn<(item: ImageLightboxItem) => void>();
      await whenImageAppears(() =>
        renderImages([{ url: source, mimeType: "image/" + extension }], {
          onOpenImage,
          mediaOwner: onMediaChange,
        }),
      );
      const image = container.querySelector<HTMLImageElement>("img")!;
      const url = new URL(image.src);
      expect(url.searchParams.get("source")).toBe(source);
      expect(url.searchParams.has("variant")).toBe(false);
      expect(url.searchParams.has("width")).toBe(false);
      expect(image.getAttribute("srcset")).toBeNull();
      container.querySelector<HTMLButtonElement>(".chat-message-image-button")!.click();
      expect(onOpenImage).toHaveBeenCalledOnce();
      expect(onOpenImage.mock.calls[0]![0].loadDisplayImage).toBeUndefined();
      expect(fetchMetadata).toHaveBeenCalledOnce();
    },
  );

  it.each(["navigation", "tile"] as const)(
    "does not prefetch neighbors and retries a failed selected rendition via %s",
    async (action) => {
      vi.useFakeTimers();
      const source = managedSource();
      const blobPrefix = `blob:gallery-${crypto.randomUUID()}`;
      stubImageDecoding(blobPrefix, async () => {});
      const fetchDisplay = vi.fn(async () => new Response(null, { status: 503 }));
      const fetch = vi.fn(async (url: string) =>
        url.includes("width=960") ? fetchDisplay() : imageResponse(),
      );
      vi.stubGlobal("fetch", fetch);
      const gallery = createGallery();
      const { onOpenImage, dispose } = gallery;
      try {
        renderImages(
          [
            { url: "data:image/png;base64,cG5n", alt: "First image" },
            { url: source, alt: "Managed neighbor", fileName: "neighbor.png" },
          ],
          { onOpenImage, mediaOwner: onMediaChange },
        );
        await vi.advanceTimersByTimeAsync(0);
        const tiles = container.querySelectorAll<HTMLButtonElement>(".chat-message-image-button");
        tiles[0]!.click();
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchDisplay).not.toHaveBeenCalled();
        expect(fetch.mock.calls.map(([url]) => url)).toEqual([
          source.replace(/\/full$/u, "/thumbnail?v=5&width=480"),
        ]);
        expect(await gallery.controller.move(1)).toBe(false);
        expect(fetchDisplay).toHaveBeenCalledOnce();
        expect(gallery.controller.peek().current?.title).toBe("First image");
        expect(gallery.controller.peek().failed).toBe(true);
        fetchDisplay.mockImplementation(async () => imageResponse());
        if (action === "navigation") {
          expect(await gallery.controller.move(1)).toBe(true);
        } else {
          tiles[1]!.click();
          await vi.advanceTimersByTimeAsync(0);
          expect(onOpenImage).toHaveBeenCalledTimes(2);
        }
        expect(fetchDisplay).toHaveBeenCalledTimes(2);
        expect(gallery.controller.peek().index).toBe(1);
        expect(gallery.controller.peek().current?.title).toBe("Managed neighbor");
        expect(gallery.controller.peek().current?.src).toBe(`${blobPrefix}-1`);
        expect(gallery.controller.peek().failed).toBe(false);
        expect(fetch.mock.calls.every(([url]) => url.includes("/thumbnail?v=5&width="))).toBe(true);
      } finally {
        dispose();
      }
    },
  );

  it("reuses a completed inline thumbnail at the same viewer width", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("devicePixelRatio", 1.5);
    vi.stubGlobal("innerWidth", 640);
    vi.stubGlobal("innerHeight", 480);
    stubImageDecoding("blob:completed-preview", async () => {});
    const fetchImage = vi.fn(async () => imageResponse());
    vi.stubGlobal("fetch", fetchImage);
    const gallery = createGallery();
    try {
      renderImages([{ url: managedSource(), alt: "Managed image" }], {
        onOpenImage: gallery.onOpenImage,
        mediaOwner: onMediaChange,
      });
      await vi.advanceTimersByTimeAsync(0);
      const inline = container.querySelector<HTMLImageElement>("img")!;
      expect(inline.src).toBe("blob:completed-preview-0");
      container.querySelector<HTMLButtonElement>(".chat-message-image-button")!.click();
      await vi.advanceTimersByTimeAsync(0);

      expect(gallery.controller.peek().current?.src).toBe(inline.src);
      expect(fetchImage).toHaveBeenCalledOnce();
    } finally {
      gallery.dispose();
    }
  });

  it.each([true, false])(
    "keeps inline previews separate from late original reuse with inline first=%s",
    async (inlineFirst) => {
      vi.useFakeTimers();
      vi.stubGlobal("devicePixelRatio", 1.5);
      vi.stubGlobal("innerWidth", 640);
      vi.stubGlobal("innerHeight", 480);
      const artifactId = crypto.randomUUID();
      const source = managedSource(artifactId);
      const image: ImageBlock = {
        url: source,
        artifactId,
        alt: "Managed neighbor",
      };
      const metadata = createDeferred<{ url: string }>();
      let thumbnailStarted = false;
      const blobs = new Map<string, Blob | MediaSource>();
      stubImageDecoding("blob:shared-preview", async () => {});
      stubObjectUrls((blob) => {
        const url = `blob:shared-preview-${blobs.size}`;
        blobs.set(url, blob);
        return url;
      });
      const fetchImage = vi.fn(
        async (url: string) =>
          new Response(url === source ? "original" : "preview", {
            headers: { "Content-Type": "image/png" },
          }),
      );
      vi.stubGlobal("fetch", fetchImage);
      const options: ImageRenderOptions = {
        mediaOwner: onMediaChange,
        resolveArtifactDownload: async ({ variant }) => {
          if (variant === "full") {
            return { url: source };
          }
          thumbnailStarted = true;
          return metadata.promise;
        },
      };
      const bytesAt = async (src: string | undefined) => {
        const url = expectDefined(src, "gallery image URL");
        const blob = expectDefined(blobs.get(url), "retained image Blob");
        // Node and Bun can return blobs from either the jsdom or runtime constructor.
        if (!(blob instanceof Blob) && !(blob instanceof RuntimeBlob)) {
          throw new Error("Expected a retained image Blob");
        }
        return blob.text();
      };
      let displayed: ImageLightboxItem | null | undefined;
      try {
        if (inlineFirst) {
          renderImages([image], options);
          await waitForSolid(() => expect(thumbnailStarted).toBe(true));
        }
        const display = loadGalleryImage(image, options, true);
        if (!inlineFirst) {
          await waitForSolid(() => expect(thumbnailStarted).toBe(true));
          renderImages([image], options);
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(await (await readImageOriginalBlob(image, options)).text()).toBe("original");
        metadata.resolve({ url: source });
        displayed = await display;
        await vi.advanceTimersByTimeAsync(0);

        expect(await bytesAt(displayed?.src)).toBe("original");
        const inline = container.querySelector<HTMLImageElement>('img[alt="Managed neighbor"]');
        expect(await bytesAt(inline?.src)).toBe("preview");
        expect(fetchImage.mock.calls.map(([url]) => url)).toEqual([
          source,
          source.replace(/\/full$/u, "/thumbnail?v=5&width=960"),
        ]);
      } finally {
        metadata.resolve({ url: source });
        displayed?.release?.();
      }
    },
  );

  it.each([false, true])(
    "waits for local-image metadata and discards it after owner removal=%s",
    async (removeOwner) => {
      const metadata = createDeferred<Response>();
      const fetchMetadata = vi.fn(() => metadata.promise);
      vi.stubGlobal("fetch", fetchMetadata);
      const localSource = `/home/node/.openclaw/media/outbound/${crypto.randomUUID()}.png`;
      const onOpenImage = vi.fn<(item: ImageLightboxItem) => void>();
      renderImages(
        [
          { url: "data:image/png;base64,cG5n", alt: "First image" },
          { url: localSource, fileName: "Local neighbor.png" },
        ],
        {
          onOpenImage,
          mediaOwner: onMediaChange,
          sessionKey: "main",
          resourceBasePath: "/openclaw",
        },
      );
      container.querySelector<HTMLButtonElement>(".chat-message-image-button")!.click();
      const opened = onOpenImage.mock.calls[0]?.[0];
      expect(opened?.gallery?.index).toBe(0);
      const loadNeighbor = opened?.gallery?.items[1];
      if (!loadNeighbor) {
        throw new Error("Opening the first tile did not expose its message gallery");
      }
      const settled = vi.fn();
      const neighbor = loadNeighbor().then((item) => {
        settled(item);
        return item;
      });
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();
      expect(fetchMetadata).toHaveBeenCalledOnce();

      if (removeOwner) {
        imageView?.dispose();
        releaseChatMediaResourceOwner(onMediaChange);
      }
      metadata.resolve(ticketResponse("gallery-neighbor-ticket"));
      const result = await neighbor;
      if (removeOwner) {
        expect(result).toBeNull();
      } else {
        expect(result?.title).toBe("Local neighbor.png");
        const url = new URL(result!.src, window.location.href);
        expect(url.pathname).toBe("/openclaw/__openclaw__/assistant-media");
        expect(url.searchParams.get("source")).toBe(localSource);
        expect(url.searchParams.get("mediaTicket")).toBe("gallery-neighbor-ticket");
        expect(url.searchParams.get("sessionKey")).toBe("main");
      }
    },
  );
});

function renderMessage(
  message: unknown,
  role: "user" | "assistant",
  options: Partial<Parameters<typeof MessageGroup>[0]["options"]>,
) {
  mountSolid(
    MessageGroup,
    {
      group: createMessageGroup(message, role),
      options: {
        showReasoning: false,
        showToolCalls: false,
        assistantName: "OpenClaw",
        assistantAvatar: null,
        ...options,
      },
    },
    container,
  );
}

describe("message attachment image gallery projection", () => {
  it.each([0, 40_001, 150_000])(
    "keeps recovered remote Markdown images explicit-open in the gallery with %i characters of padding",
    async (length) => {
      const src = "https://example.com/preview.png";
      const markdown = `**Report**\n\n${"x".repeat(length)}\n\n![Preview](${src})`;
      const fetchImage = vi.fn(async () => imageResponse());
      vi.stubGlobal("fetch", fetchImage);
      const onOpenImage = vi.fn<(item: ImageLightboxItem) => void>();
      renderMessage(
        createAssistantMessage("Loading preview", {
          __openclaw: { id: "recovered-image", seq: 1, truncated: true },
        }),
        "assistant",
        {
          onOpenImage,
          sessionKey: "agent:main:main",
          loadFullAssistantMessage: async () => null,
          getAssistantMessageExpansion: () => ({
            status: "loaded",
            markdown,
            message: length ? createAssistantMessage(markdown) : undefined,
            revision: 1,
          }),
          onToggleAssistantMessageExpanded: vi.fn(),
        },
      );
      await vi.dynamicImportSettled();
      await waitForSolid(() =>
        expect(
          container
            .querySelector(".chat-text .markdown-inline-image-button--deferred")
            ?.getAttribute("data-image-src"),
        ).toBe(src),
      );
      expect(container.querySelector(".chat-text img")).toBeNull();
      expect(container.querySelector(".markdown-plain-text-fallback")).toBeNull();
      expect(container.querySelector(".chat-text strong")?.textContent).toBe("Report");
      expect(fetchImage).not.toHaveBeenCalled();
      expect(onOpenImage).not.toHaveBeenCalled();
      container
        .querySelector<HTMLButtonElement>(".chat-text .markdown-inline-image-button--deferred")!
        .click();
      expect(onOpenImage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ src, title: "Preview" }),
      );
      expect(fetchImage).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["same-origin root", "/same-origin/report.png"],
    ["relative path", "assets/diagram.png"],
    ["protocol-relative", "//images.example.test/diagram.png"],
  ])(
    "keeps recovered %s images deferred-open in the gallery",
    async (_name, src) => {
      const neighbor = "https://example.com/neighbor.png";
      const markdown = `![Preview](${src})\n\n![Neighbor](${neighbor})`;
      const fetchImage = vi.fn(async () => imageResponse());
      vi.stubGlobal("fetch", fetchImage);
      const onOpenImage = vi.fn<(item: ImageLightboxItem) => void>();
      renderMessage(
        createAssistantMessage("Loading preview", {
          __openclaw: { id: "recovered-relative-image", seq: 1, truncated: true },
        }),
        "assistant",
        {
          onOpenImage,
          sessionKey: "agent:main:main",
          loadFullAssistantMessage: async () => null,
          getAssistantMessageExpansion: () => ({
            status: "loaded",
            markdown,
            message: createAssistantMessage(markdown),
            revision: 1,
          }),
          onToggleAssistantMessageExpanded: vi.fn(),
        },
      );
      await vi.dynamicImportSettled();
      const buttons = () =>
        Array.from(
          container.querySelectorAll<HTMLButtonElement>(
            ".chat-text .markdown-inline-image-button--deferred",
          ),
        );
      await waitForSolid(() =>
        expect(buttons().map((button) => button.getAttribute("data-image-src"))).toEqual([
          src,
          neighbor,
        ]),
      );
      expect(container.querySelector(".chat-text img")).toBeNull();
      expect(fetchImage).not.toHaveBeenCalled();
      buttons()[0]!.click();
      const resolved = new URL(src, window.location.href).href;
      expect(onOpenImage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          src: resolved,
          gallery: { index: 0, items: [expect.any(Function), expect.any(Function)] },
        }),
      );
      const opened = onOpenImage.mock.calls[0]![0];
      const items = await Promise.all(opened.gallery!.items.map((load) => load()));
      expect(items.map((item) => item?.src)).toEqual([resolved, neighbor]);
      expect(fetchImage).not.toHaveBeenCalled();
    },
  );

  it("keeps multiple recovered remote images in one explicit-open gallery", async () => {
    const first = "https://example.com/first.png";
    const second = "https://example.com/second.png";
    const markdown = `![First](${first})\n\n![Second](${second})`;
    const fetchImage = vi.fn(async () => imageResponse());
    vi.stubGlobal("fetch", fetchImage);
    const onOpenImage = vi.fn<(item: ImageLightboxItem) => void>();
    renderMessage(
      createAssistantMessage("Loading preview", {
        __openclaw: { id: "recovered-multiple-images", seq: 1, truncated: true },
      }),
      "assistant",
      {
        onOpenImage,
        sessionKey: "agent:main:main",
        loadFullAssistantMessage: async () => null,
        getAssistantMessageExpansion: () => ({
          status: "loaded",
          markdown,
          message: createAssistantMessage(markdown),
          revision: 1,
        }),
        onToggleAssistantMessageExpanded: vi.fn(),
      },
    );
    await vi.dynamicImportSettled();
    const buttons = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          ".chat-text .markdown-inline-image-button--deferred",
        ),
      );
    await waitForSolid(() => expect(buttons()).toHaveLength(2));
    expect(buttons().map((button) => button.getAttribute("data-image-src"))).toEqual([
      first,
      second,
    ]);
    expect(fetchImage).not.toHaveBeenCalled();
    buttons()[1]!.click();
    expect(onOpenImage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        src: second,
        gallery: { index: 1, items: [expect.any(Function), expect.any(Function)] },
      }),
    );
    expect(fetchImage).not.toHaveBeenCalled();
  });

  it.each([0, 40_001, 150_000])(
    "keeps the authored link on recovered linked remote thumbnails with %i characters of padding",
    async (length) => {
      const imageSrc = "https://example.com/thumb.png";
      const authoredHref = "https://example.com/target";
      const markdown = `**Report**\n\n${"x".repeat(length)}\n\n[![Preview](${imageSrc})](${authoredHref})`;
      const fetchImage = vi.fn(async () => imageResponse());
      vi.stubGlobal("fetch", fetchImage);
      const onOpenImage = vi.fn<(item: ImageLightboxItem) => void>();
      renderMessage(
        createAssistantMessage("Loading preview", {
          __openclaw: { id: "recovered-linked-image", seq: 1, truncated: true },
        }),
        "assistant",
        {
          onOpenImage,
          sessionKey: "agent:main:main",
          loadFullAssistantMessage: async () => null,
          getAssistantMessageExpansion: () => ({
            status: "loaded",
            markdown,
            message: length ? createAssistantMessage(markdown) : undefined,
            revision: 1,
          }),
          onToggleAssistantMessageExpanded: vi.fn(),
        },
      );
      await vi.dynamicImportSettled();
      await waitForSolid(() =>
        expect(
          container.querySelector(`.chat-text a[href="${authoredHref}"]`)?.textContent,
        ).toContain("Preview"),
      );
      expect(container.querySelector(".chat-text img")).toBeNull();
      expect(container.querySelector(".chat-text .markdown-external-image")).not.toBeNull();
      expect(
        container.querySelectorAll(`.chat-text a[href="${authoredHref}"]`),
      ).toHaveLength(1);
      expect(container.querySelector(`.chat-text a[href="${imageSrc}"]`)?.textContent).toBe(
        "Open image",
      );
      expect(fetchImage).not.toHaveBeenCalled();
      expect(onOpenImage).not.toHaveBeenCalled();
    },
  );

  it("keeps recovered structured images after more than 140000 characters of text", async () => {
    const src = "https://example.com/after-cutoff.png";
    const text = `Lead\n\n${"x".repeat(150_000)}\n\nTail after cutoff`;
    const fullMessage = createAssistantMessage([
      { type: "text", text },
      { type: "image", url: src },
    ]);
    const onOpenImage = vi.fn<(item: ImageLightboxItem) => void>();
    renderMessage(
      createAssistantMessage("Loading preview", {
        __openclaw: { id: "recovered-ordered-image", seq: 1, truncated: true },
      }),
      "assistant",
      {
        onOpenImage,
        sessionKey: "agent:main:main",
        loadFullAssistantMessage: async () => null,
        getAssistantMessageExpansion: () => ({
          status: "loaded",
          markdown: text,
          message: fullMessage,
          revision: 1,
        }),
        onToggleAssistantMessageExpanded: vi.fn(),
      },
    );
    await vi.dynamicImportSettled();
    await waitForSolid(() =>
      expect(container.querySelectorAll(".chat-message-image")).toHaveLength(1),
    );
    expect(container.querySelector(".markdown-plain-text-fallback")).toBeNull();
    expect(container.querySelector(".chat-text")?.textContent).toContain("Tail after cutoff");
  });

  it.each([0, 40_001, 150_000])(
    "opens recovered inline data images with %i characters of padding",
    async (length) => {
      const src = "data:image/png;base64,cG5n";
      const markdown = `${"x".repeat(length)}\n\n![Preview](${src})`;
      const onOpenImage = vi.fn<(item: ImageLightboxItem) => void>();
      renderMessage(
        createAssistantMessage("Loading preview", {
          __openclaw: { id: "recovered-data-image", seq: 1, truncated: true },
        }),
        "assistant",
        {
          onOpenImage,
          sessionKey: "agent:main:main",
          loadFullAssistantMessage: async () => null,
          getAssistantMessageExpansion: () => ({
            status: "loaded",
            markdown,
            message: length ? createAssistantMessage(markdown) : undefined,
            revision: 1,
          }),
          onToggleAssistantMessageExpanded: vi.fn(),
        },
      );
      await vi.dynamicImportSettled();
      await waitForSolid(() =>
        expect(container.querySelector(".chat-text img")?.getAttribute("src")).toBe(src),
      );
      container.querySelector<HTMLImageElement>(".chat-text img")?.click();
      expect(onOpenImage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ src }));
    },
  );

  it.each(
    [
      {
        format: "MEDIA directives",
        content:
          "Introduction\n\n**Before**\nMEDIA:https://example.com/before.png\n\n**After**\nMEDIA:https://example.com/after.png\n\nClosing paragraph",
      },
      {
        format: "mixed image blocks and document-shaped images",
        content: [
          { type: "text", text: "Introduction\n\n**Before**" },
          { type: "image", url: "https://example.com/before.png" },
          { type: "text", text: "**After**" },
          createAttachmentBlock(
            "https://example.com/after.png",
            "document",
            "after.png",
            "application/octet-stream; charset=binary",
          ),
          { type: "text", text: "Closing paragraph" },
        ],
      },
    ].flatMap((fixture) =>
      [false, true].map((cachedDimensions) => Object.assign({}, fixture, { cachedDimensions })),
    ),
  )(
    "keeps assistant $format in one gallery with cached dimensions=$cachedDimensions",
    async ({ content, cachedDimensions }) => {
      const onOpenImage = vi.fn<(item: ImageLightboxItem) => void>();
      const images = Object.fromEntries(
        ["before", "after"].map((name) => [
          JSON.stringify([null, `https://example.com/${name}.png`, 480]),
          { width: 480, height: 240, rendition: 480 as const },
        ]),
      );
      renderMessage(
        createAssistantMessage(content, {
          timestamp: 1000,
          __openclaw: { id: "cached-gallery" },
        }),
        "assistant",
        {
          onOpenImage,
          displayFacts: cachedDimensions
            ? {
                forRow: (id) =>
                  id === "cached-gallery"
                    ? {
                        read: () => ({ scope: "cached-gallery", facts: { images } }),
                        write: vi.fn(),
                      }
                    : undefined,
              }
            : undefined,
        },
      );

      await waitForSolid(() =>
        expect(
          Array.from(
            container.querySelectorAll(".chat-text strong, .chat-message-image"),
            (element) =>
              element instanceof HTMLImageElement
                ? new URL(element.src).pathname
                : element.textContent?.replace(/\s+/g, " ").trim(),
          ),
        ).toEqual(["Before", "/before.png", "After", "/after.png"]),
      );
      const text = container.querySelector(".chat-text")?.textContent?.trim() ?? "";
      expect(text.startsWith("Introduction")).toBe(true);
      expect(text.endsWith("Closing paragraph")).toBe(true);
      const tiles = container.querySelectorAll<HTMLButtonElement>(".chat-message-image-button");
      for (const [index, tile] of tiles.entries()) {
        tile.click();
        const opened = onOpenImage.mock.calls.at(-1)?.[0];
        expect(opened?.gallery?.index).toBe(index);
        const gallery = expectDefined(opened?.gallery, "message image gallery");
        const neighbors = await Promise.all(gallery.items.map((load) => load()));
        expect(neighbors.map((image) => image?.src)).toEqual([
          "https://example.com/before.png",
          "https://example.com/after.png",
        ]);
        neighbors.forEach((image) => image?.release?.());
      }
    },
  );

  const source = "https://example.com/repeated.png";
  it.each([
    {
      name: "duplicate attachment slots without persisted mirrors",
      message: createAssistantMessage(
        [
          createAttachmentBlock(source, "document", "Repeated", "image/png"),
          createAttachmentBlock(source, "document", "Repeated", "image/png"),
        ],
        { __openclaw: { media: [{ path: source, contentType: "image/png" }] } },
      ),
      index: 1,
    },
    {
      name: "persisted images with opaque download filenames",
      message: createAssistantMessage("", {
        __openclaw: {
          media: [
            {
              path: "https://example.com/download/first",
              fileName: "first.png",
              contentType: "application/octet-stream; charset=binary",
            },
            {
              path: "https://example.com/download/second",
              fileName: "second.avif",
              contentType: "application/octet-stream",
            },
          ],
        },
      }),
      index: 0,
    },
  ])("projects $name into the gallery", async ({ message, index }) => {
    const onOpenImage = vi.fn<(item: ImageLightboxItem) => void>();
    renderMessage(message, "assistant", { onOpenImage });
    await waitForSolid(() =>
      expect(container.querySelectorAll(".chat-message-image-button")).toHaveLength(2),
    );
    await waitForSolid(() =>
      expect(container.querySelectorAll(".chat-message-image")).toHaveLength(2),
    );
    const tiles = container.querySelectorAll<HTMLButtonElement>(".chat-message-image-button");
    tiles[index]?.click();
    expect(onOpenImage.mock.calls[0]?.[0].gallery).toMatchObject({
      index,
      items: [expect.any(Function), expect.any(Function)],
    });
  });
  it("follows transcript tile order across the opened turn", async () => {
    const onOpenImage = vi.fn<(item: ImageLightboxItem) => void>();
    const first = createAssistantMessage(
      [
        { type: "text", text: "Introduction" },
        { type: "image", url: "https://example.com/inline.png" },
      ],
      {
        __openclaw: {
          id: "turn-first",
          media: [{ path: "https://example.com/supplemental.png", contentType: "image/png" }],
        },
      },
    );
    const last = createAssistantMessage([{ type: "image", url: "https://example.com/last.png" }], {
      __openclaw: { id: "turn-last" },
    });
    const turn = [
      { key: "first", message: first },
      { key: "last", message: last },
    ];
    mountSolid(
      MessageGroup,
      {
        group: createMessageGroup(first, "assistant", {
          messages: [{ key: "first", message: first }],
        }),
        options: {
          showReasoning: false,
          showToolCalls: false,
          assistantName: "OpenClaw",
          assistantAvatar: null,
          getThreadMediaMessages: (key) => (key === "first" ? turn : undefined),
          onOpenImage,
        },
      },
      container,
    );
    const rendered = () =>
      Array.from(
        container.querySelectorAll<HTMLImageElement>(".chat-message-image"),
        (image) => new URL(image.src).pathname,
      );
    await waitForSolid(() => expect(rendered()).toEqual(["/supplemental.png", "/inline.png"]));
    const tiles = container.querySelectorAll<HTMLButtonElement>(".chat-message-image-button");
    for (const [index, tile] of tiles.entries()) {
      tile.click();
      const gallery = expectDefined(onOpenImage.mock.calls.at(-1)?.[0].gallery, "turn gallery");
      expect(gallery.index).toBe(index);
      const items = await Promise.all(gallery.items.map((load) => load()));
      expect(items.map((item) => item && new URL(item.src).pathname)).toEqual([
        "/supplemental.png",
        "/inline.png",
        "/last.png",
      ]);
      items.forEach((item) => item?.release?.());
    }
  });
});
