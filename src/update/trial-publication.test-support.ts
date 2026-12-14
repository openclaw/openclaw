import fs from "node:fs/promises";
import path from "node:path";
import { vi } from "vitest";
import * as durability from "../infra/directory-durability.js";

/** Fault only the trial writer's real rename/sync boundary, preserving earlier staging writes. */
export function failTrialPublication(prefix: string, phase: "rename" | "directory-sync") {
  const file = path.join(prefix, "releases", ".trial");
  const error = Object.assign(new Error(`fixture trial ${phase} failed`), { code: "EIO" });
  const rename = fs.rename;
  const sync = durability.syncDirectoryIfSupported;
  let published = false;
  let pendingFailure = true;
  vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
    if (pendingFailure && target === file && phase === "rename") {
      pendingFailure = false;
      throw error;
    }
    await rename(source, target);
    if (target === file) {
      published = true;
    }
  });
  vi.spyOn(durability, "syncDirectoryIfSupported").mockImplementation(async (directory) => {
    if (
      pendingFailure &&
      published &&
      phase === "directory-sync" &&
      directory === path.dirname(file)
    ) {
      pendingFailure = false;
      throw error;
    }
    return sync(directory);
  });
  return { error, published: () => published };
}
