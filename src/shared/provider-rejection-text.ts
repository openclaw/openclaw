import { escapeMarkdownText } from "./text/escape-markdown.js";

const PREFIX = "LLM request rejected: ";

/** The receipt shares its sanitized Markdown with channel delivery and saved chat history. */
export function formatProviderRejectionMarkdown(detail: string): string {
  return PREFIX + escapeMarkdownText(detail);
}

/** Recover the literal excerpt for text-only surfaces, without interpreting provider markup. */
export function plainTextProviderRejection(summary: string): string {
  if (!summary.startsWith(PREFIX) || !summary.includes("\\")) {
    return summary;
  }
  const detail = summary.slice(PREFIX.length).replace(/\\(.)/gu, "$1");
  // Noncanonical notices can contain paths or regular expressions with real backslashes.
  return formatProviderRejectionMarkdown(detail) === summary ? PREFIX + detail : summary;
}
