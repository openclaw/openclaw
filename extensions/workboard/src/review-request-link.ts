/**
 * The one link rule for review requests, shared by the store (which refuses an unsafe
 * link at the write, by name) and the Control UI (which renders a link only when it
 * passes). An allowed link is a site-relative path ("/...") or an absolute http(s) URL.
 * A protocol-relative "//host" value is not a site-relative path - a browser reads it as
 * an absolute URL - so it is refused like every other scheme. Browser-safe on purpose:
 * this file must not import node built-ins.
 */
export function isSafeWorkboardReviewRequestLink(value: string): boolean {
  if (value.startsWith("/")) {
    return !value.startsWith("//") && !value.startsWith("/\\");
  }
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}
