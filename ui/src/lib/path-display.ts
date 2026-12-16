/** Last nonempty segment for either path separator; preserves filesystem roots. */
export function pathDisplayName(path: string): string {
  return path.split(/[\\/]/).findLast(Boolean) ?? path;
}

export function shortenHomePath(input: string): string {
  return input
    .replace(/^\/(?:Users|home)\/[^/]+(\/|$)/, "~$1")
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(\\|$)/i, "~$1");
}
