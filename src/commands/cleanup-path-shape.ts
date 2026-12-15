import type path from "node:path";

export function isAnchoredCleanupPath(
  pathname: string,
  pathApi: Pick<typeof path, "isAbsolute" | "parse" | "sep">,
): boolean {
  const value = pathname.trim();
  return (
    pathApi.isAbsolute(value) && (pathApi.sep !== "\\" || pathApi.parse(value).root.length > 1)
  );
}
