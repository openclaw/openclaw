import { FILE_REF_EXTENSIONS_WITH_TLD, tokenizeHtmlTags } from "openclaw/plugin-sdk/text-chunking";
import { escapeRegExp } from "openclaw/plugin-sdk/text-utility-runtime";
import { escapeTelegramHtml } from "./format-html.js";

let fileReferencePatterns: { standalone: RegExp; orphanedTld: RegExp } | undefined;

export function transformUnprotectedTelegramHtmlText(
  html: string,
  protectedTags: readonly string[],
  transformText: (text: string) => string,
): string {
  const depths = protectedTags.map((name) => ({ name, depth: 0 }));
  let result = "";
  let lastIndex = 0;
  const transform = (text: string) =>
    depths.some(({ depth }) => depth > 0) ? text : transformText(text);
  for (const tag of tokenizeHtmlTags(html)) {
    result += transform(html.slice(lastIndex, tag.start));
    const tracked = depths.find(({ name }) => name === tag.name);
    if (tracked) {
      tracked.depth = tag.closing ? Math.max(0, tracked.depth - 1) : tracked.depth + 1;
    }
    result += html.slice(tag.start, tag.end);
    lastIndex = tag.end;
  }
  return result + transform(html.slice(lastIndex));
}

export function wrapFileReferencesInHtml(html: string): string {
  return transformUnprotectedTelegramHtmlText(html, ["code", "pre", "a"], (text) => {
    if (!text.includes(".")) {
      return text;
    }
    if (!fileReferencePatterns) {
      const fileExtensionsPattern = Array.from(FILE_REF_EXTENSIONS_WITH_TLD)
        .map(escapeRegExp)
        .join("|");
      fileReferencePatterns = {
        standalone: new RegExp(
          `(^|[^a-zA-Z0-9_\\-/])([a-zA-Z0-9_.\\-./]+\\.(?:${fileExtensionsPattern}))(?=$|[^a-zA-Z0-9_\\-/])`,
          "gi",
        ),
        orphanedTld: new RegExp(
          `([^a-zA-Z0-9]|^)([A-Za-z]\\.(?:${fileExtensionsPattern}))(?=[^a-zA-Z0-9/]|$)`,
          "g",
        ),
      };
    }
    const { standalone, orphanedTld } = fileReferencePatterns;
    const wrapOrphaned = (segment: string) =>
      segment.replace(orphanedTld, (match, prefix: string, tld: string) =>
        prefix === ">" ? match : `${prefix}<code>${escapeTelegramHtml(tld)}</code>`,
      );
    let result = "";
    let cursor = 0;
    for (const match of text.matchAll(standalone)) {
      const [full, prefix = "", filename = ""] = match;
      result += wrapOrphaned(text.slice(cursor, match.index));
      result += filename.startsWith("//")
        ? full
        : `${prefix}<code>${escapeTelegramHtml(filename)}</code>`;
      cursor = match.index + full.length;
    }
    return result + wrapOrphaned(text.slice(cursor));
  });
}
