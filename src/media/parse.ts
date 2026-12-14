import { expectDefined } from "@openclaw/normalization-core";
import { findMarkdownImageSpans } from "../../packages/markdown-core/src/image-spans.js";
import { findMarkdownFileLinkSpans } from "../../packages/markdown-core/src/link-spans.js";
import { splitMediaOutput } from "./parse-output.js";

function lineStartBefore(text: string, offset: number) {
  return Math.max(text.lastIndexOf("\n", offset - 1), text.lastIndexOf("\r", offset - 1)) + 1;
}

function lineEndAfter(text: string, offset: number) {
  const lineBreak = /[\r\n]/g;
  lineBreak.lastIndex = offset;
  return lineBreak.exec(text)?.index ?? text.length;
}

function scanFileLinks(text: string, keepFileLink?: (destination: string) => boolean) {
  const links = findMarkdownFileLinkSpans(text);
  const spans: Array<(typeof links)[number] & { fileLink: true; keep: boolean }> = [];
  let index = 0;
  while (index < links.length) {
    const lineStart = lineStartBefore(text, expectDefined(links[index], "file link").start);
    const group: typeof links = [];
    let lineEnd = text.length;
    let cursor = lineStart;
    let standalone = true;
    for (; index < links.length; index += 1) {
      const link = expectDefined(links[index], "file link");
      if (link.start >= lineEnd) {
        break;
      }
      standalone &&= !text.slice(cursor, link.start).trim();
      cursor = link.end;
      lineEnd = lineEndAfter(text, link.end);
      group.push(link);
    }
    standalone &&= !text.slice(cursor, lineEnd).trim();
    for (const link of group) {
      spans.push({
        ...link,
        fileLink: true,
        keep: !standalone || keepFileLink?.(link.destination) === true,
      });
    }
  }
  return spans;
}

export function splitMediaFromOutput(
  raw: string,
  options: {
    extractAudioDirectives?: boolean;
    extractMarkdownImages?: boolean;
    extractMediaDirectives?: boolean;
    preserveTrailingWhitespace?: boolean;
    markdownImageAllowlist?: readonly string[];
    keepFileLink?: (destination: string) => boolean;
    onAudioDirective?: () => void;
  } = {},
): ReturnType<typeof splitMediaOutput> {
  const extractMarkdownImages =
    options.markdownImageAllowlist !== undefined || options.extractMarkdownImages === true;
  const extractFileLinks = options.extractMediaDirectives !== false;
  return splitMediaOutput(
    raw,
    options,
    extractMarkdownImages || extractFileLinks
      ? {
          scan: (text) => {
            const spans = [
              ...(extractMarkdownImages ? findMarkdownImageSpans(text) : []),
              ...(extractFileLinks ? scanFileLinks(text, options.keepFileLink) : []),
            ].toSorted((left, right) => left.start - right.start);
            let end = 0;
            return spans.filter((span) => {
              if (span.start < end) {
                return false;
              }
              end = span.end;
              return true;
            });
          },
          allowlist: options.markdownImageAllowlist,
        }
      : undefined,
  );
}
