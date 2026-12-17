import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function createProcessGroupTimingPreload(
  directory: string,
  { accelerateClock = true }: { accelerateClock?: boolean } = {},
) {
  const preloadPath = join(directory, "preload.cjs");
  writeFileSync(
    preloadPath,
    [
      ...(accelerateClock
        ? [
            "const realNow = Date.now.bind(Date);",
            "const startedAt = realNow();",
            "Date.now = () => startedAt + (realNow() - startedAt) * 100;",
          ]
        : []),
      "const realSetTimeout = globalThis.setTimeout;",
      "globalThis.setTimeout = (callback, delay, ...args) =>",
      "  realSetTimeout(callback, delay === 5000 ? 50 : delay, ...args);",
    ].join("\n"),
  );
  return preloadPath;
}
