import type { ImageLightboxItem } from "../../../components/image-lightbox.types.ts";
import { registerChatMediaEnglish } from "../../../i18n/locales/en-chat-media.ts";
import { labelForMediaPath } from "../../../lib/media-file-extension.ts";
import { openExternalUrlSafe, resolveSafeExternalUrl } from "../../../lib/open-external-url.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import type { ImageBlock } from "./chat-message-media.ts";

registerChatMediaEnglish();

export function openResolvedImage(
  onOpenImage: ((item: ImageLightboxItem, requestVersion?: number) => void) | undefined,
  src: string,
  title: string,
  release?: () => void,
  requestVersion?: number,
) {
  const safeSrc = resolveSafeExternalUrl(src, window.location.href, { allowDataImage: true });
  if (!safeSrc) {
    release?.();
    return;
  }
  if (onOpenImage) {
    const item: ImageLightboxItem = { src: safeSrc, title, ...(release ? { release } : {}) };
    if (requestVersion === undefined) {
      onOpenImage(item);
    } else {
      onOpenImage(item, requestVersion);
    }
    return;
  }
  release?.();
  openExternalUrlSafe(safeSrc, { allowDataImage: true });
}

const OPAQUE_FILE_STEM =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,})$/i;

function sourceName(image: ImageBlock): string | undefined {
  const source = image.url?.trim();
  if (!source || /^(?:data|blob):/i.test(source)) {
    return undefined;
  }
  const basename = labelForMediaPath(source);
  if (basename === URL.parse(source)?.hostname) {
    return undefined;
  }
  const stem = /^(.+)\.[a-z0-9]{1,8}$/i.exec(basename)?.[1];
  return stem && !OPAQUE_FILE_STEM.test(stem) ? basename : undefined;
}

/**
 * The file a reader recognizes: the original filename, then the description, then a
 * readable source basename. Inline data, managed routes and opaque ids have no name.
 */
export function imageName(image: ImageBlock): string | undefined {
  return image.fileName?.trim() || image.alt?.trim() || sourceName(image);
}

/** File rows and cards name the file. */
export function imageLabel(image: ImageBlock): string {
  return imageName(image) ?? t("chat.imageLightbox.untitled");
}

/**
 * Alternative text, viewer title and download name: the description, then the original
 * filename. Source basenames only label file rows, so downloads keep their name.
 */
export function imageTitle(image: ImageBlock): string {
  return image.alt?.trim() || image.fileName?.trim() || t("chat.imageLightbox.untitled");
}
