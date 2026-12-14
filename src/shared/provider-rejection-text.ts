import { escapeMarkdownText } from "./text/escape-markdown.js";

const PREFIX = "LLM request rejected: ";

export function formatProviderRejectionMarkdown(detail: string): string {
  return PREFIX + escapeMarkdownText(detail);
}

export function plainTextProviderRejection(summary: string): string {
  if (!summary.startsWith(PREFIX) || !summary.includes("\\")) {
    return summary;
  }
  const detail = summary.slice(PREFIX.length).replace(/\\(.)/gu, "$1");
  return formatProviderRejectionMarkdown(detail) === summary ? PREFIX + detail : summary;
}
