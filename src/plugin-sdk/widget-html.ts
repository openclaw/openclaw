const COMPLETE_HTML_DOCUMENT_PATTERN = /^(?:<!doctype\s+html\b|<html\b)/i;

export const WIDGET_CDN_ORIGINS: readonly string[] = Object.freeze([
  "https://cdnjs.cloudflare.com",
  "https://cdn.jsdelivr.net",
  "https://esm.sh",
  "https://unpkg.com",
  "https://fonts.googleapis.com",
  "https://fonts.gstatic.com",
  "https://fonts.bunny.net",
]);

export class WidgetHtmlInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}

export function isCompleteHtmlDocument(html: string): boolean {
  return COMPLETE_HTML_DOCUMENT_PATTERN.test(html.trimStart());
}

export function assertWidgetHtmlSize(
  html: string,
  maxSize: number,
  options: {
    inputName?: string;
    unit?: "bytes" | "characters";
  } = {},
): void {
  const inputName = options.inputName ?? "html";
  const unit = options.unit ?? "bytes";
  const size = unit === "bytes" ? new TextEncoder().encode(html).byteLength : html.length;
  if (size > maxSize) {
    throw new WidgetHtmlInputError(`${inputName} exceeds maximum size (${maxSize} ${unit})`);
  }
}
