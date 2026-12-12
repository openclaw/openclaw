import { resolveMessageLocale } from "./message-locale.js";
import { escapeMarkdownText } from "./text/escape-markdown.js";

const PREFIX = { en: "LLM request rejected: ", de: "Modellanfrage abgewiesen: " };

/** The receipt shares its sanitized Markdown with channel delivery and saved chat history. */
export function formatProviderRejectionMarkdown(detail: string, locale?: string): string {
  return PREFIX[resolveMessageLocale(locale)] + escapeMarkdownText(detail);
}

/** Recover the literal excerpt for text-only surfaces, without interpreting provider markup. */
export function plainTextProviderRejection(summary: string): string {
  const locale = summary.startsWith(PREFIX.de) ? "de" : "en";
  const prefix = PREFIX[locale];
  if (!summary.startsWith(prefix) || !summary.includes("\\")) {
    return summary;
  }
  const detail = summary.slice(prefix.length).replace(/\\(.)/gu, "$1");
  // Noncanonical notices can contain paths or regular expressions with real backslashes.
  return formatProviderRejectionMarkdown(detail, locale) === summary ? prefix + detail : summary;
}
