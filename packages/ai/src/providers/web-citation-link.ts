import { escapeChatMarkdownText } from "@openclaw/normalization-core/markdown-escape";

export function addWebCitationLink(
  links: Map<string, string>,
  target: unknown,
  label: unknown,
): void {
  if (typeof target !== "string") {
    return;
  }
  const url = URL.parse(target);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || links.has(url.href)) {
    return;
  }
  const title = typeof label === "string" && label.trim() ? label : url.hostname;
  const escapedLabel = escapeChatMarkdownText(title.replace(/\s+/gu, " "));
  const href = url.href.replace(
    /[()<>\\\s]/gu,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
  links.set(url.href, "[" + escapedLabel + "](" + href + ")");
}
