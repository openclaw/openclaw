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

function sourceName({ url }: ImageBlock): string | undefined {
  const name = url && !/^(?:data|blob):/i.test(url) ? labelForMediaPath(url) : "";
  const stem = /^(.+)\.[a-z\d]{1,8}$/i.exec(name)?.[1];
  return stem && !/^[\da-f-]{16,}$/i.test(stem) && name !== URL.parse(url ?? "")?.hostname
    ? name
    : undefined;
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
