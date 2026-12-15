import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { ignoreMissingPath } from "../infra/errno.js";
import { resolvePrefix } from "./store.js";

export async function canWriteUpdatePackage(
  root: string,
  installKind: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (
    installKind !== "package" ||
    root.startsWith(path.join(resolvePrefix(env), "releases") + path.sep)
  ) {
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

export async function checkUpdatePackageWriteAccess(
  root: string,
  installKind: string,
  env: NodeJS.ProcessEnv,
) {
  if (await canWriteUpdatePackage(root, installKind, env)) {
    return null;
  }
  return {
    reason: "package-not-writable",
    message: `The global package at ${root} is not writable. Run the update as the user that owns it${process.platform !== "win32" ? ", or, if OpenClaw runs as a system service, run: sudo openclaw update" : "."}`,
  };
}
