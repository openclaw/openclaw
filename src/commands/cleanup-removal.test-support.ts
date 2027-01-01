import type { PathLike } from "node:fs";
import fs from "node:fs/promises";
import { vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";

// Stop just the selected effect. The caller resumes the real removal once it has
// checked ownership while the path is still present.
export function pauseRemovalAt(pathname: string, operation: "rm" | "unlink" = "rm") {
  const started = createDeferred(),
    resumed = createDeferred();
  const pause = async (target: PathLike) => {
    if (target === pathname) {
      started.resolve();
      await resumed.promise;
    }
  };
  const rm = fs.rm;
  const unlink = fs.unlink;
  const spy =
    operation === "unlink"
      ? vi.spyOn(fs, "unlink").mockImplementation(async (target) => {
          await pause(target);
          return unlink(target);
        })
      : vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
          await pause(target);
          return rm(target, options);
        });
  return { started: started.promise, resume: resumed.resolve, restore: () => spy.mockRestore() };
}
