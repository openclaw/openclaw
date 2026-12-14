import { findMarkdownImageSpans } from "../../packages/markdown-core/src/image-spans.js";
import { findMarkdownFileLinkSpans } from "../../packages/markdown-core/src/link-spans.js";
import { splitMediaOutput } from "./parse-output.js";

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
              ...(extractFileLinks
                ? findMarkdownFileLinkSpans(text).map((link) => ({
                    start: link.start,
                    end: link.end,
                    destination: link.destination,
                    fileLink: true as const,
                    keep: options.keepFileLink?.(link.destination) === true,
                  }))
                : []),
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
