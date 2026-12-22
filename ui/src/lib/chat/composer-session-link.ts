import { escapeChatMarkdownText } from "@openclaw/normalization-core/string-normalization";
import { pathForRoute } from "../../app-route-paths.ts";

export function formatComposerSessionLink(title: string, key: string, basePath: string): string {
  const query = new URLSearchParams({ session: key }).toString().replaceAll("%3A", ":");
  return `[${escapeChatMarkdownText(title.replace(/[\r\n]+/gu, " "))}](${pathForRoute("chat", basePath)}?${query})`;
}
