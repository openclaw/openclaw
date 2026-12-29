import type { ImageLightboxItem } from "../../../components/image-lightbox.types.ts";
import { registerChatMediaEnglish } from "../../../i18n/locales/en-chat-media.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { openResolvedImage } from "./chat-image-presentation.ts";

registerChatMediaEnglish();

export function isImageLightboxEvent(event: Event): boolean {
  return event
    .composedPath()
    .some(
      (target) => target instanceof HTMLElement && target.localName === "openclaw-image-lightbox",
    );
}

export function isInlineChatImage(node: Node): node is HTMLImageElement {
  return (
    node instanceof HTMLImageElement &&
    node.classList.contains("markdown-inline-image") &&
    Boolean(node.getAttribute("src")) &&
    !node.closest("a")
  );
}

export function isDeferredChatImage(node: Node): node is HTMLElement {
  return (
    node instanceof HTMLElement &&
    node.classList.contains("markdown-inline-image-button--deferred") &&
    Boolean(node.getAttribute("data-image-src")) &&
    !node.closest("a")
  );
}

export function isInlineChatImageElement(node: Node): node is HTMLElement {
  return isInlineChatImage(node) || isDeferredChatImage(node);
}

function inlineChatImageSource(node: HTMLElement): string {
  return node instanceof HTMLImageElement
    ? node.currentSrc || node.src
    : (node.getAttribute("data-image-src") ?? "").trim();
}

function inlineChatImageTitle(node: HTMLElement): string {
  const title =
    node instanceof HTMLImageElement
      ? node.alt.trim()
      : (node.getAttribute("data-image-alt") ?? "").trim();
  return title || t("chat.imageLightbox.untitled");
}

function inlineChatImageIndex(root: HTMLElement, image: HTMLElement): number {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  let index = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (isInlineChatImageElement(node)) {
      if (node === image) {
        return index;
      }
      index += 1;
    }
  }
  return -1;
}

function inlineChatImageFromEvent(event: Event): HTMLElement | null {
  const target = event
    .composedPath()
    .find(
      (candidate): candidate is HTMLElement =>
        candidate instanceof HTMLElement &&
        (candidate.classList.contains("markdown-inline-image") ||
          candidate.classList.contains("markdown-inline-image-button")),
    );
  const image =
    target instanceof HTMLImageElement
      ? target
      : (target?.querySelector<HTMLElement>(".markdown-inline-image") ??
        (target && isDeferredChatImage(target) ? target : null));
  return image && isInlineChatImageElement(image) ? image : null;
}

export function openInlineChatImage(
  event: Event,
  onOpenImage: ((item: ImageLightboxItem, index?: number) => void) | undefined,
  imageRoot?: HTMLElement,
): boolean {
  if (event.defaultPrevented) {
    return false;
  }
  const image = inlineChatImageFromEvent(event);
  if (!image) {
    return false;
  }
  const index = imageRoot ? inlineChatImageIndex(imageRoot, image) : undefined;
  if (index === -1) {
    return false;
  }
  event.preventDefault();
  const src = inlineChatImageSource(image);
  if (!src) {
    return false;
  }
  const title = inlineChatImageTitle(image);
  openResolvedImage(
    index !== undefined && onOpenImage ? (item) => onOpenImage(item, index) : onOpenImage,
    src,
    title,
  );
  return true;
}
