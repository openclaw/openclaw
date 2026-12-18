import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { ignoreMissingPath } from "../infra/errno.js";
import { isManagedReleaseRoot } from "../infra/git-release-paths.js";
import { resolvePrefix } from "./store.js";

export async function canWriteUpdatePackage(
  root: string,
  installKind: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (installKind !== "package" || isManagedReleaseRoot(root, resolvePrefix(env))) {
    return true;
  }
  try {
    const marker = path.join(root, ".openclaw-launcher");
    const exists = await fs.stat(marker).catch(ignoreMissingPath);
    await fs.access(exists ? marker : root, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}
