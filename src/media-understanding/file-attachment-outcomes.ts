import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { renderDocumentTruncationNotice } from "../media/document-extraction-metadata.js";
import type {
  DocumentExtractedImage,
  DocumentExtractionMetadata,
} from "../plugins/document-extractor-types.js";

const MIME_TYPE = String.raw`([a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+)`;
const HTTP_TOKEN = String.raw`[a-z0-9!#$%&'*+.^_\x60|~-]+`;
const HTTP_QUOTED_STRING = String.raw`"(?:[\t !#-\[\]-~]|\\[\t -~])*"`;
const MIME_PARAMETER = String.raw`[ \t]*;[ \t]*${HTTP_TOKEN}=(?:${HTTP_TOKEN}|${HTTP_QUOTED_STRING})`;
const MIME_TYPE_WITH_OPTIONAL_PARAMS = new RegExp(
  String.raw`^${MIME_TYPE}(?:${MIME_PARAMETER})*$`,
  "i",
);
const MARKER_MIME_MAX_CHARS = 100;

export function sanitizeMimeType(value?: string): string | undefined {
  const trimmed = normalizeOptionalString(value);
  if (!trimmed) {
    return undefined;
  }
  const match = trimmed.match(MIME_TYPE_WITH_OPTIONAL_PARAMS);
  return match?.[1]?.toLowerCase();
}

function markerSafeMime(value?: string): string | undefined {
  const mime = sanitizeMimeType(value);
  return mime && mime.length <= MARKER_MIME_MAX_CHARS ? mime : undefined;
}

export type FileAttachmentOutcome =
  | {
      kind: "extracted";
      text: string;
      images: DocumentExtractedImage[];
      metadata?: DocumentExtractionMetadata;
    }
  | {
      kind: "rendered-to-images";
      images: DocumentExtractedImage[];
      metadata?: DocumentExtractionMetadata;
    }
  | { kind: "no-extractable-text"; metadata?: DocumentExtractionMetadata }
  | { kind: "unsupported-format"; mime?: string; localPath?: string }
  | { kind: "policy-rejected"; mime?: string }
  | { kind: "read-failure" }
  | { kind: "too-large"; limitBytes?: number }
  | { kind: "url-sources-disabled" }
  | { kind: "claimed-elsewhere" };

export function resolveFileExtractionOutcome(extraction: {
  text?: string;
  images?: DocumentExtractedImage[];
  metadata?: DocumentExtractionMetadata;
}): FileAttachmentOutcome {
  const text = extraction.text ?? "";
  const images = extraction.images ?? [];
  const metadata = extraction.metadata ? { metadata: extraction.metadata } : {};
  if (text.trim() || extraction.metadata?.textTruncated) {
    return { kind: "extracted", text, images, ...metadata };
  }
  return images.length > 0
    ? { kind: "rendered-to-images", images, ...metadata }
    : { kind: "no-extractable-text", ...metadata };
}

const MARKER_LOCAL_PATH_MAX_CHARS = 300;
const POSIX_ABSOLUTE_PATH = /^\//;
const WINDOWS_ABSOLUTE_PATH = /^[A-Za-z]:\\/;
const MARKER_PATH_SAFE = /^[\p{L}\p{M}\p{N} /\\:._-]+$/u;

function markerSafeLocalPath(value?: string, allowWorkspaceRelative = false): string | undefined {
  if (!value || value.length > MARKER_LOCAL_PATH_MAX_CHARS) {
    return undefined;
  }
  const isAbsolute = POSIX_ABSOLUTE_PATH.test(value) || WINDOWS_ABSOLUTE_PATH.test(value);
  if (
    !isAbsolute &&
    (!allowWorkspaceRelative ||
      value.includes("\\") ||
      value.split("/").some((segment) => !segment || segment === "." || segment === ".."))
  ) {
    return undefined;
  }
  return MARKER_PATH_SAFE.test(value) ? value : undefined;
}

const SKIPPED_FILE_OUTCOME_KINDS = new Set<FileAttachmentOutcome["kind"]>([
  "unsupported-format",
  "policy-rejected",
  "read-failure",
  "too-large",
  "url-sources-disabled",
]);

function formatInlineByteLimit(limitBytes: number | undefined): string {
  if (!limitBytes || limitBytes <= 0) {
    return "";
  }
  if (limitBytes >= 1024 * 1024 && limitBytes % (1024 * 1024) === 0) {
    return ` (inline limit ${limitBytes / (1024 * 1024)} MiB)`;
  }
  if (limitBytes >= 1024 && limitBytes % 1024 === 0) {
    return ` (inline limit ${limitBytes / 1024} KiB)`;
  }
  return ` (inline limit ${limitBytes} bytes)`;
}

export function isSkippedFileOutcome(outcome: FileAttachmentOutcome): boolean {
  return SKIPPED_FILE_OUTCOME_KINDS.has(outcome.kind);
}

export function renderFileAttachmentOutcome(
  outcome: FileAttachmentOutcome,
  options?: { selfServeLocalPath?: string | false },
): string | null {
  switch (outcome.kind) {
    case "extracted":
      return [renderDocumentTruncationNotice(outcome.metadata), outcome.text]
        .filter(Boolean)
        .join("\n");
    case "rendered-to-images":
      return [renderDocumentTruncationNotice(outcome.metadata), "[PDF content rendered to images]"]
        .filter(Boolean)
        .join("\n");
    case "no-extractable-text":
      return [renderDocumentTruncationNotice(outcome.metadata), "[No extractable text]"]
        .filter(Boolean)
        .join("\n");
    case "unsupported-format": {
      const mime = markerSafeMime(outcome.mime);
      const formatClause = mime
        ? `Unsupported document format: ${mime}.`
        : "Unsupported document format.";
      const localPath = markerSafeLocalPath(
        options?.selfServeLocalPath === false
          ? undefined
          : (options?.selfServeLocalPath ?? outcome.localPath),
        typeof options?.selfServeLocalPath === "string",
      );
      const formatHint = outcome.mime?.startsWith("application/vnd.openxmlformats-officedocument")
        ? " (this Office file is a zip archive containing XML)"
        : "";
      return localPath
        ? [
            `[${formatClause} The approved local file path is on the next line. Its text is not extracted automatically. Read the file yourself with your tools before answering${formatHint}; do not ask the user to paste the contents.]`,
            localPath,
          ].join("\n")
        : `[${formatClause} PDF and plain-text attachments can be read.]`;
    }
    case "policy-rejected": {
      const mime = markerSafeMime(outcome.mime);
      return mime ? `[Attachment type not allowed: ${mime}]` : "[Attachment type not allowed]";
    }
    case "read-failure":
      return "[Attachment could not be read]";
    case "too-large":
      return `[Attachment too large for inline extraction${formatInlineByteLimit(outcome.limitBytes)}]`;
    case "url-sources-disabled":
      return "[Attachment skipped: URL file sources are disabled]";
    case "claimed-elsewhere":
      return null;
    default:
      return outcome satisfies never;
  }
}
