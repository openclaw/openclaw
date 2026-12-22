import fs from "node:fs/promises";
import path from "node:path";
import { lstatIfExists } from "../../infra/path-existence.js";
import { lockWorktreeForClone } from "./git-lock.js";
export async function protectCloneRegistration(params: {
  repoRoot: string;
  destination: string;
  gitDir: string;
  source: string;
  marker: Buffer;
  options: Parameters<typeof lockWorktreeForClone>[2];
  rollbackGuard: () => void;
  preserve: () => void;
}) {
  const { repoRoot, destination, gitDir, source, marker, options, rollbackGuard, preserve } =
    params;
  // A warm slot is renamed, so capture its marker before moving it.
  const expected = await fs.readFile(path.join(source, ".git"));
  const unlock = await lockWorktreeForClone(
    { repoRoot, path: destination },
    gitDir,
    options,
    rollbackGuard,
  );
  let locked = true;
  const release = async () => {
    if (!locked) {
      return;
    }
    locked = false;
    try {
      await unlock();
    } catch (error) {
      preserve();
      throw error;
    }
  };
  const restore = async (guard: () => void) => {
    guard();
    try {
      const dir = await lstatIfExists(destination, "ENOENT");
      if (!dir) {
        return false;
      }
      const markerPath = path.join(destination, ".git");
      if (dir.isDirectory()) {
        const copied = await lstatIfExists(markerPath, "ENOENT");
        if (!copied) {
          return false;
        }
        if (
          copied.isFile() &&
          copied.nlink === 1 &&
          copied.size === expected.length &&
          expected.equals(await fs.readFile(markerPath))
        ) {
          guard();
          await fs.unlink(markerPath);
          guard();
          await fs.writeFile(markerPath, marker, { flag: "wx" });
          return true;
        }
      }
      throw new Error("Worktree clone marker changed; preserve the checkout for recovery.");
    } catch (error) {
      preserve();
      throw error;
    }
  };
  return { release, restore, [Symbol.asyncDispose]: release };
}
