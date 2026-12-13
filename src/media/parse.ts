import { mimeTypeFromFilePath } from "@openclaw/media-core/mime";
import { findMarkdownImageSpans } from "../../packages/markdown-core/src/image-spans.js";
import { findMarkdownFileLinkSpans } from "../../packages/markdown-core/src/link-spans.js";
import { splitMediaOutput } from "./parse-output.js";

/** Splits tool/stdout text into visible text, media attachments, voice tags, and ordered segments. */
export function splitMediaFromOutput(
  raw: string,
  /** Controls which non-MEDIA syntaxes may be lifted into media attachments. */
  options: {
    extractAudioDirectives?: boolean;
    extractMarkdownImages?: boolean;
    extractMediaDirectives?: boolean;
    preserveTrailingWhitespace?: boolean;
    markdownImageAllowlist?: readonly string[];
    /** Observes accepted audio directives after media extraction. */
    onAudioDirective?: () => void;
  } = {},
): ReturnType<typeof splitMediaOutput> {
  // The public parser's allowlist opts into image extraction even when the flag is false.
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
                ? findMarkdownFileLinkSpans(text)
                    .filter(
                      (link) =>
                        link.sandbox || mimeTypeFromFilePath(link.destination) !== "text/html",
                    )
                    .map((link) => ({
                      start: link.start,
                      end: link.end,
                      destination: link.destination,
                      fileLink: true as const,
                    }))
                : []),
            ].toSorted((left, right) => left.start - right.start);
            // A linked preview's outer attachment owns the nested image source.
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
