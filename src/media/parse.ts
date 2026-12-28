import { mimeTypeFromFilePath } from "@openclaw/media-core/mime";
import { expectDefined } from "@openclaw/normalization-core";
import { findMarkdownImageSpans } from "../../packages/markdown-core/src/image-spans.js";
import { findMarkdownFileLinkSpans } from "../../packages/markdown-core/src/link-spans.js";
import { parseInlineDirectives } from "../utils/directive-tags-batch.js";
import { createInlineMediaExtractor, splitMediaOutput } from "./parse-output.js";

function scanFileLinks(text: string, keepFileLink?: (destination: string) => boolean) {
  const links = findMarkdownFileLinkSpans(text);
  const spans: Array<(typeof links)[number] & { fileLink: true; keep: boolean }> = [];
  const lineBreak = /[\r\n]/g;
  let lineStart = 0;
  let lineEnd = -1;
  const advanceTo = (offset: number) => {
    while (lineEnd < offset) {
      if (lineEnd >= 0) {
        lineStart = lineEnd + 1;
      }
      lineEnd = lineBreak.exec(text)?.index ?? text.length;
      if (lineEnd === text.length) {
        break;
      }
    }
  };
  let index = 0;
  while (index < links.length) {
    advanceTo(expectDefined(links[index], "file link").start);
    const group: typeof links = [];
    let cursor = lineStart;
    let standalone = true;
    for (; index < links.length; index += 1) {
      const link = expectDefined(links[index], "file link");
      if (group.length > 0 && link.start > lineEnd) {
        break;
      }
      standalone &&= !text.slice(cursor, link.start).trim();
      cursor = link.end;
      advanceTo(link.end);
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
    knownMediaUrls?: ReadonlySet<string>;
    relativeMedia?: "prepare" | "preserve-list";
    onAudioDirective?: () => void;
  } = {},
): ReturnType<typeof splitMediaOutput> & { relativeMediaSplits?: ReadonlyMap<string, string[]> } {
  const extractMarkdownImages =
    options.markdownImageAllowlist !== undefined || options.extractMarkdownImages === true;
  const extractFileLinks = options.extractMediaDirectives !== false;
  let relativeMediaSplits: Map<string, string[]> | undefined;
  const result = splitMediaOutput(
    raw,
    {
      ...options,
      isMediaFile: (source) => Boolean(mimeTypeFromFilePath(source)),
      onRelativeMediaGroup: (source, parts) => {
        (relativeMediaSplits ??= new Map()).set(source, parts);
      },
      extractAudioDirectives:
        options.extractAudioDirectives === false ? false : parseInlineDirectives,
    },
    extractMarkdownImages || extractFileLinks
      ? createInlineMediaExtractor((text) => {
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
        }, options)
      : undefined,
  );
  return relativeMediaSplits ? { ...result, relativeMediaSplits } : result;
}
