import { findMarkdownImageSpans } from "../../packages/markdown-core/src/image-spans.js";
import { findMarkdownFileLinkSpans } from "../../packages/markdown-core/src/link-spans.js";
import { isValidMedia, splitMediaOutput } from "./parse-output.js";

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
  let text = "";
  let cursor = 0;
  const fileLinks = (extractFileLinks ? findMarkdownFileLinkSpans(raw) : []).map((link) => {
    text += raw.slice(cursor, link.start);
    cursor = link.end;
    const label = link.label.trimStart();
    const kept =
      label &&
      !/^(?:`{3}|~{3})/.test(label) &&
      isValidMedia(link.destination, { allowSpaces: true });
    text += kept ? label : "";
    const start = text.length;
    text += kept ? link.link : raw.slice(link.start, link.end);
    return { start, end: text.length, destination: link.destination, fileLink: true as const };
  });
  text += raw.slice(cursor);
  return splitMediaOutput(
    text,
    options,
    extractMarkdownImages || extractFileLinks
      ? {
          scan: (source) => {
            const spans = [
              ...(extractMarkdownImages ? findMarkdownImageSpans(source) : []),
              ...fileLinks,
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
