import { escapeMarkdownText } from "../../../../src/shared/text/escape-markdown.ts";
import { pathForRoute } from "../../app-route-paths.ts";

// An ordinary local Markdown link keeps the title and exact identity together
// across draft restoration, clipboard actions, undo and sending.
export function formatComposerSessionLink(title: string, key: string, basePath: string): string {
  const query = new URLSearchParams({ session: key }).toString().replaceAll("%3A", ":");
  const label = escapeMarkdownText(title.replace(/[\r\n]+/gu, " "), {
    escapeMathDelimiters: true,
  });
  return `[${label}](${pathForRoute("chat", basePath)}?${query})`;
}
