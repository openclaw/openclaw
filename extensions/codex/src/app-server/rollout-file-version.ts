import type { Stats } from "node:fs";

/** Codex opens plain rollouts in append mode. A replacement or observed shrink starts over. */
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
