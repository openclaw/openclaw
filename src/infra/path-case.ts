import { probePathCaseInsensitiveSync } from "@openclaw/fs-safe/advanced";

export { probePathCaseInsensitiveSync as tryResolvePathCaseInsensitive } from "@openclaw/fs-safe/advanced";

export function swapAsciiCase(value: string): string {
  return value.replace(/[A-Za-z]/g, (char) => {
    const lower = char.toLowerCase();
    return char === lower ? char.toUpperCase() : lower;
  });
}

export function sameFsObject<T extends number | bigint>(
  a: Readonly<{ dev: T; ino: T }>,
  b: Readonly<{ dev: T; ino: T }>,
): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

export function isPathCaseInsensitive(value: string): boolean {
  return (
    probePathCaseInsensitiveSync(value) ??
    (process.platform === "darwin" || process.platform === "win32")
  );
}
