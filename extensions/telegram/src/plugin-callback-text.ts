import type { MarkdownTableMode } from "openclaw/plugin-sdk/markdown-table-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { renderTelegramHtmlText, telegramHtmlToPlainTextFallback } from "./format.js";
import { withTelegramPlainFallback } from "./rich-plain-fallback.js";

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
  await withTelegramPlainFallback({
    kind: "html",
    context: "plugin callback",
    plainText: telegramHtmlToPlainTextFallback(html),
    warn: logVerbose,
    sendFormatted: () => params.sendHtml(html),
    sendPlain: ({ plainText }) => params.sendPlain(plainText),
  });
}
