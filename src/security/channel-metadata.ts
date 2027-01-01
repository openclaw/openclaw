import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
import { sanitizeModelSpecialTokens, wrapExternalContent } from "./external-content.js";

const DEFAULT_MAX_CHARS = 800;
const DEFAULT_MAX_ENTRY_CHARS = 400;

function normalizeEntry(entry: string): string {
  return entry.replace(/\s+/g, " ").trim();
}

function truncateText(value: string, maxChars: number): string {
  if (maxChars <= 0) {
    return "";
  }
  return truncateWithMarker(value, maxChars, { marker: "...", reserve: 3, trimEnd: true });
}

type ChannelMetadataParams = {
  source: string;
  label: string;
  entries: Array<string | null | undefined>;
  maxChars?: number;
};

function channelMetadataText(params: ChannelMetadataParams): string | undefined {
  const cleaned = params.entries
    .map((entry) => (typeof entry === "string" ? normalizeEntry(entry) : ""))
    .filter((entry) => Boolean(entry))
    .map((entry) => truncateText(entry, DEFAULT_MAX_ENTRY_CHARS));
  const deduped = uniqueStrings(cleaned);
  if (deduped.length === 0) {
    return undefined;
  }

  const body = deduped.join("\n");
  const header = `Channel metadata (${params.source})`;
  const labeled = `${params.label}:\n${body}`;
  return truncateText(`${header}\n${labeled}`, params.maxChars ?? DEFAULT_MAX_CHARS);
}

export function buildPlainChannelMetadata(params: ChannelMetadataParams): string | undefined {
  const text = channelMetadataText(params);
  return text === undefined ? undefined : sanitizeModelSpecialTokens(text);
}

export function buildChannelMetadata(params: ChannelMetadataParams): string | undefined {
  const text = channelMetadataText(params);
  if (text === undefined) {
    return undefined;
  }
  return wrapExternalContent(text, {
    source: "channel_metadata",
    includeWarning: false,
  });
}

/** @deprecated Use buildChannelMetadata. Removal: after 2026-09-08 (see sdk-untrusted-context-identifier-aliases). */
export const buildUntrustedChannelMetadata = buildChannelMetadata;
