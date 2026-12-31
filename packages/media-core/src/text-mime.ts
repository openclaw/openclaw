const TEXT_APPLICATION_MIME = /^application\/(?:json|javascript|xml|yaml|x-yaml)$/;

export function isTextMime(normalized: string): boolean {
  return (
    normalized.startsWith("text/") ||
    TEXT_APPLICATION_MIME.test(normalized) ||
    normalized.endsWith("+json") ||
    normalized.endsWith("+xml")
  );
}
