import { renderTelegramHtmlText } from "./format.js";
import { isTelegramHtmlParseError } from "./rich-plain-fallback.js";

export type PluginCallbackTextMode = "markdown" | "html";

/**
 * Delivers text from a plugin interactive handler with optional Telegram HTML
 * formatting. Without a textMode the text is sent exactly as before; with one it
 * is rendered like the outbound send paths and falls back to plain text when
 * Telegram rejects the entities.
 */
export async function deliverPluginCallbackText(params: {
  text: string;
  textMode?: PluginCallbackTextMode;
  sendHtml: (html: string) => Promise<unknown>;
  sendPlain: (text: string) => Promise<unknown>;
}): Promise<void> {
  if (!params.textMode) {
    await params.sendPlain(params.text);
    return;
  }
  const html =
    params.textMode === "html"
      ? params.text
      : renderTelegramHtmlText(params.text, { textMode: "markdown" });
  try {
    await params.sendHtml(html);
  } catch (error) {
    if (!isTelegramHtmlParseError(error)) {
      throw error;
    }
    await params.sendPlain(params.text);
  }
}
