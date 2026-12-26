import { retryControlUiImport } from "../../../app/stale-chunk-reload.ts";
import type { ImageLightboxItem } from "../../../components/image-lightbox.types.ts";
import { resolveSafeExternalUrl } from "../../../lib/open-external-url.ts";
import { imageTitle, openResolvedImage } from "./chat-image-presentation.ts";
import { chatImageRenditionWidth } from "./chat-image-rendition.ts";
import { isManagedOutgoingMediaSource } from "./chat-message-attachment-availability.ts";
import {
  resolveManagedImageResource,
  managedImageInlineVariant,
} from "./chat-message-image-loading.ts";
import { isCanonicalInboundMediaSource } from "./chat-message-local-media.ts";
import {
  retainManagedImageBlobUrl,
  type ImageBlock,
  type ImageRenderOptions,
} from "./chat-message-media.ts";

const loadImageRuntime = () =>
  retryControlUiImport(() => import("./chat-message-image-open.runtime.ts"));

async function loadGalleryImage(
  image: ImageBlock,
  opts: ImageRenderOptions | undefined,
  retryFailed: boolean,
): Promise<ImageLightboxItem | null> {
  return (await loadImageRuntime()).loadGalleryImage(image, opts, retryFailed);
}

export async function readImageOriginalBlob(
  image: ImageBlock,
  opts?: ImageRenderOptions,
): Promise<Blob> {
  return (await loadImageRuntime()).readImageOriginalBlob(image, opts);
}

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

export function openMessageImage(
  img: ImageBlock,
  previewUrl: string,
  opts: ImageRenderOptions | undefined,
  requestVersion = opts?.onRequestOpenImage?.(),
  previewWidth = chatImageRenditionWidth("inline"),
  previewBlob?: Blob,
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
          previewWidth,
        )
      : undefined;
    const bounded = managed
      ? managedImageInlineVariant(img) === "thumbnail"
      : img.url !== undefined && isCanonicalInboundMediaSource(img.url);
    const viewerUrl = previewBlob && URL.createObjectURL(previewBlob);
    open({
      src: viewerUrl ?? safePreviewUrl,
      title,
      release: viewerUrl
        ? () => URL.revokeObjectURL(viewerUrl)
        : preview
          ? retainManagedImageBlobUrl(preview.cacheKey)
          : undefined,
      loadDisplayImage: bounded ? () => loadGalleryImage(img, opts, true) : undefined,
      readOriginalBlob: () => readImageOriginalBlob(img, opts),
    });
  } else {
    openResolvedImage(undefined, previewUrl, title);
  }
}
