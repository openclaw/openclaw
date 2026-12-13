const SANDBOX_PATH_LINK = /^sandbox:\/(?!\/)/i;

/** Returns the file URL an explicit Markdown file link names, if any. */
export function markdownFileLinkDestination(url: string): string | undefined {
  if (/^file:/i.test(url)) {
    return url;
  }
  return SANDBOX_PATH_LINK.test(url) ? `file://${url.slice(8)}` : undefined;
}
