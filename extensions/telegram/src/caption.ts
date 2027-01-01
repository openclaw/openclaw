import { countTelegramHtmlVisibleCharacters, resolveTelegramHtmlVisibleText } from "./format.js";

export const TELEGRAM_MAX_CAPTION_LENGTH = 1024;
export const telegramCaptionDeliveryMetadata = new WeakSet<object>();

export function splitTelegramCaption(
  text?: string,
  renderedHtml?: string,
): {
  caption?: string;
  followUpText?: string;
} {
  const trimmed = text?.trim() ?? "";
  if (!trimmed) {
    return { caption: undefined, followUpText: undefined };
  }
  const visibleLength =
    renderedHtml === undefined ? trimmed.length : countTelegramHtmlVisibleCharacters(renderedHtml);
  return visibleLength > TELEGRAM_MAX_CAPTION_LENGTH
    ? { caption: undefined, followUpText: trimmed }
    : { caption: trimmed, followUpText: undefined };
}

export function resolveTelegramPlainCaption(
  caption: string | undefined,
  renderedHtml: string | undefined,
): string | undefined {
  if (
    caption === undefined ||
    caption.length <= TELEGRAM_MAX_CAPTION_LENGTH ||
    renderedHtml === undefined
  ) {
    return caption;
  }
  return resolveTelegramHtmlVisibleText(renderedHtml);
}
