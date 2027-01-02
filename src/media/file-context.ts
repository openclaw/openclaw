import { sanitizeUntrustedFileName } from "@openclaw/fs-safe/advanced";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { escapeXml } from "../shared/xml.js";

const FILE_TAG_INVISIBLE = "[\\p{Cf}\\u034f]*";
const FILE_TAG_NAME = `f${FILE_TAG_INVISIBLE}i${FILE_TAG_INVISIBLE}l${FILE_TAG_INVISIBLE}e`;
const FILE_CLOSE_TAG_PATTERN = new RegExp(
  `<[\\s\\p{Cf}\\u034f]*/[\\s\\p{Cf}\\u034f]*${FILE_TAG_NAME}(?![a-z0-9_])([^<>]*)(>)?`,
  "giu",
);
const FILE_OPEN_TAG_PATTERN = new RegExp(
  `<[\\s\\p{Cf}\\u034f]*${FILE_TAG_NAME}(?![a-z0-9_])`,
  "giu",
);

export function renderFileContextBlock(params: {
  filename?: string | null;
  fallbackName?: string;
  mimeType?: string | null;
  content: string;
  surroundContentWithNewlines?: boolean;
}): string {
  const fallbackName = normalizeOptionalString(params.fallbackName) ?? "attachment";
  const normalizedName =
    normalizeOptionalString(
      typeof params.filename === "string" ? params.filename.replace(/[\r\n\t]+/g, " ") : undefined,
    ) ?? "";
  const safeName = sanitizeUntrustedFileName(normalizedName, fallbackName);
  const safeContent = params.content
    .replace(
      FILE_CLOSE_TAG_PATTERN,
      (_match, rest: string, close?: string) => `&lt;/file${rest}${close ? "&gt;" : ""}`,
    )
    .replace(FILE_OPEN_TAG_PATTERN, "&lt;file");
  const mimeType = normalizeOptionalString(params.mimeType);
  const attrs = [
    `name="${escapeXml(safeName)}"`,
    mimeType ? `mime="${escapeXml(mimeType)}"` : undefined,
  ]
    .filter(Boolean)
    .join(" ");

  if (params.surroundContentWithNewlines === false) {
    return `<file ${attrs}>${safeContent}</file>`;
  }
  return `<file ${attrs}>\n${safeContent}\n</file>`;
}
