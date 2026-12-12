import type { MarkdownTableMode } from "openclaw/plugin-sdk/markdown-table-runtime";
import { renderTelegramHtmlText, telegramHtmlToPlainTextFallback } from "./format.js";
import { isTelegramHtmlParseError } from "./rich-plain-fallback.js";

export type PluginCallbackTextMode = "markdown" | "html";

export async function deliverPluginCallbackText(params: {
  text: string;
  textMode?: PluginCallbackTextMode;
  tableMode?: MarkdownTableMode;
  sendHtml: (html: string) => Promise<unknown>;
  sendPlain: (text: string) => Promise<unknown>;
}): Promise<void> {
  if (!params.textMode) {
    await params.sendPlain(params.text);
    return;
  }
  const html = renderTelegramHtmlText(params.text, {
    textMode: params.textMode,
    ...(params.tableMode ? { tableMode: params.tableMode } : {}),
  });
  try {
    await params.sendHtml(html);
  } catch (error) {
    if (!isTelegramHtmlParseError(error)) {
      throw error;
    }
    await params.sendPlain(telegramHtmlToPlainTextFallback(html));
  }
}
