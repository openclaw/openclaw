import { escapeMarkdownText } from "../../../../src/shared/text/escape-markdown.ts";
import { pathForRoute } from "../../app-route-paths.ts";

export function formatComposerSessionLink(title: string, key: string, basePath: string): string {
  const query = new URLSearchParams({ session: key }).toString().replaceAll("%3A", ":");
  return `[${escapeMarkdownText(title.replace(/[\r\n]+/gu, " "))}](${pathForRoute("chat", basePath)}?${query})`;
}
