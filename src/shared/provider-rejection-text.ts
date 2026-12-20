import { resolveMessageLocale } from "./message-locale.js";
import { escapeMarkdownText } from "./text/escape-markdown.js";

const PREFIX = { en: "LLM request rejected: ", de: "Modellanfrage abgewiesen: " };

export function formatProviderRejectionMarkdown(detail: string, locale?: string): string {
  return PREFIX[resolveMessageLocale(locale)] + escapeMarkdownText(detail);
}

export function plainTextProviderRejection(summary: string): string {
  const locale = summary.startsWith(PREFIX.de) ? "de" : "en";
  const prefix = PREFIX[locale];
  if (!summary.startsWith(prefix) || !summary.includes("\\")) {
    return summary;
  }
  const detail = summary.slice(prefix.length).replace(/\\(.)/gu, "$1");
  return formatProviderRejectionMarkdown(detail, locale) === summary ? prefix + detail : summary;
}
