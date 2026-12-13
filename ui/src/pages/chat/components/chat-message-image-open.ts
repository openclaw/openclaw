import type { ChatImageRenditionWidth } from "../../../../../src/shared/chat-image-renditions.js";
import { fetchControlUiResource } from "../../../app/browser-http.ts";
import type { ImageLightboxItem } from "../../../components/image-lightbox.types.ts";
import { resolveSafeExternalUrl } from "../../../lib/open-external-url.ts";
import { imageTitle, openResolvedImage } from "./chat-image-presentation.ts";
import { chatImageRenditionWidth } from "./chat-image-rendition.ts";
import {
  isManagedOutgoingMediaSource,
  loadAssistantAttachmentAvailability,
} from "./chat-message-attachment-availability.ts";
import {
  resolveManagedImageResource,
  readCachedManagedImageUrl,
  loadManagedImageBlob,
  managedImageInlineVariant,
} from "./chat-message-image-loading.ts";
import {
  buildAssistantAttachmentUrl,
  isCanonicalInboundMediaSource,
} from "./chat-message-local-media.ts";
import {
  isChatMediaResourceCurrent,
  retainManagedImageBlobUrl,
  type ImageBlock,
  type ImageRenderOptions,
} from "./chat-message-media.ts";

async function loadGalleryImage(
  image: ImageBlock,
  opts: ImageRenderOptions | undefined,
  retryFailed: boolean,
  original = false,
  renditionWidth: ChatImageRenditionWidth = chatImageRenditionWidth("viewer"),
): Promise<ImageLightboxItem | null> {
  let src: string | null;
  let release: (() => void) | undefined;
  if (image.url === undefined || isManagedOutgoingMediaSource(image.url)) {
    const resource = resolveManagedImageResource(
      image.url,
      opts,
      image.artifactId,
      original || readCachedManagedImageUrl(image.url, opts, image.artifactId, "full")
        ? "full"
        : managedImageInlineVariant(image),
      retryFailed,
      renditionWidth,
    );
    src = resource.value ?? (await resource.pending) ?? null;
    if (!src || !isChatMediaResourceCurrent(resource)) {
      return null;
    }
    release = retainManagedImageBlobUrl(resource.cacheKey);
  } else {
    const availability = await loadAssistantAttachmentAvailability(image.url, opts, retryFailed);
    if (availability?.status !== "available") {
      return null;
    }
    src = buildAssistantAttachmentUrl(
      image.url,
      opts?.resourceBasePath,
      availability.mediaTicket,
      opts,
      image.fileName,
      original ? undefined : "thumbnail",
      renditionWidth,
    );
  }
  const safeSrc = resolveSafeExternalUrl(src, window.location.href, { allowDataImage: true });
  if (!safeSrc) {
    release?.();
    return null;
  }
  return {
    src: safeSrc,
    title: imageTitle(image),
    width: image.width,
    height: image.height,
    release,
    readOriginalBlob: () => readImageOriginalBlob(image, opts),
  };
}

export async function readImageOriginalBlob(
  image: ImageBlock,
  opts?: ImageRenderOptions,
): Promise<Blob> {
  if (image.url === undefined || isManagedOutgoingMediaSource(image.url)) {
    return await loadManagedImageBlob(image.url, opts, image.artifactId);
  }
  const original = await loadGalleryImage(image, opts, true, true);
  if (!original) {
    throw new Error("Image download is unavailable");
  }
  const response = await fetchControlUiResource(original.src, {
    credentials: "same-origin",
    referrerPolicy: "no-referrer",
  });
  if (!response.ok) {
    throw new Error("Image download failed");
  }
  return await response.blob();
}

/** Surfaces without a projected transcript thread navigate the rendered message's images. */
export function withMessageImageGallery(
  options: ImageRenderOptions | undefined,
  images: readonly ImageBlock[],
): ImageRenderOptions {
  return {
    ...options,
    galleryImages:
      options?.galleryImages ??
      ((selected) => ({
        index: images.indexOf(selected),
        items: images.map((image) => ({ image, messageId: options?.messageId })),
      })),
  };
}

/** Opens an image selected before its preview arrived once the row's preview loads. */
export function openPendingMessageImage(img: ImageBlock, opts: ImageRenderOptions | undefined) {
  if (opts?.mediaReadAllowed === false || !opts?.onOpenImage) {
    return;
  }
  const requestVersion = opts.onRequestOpenImage?.();
  // The viewer upgrades from this preview as an immediate open does; a failed preview opens nothing.
  void loadGalleryImage(img, opts, false, false, chatImageRenditionWidth("inline"))
    .then((preview) => {
      if (preview) {
        openMessageImage(img, preview.src, opts, requestVersion);
        preview.release?.();
      }
    })
    .catch(() => {});
}

export function openMessageImage(
  img: ImageBlock,
  previewUrl: string,
  opts: ImageRenderOptions | undefined,
  requestVersion = opts?.onRequestOpenImage?.(),
) {
  if (opts?.mediaReadAllowed === false) {
    return;
  }
  const safePreviewUrl = resolveSafeExternalUrl(previewUrl, window.location.href, {
    allowDataImage: true,
  });
  if (!safePreviewUrl) {
    return;
  }
  const title = imageTitle(img);
  const gallery = opts?.galleryImages?.(img);
  const onOpenImage = opts?.onOpenImage;
  const open = (item: ImageLightboxItem) => {
    const nextItem = { ...item, width: img.width, height: img.height };
    if (gallery && gallery.items.length > 1 && gallery.index >= 0) {
      nextItem.gallery = {
        index: gallery.index,
        items: gallery.items.map(({ image, messageId }) => {
          // Unidentified siblings (a live stream) must not borrow the opener's media scope.
          const options = messageId === opts?.messageId ? opts : { ...opts, messageId };
          return (retryFailed = false) => loadGalleryImage(image, options, retryFailed);
        }),
      };
    }
    if (requestVersion === undefined) {
      onOpenImage?.(nextItem);
    } else {
      onOpenImage?.(nextItem, requestVersion);
    }
  };
  const managed = img.url === undefined || isManagedOutgoingMediaSource(img.url);
  if (onOpenImage) {
    const preview = managed
      ? resolveManagedImageResource(
          img.url,
          opts,
          img.artifactId,
          managedImageInlineVariant(img),
          false,
          chatImageRenditionWidth("inline"),
        )
      : undefined;
    const bounded = managed
      ? managedImageInlineVariant(img) === "thumbnail"
      : img.url !== undefined && isCanonicalInboundMediaSource(img.url);
    open({
      src: safePreviewUrl,
      title,
      release: preview ? retainManagedImageBlobUrl(preview.cacheKey) : undefined,
      loadDisplayImage: bounded ? () => loadGalleryImage(img, opts, true) : undefined,
      readOriginalBlob: () => readImageOriginalBlob(img, opts),
    });
  } else {
    openResolvedImage(undefined, previewUrl, title);
  }
}
