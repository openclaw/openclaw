import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

/** Observe exported synchronous filesystem calls without changing their native properties. */
export function observeMainThreadFs(matchesPath: (pathname: unknown) => boolean = () => true) {
  const originals = Object.getOwnPropertyDescriptors(fs);
  const calls = new Map<string, number>();
  let count = 0;
  const stacks = new Map<
    string,
    { api: string; stack: string; calls: number; opensForWrite: boolean }
  >();
  function record(api: string, pathname: unknown, opensForWrite = false) {
    if (!matchesPath(pathname)) {
      return;
    }
    count++;
    calls.set(api, (calls.get(api) ?? 0) + 1);
    const stack = (new Error().stack ?? "").split("\n").slice(3).join("\n");
    const key = `${api}\n${opensForWrite}\n${stack}`;
    const entry = stacks.get(key);
    if (entry) {
      entry.calls++;
    } else {
      stacks.set(key, { api, stack, calls: 1, opensForWrite });
    }
  }
  for (const [name, original] of Object.entries(fs)) {
    if (!name.endsWith("Sync") || typeof original !== "function") {
      continue;
    }
    const measured = (...args: unknown[]) => {
      const flags = args[1];
      record(
        name,
        args[0],
        name === "openSync" &&
          (typeof flags === "string"
            ? /[wa+]/u.test(flags)
            : typeof flags === "number" &&
              (flags &
                (fs.constants.O_WRONLY |
                  fs.constants.O_RDWR |
                  fs.constants.O_CREAT |
                  fs.constants.O_TRUNC |
                  fs.constants.O_APPEND)) !==
                0),
      );
      return Reflect.apply(original, fs, args);
    };
    Object.defineProperties(measured, Object.getOwnPropertyDescriptors(original));
    Object.defineProperty(fs, name, { ...originals[name], value: measured });
  }
  const native = fs.realpathSync.native;
  Object.defineProperty(fs.realpathSync, "native", {
    ...Object.getOwnPropertyDescriptor(fs.realpathSync, "native"),
    value: (...args: Parameters<typeof native>) => {
      record("realpathSync.native", args[0]);
      return Reflect.apply(native, fs.realpathSync, args);
    },
  });
  syncBuiltinESMExports();
  return {
    count: () => count,
    stacks: () => [...stacks.values()],
    calls: () => Object.fromEntries(calls),
    [Symbol.dispose]() {
      Object.defineProperties(fs, originals);
      syncBuiltinESMExports();
    },
  };
}
