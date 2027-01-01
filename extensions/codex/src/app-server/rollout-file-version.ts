import type { Stats } from "node:fs";

export function canResumeCodexRollout(previous: Stats, current: Stats): boolean {
  return (
    previous.dev === current.dev &&
    previous.ino === current.ino &&
    previous.birthtimeMs === current.birthtimeMs &&
    (previous.size < current.size ||
      (previous.size === current.size &&
        previous.mtimeMs === current.mtimeMs &&
        previous.ctimeMs === current.ctimeMs))
  );
}
