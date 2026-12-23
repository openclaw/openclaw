import { existsSync, unlinkSync } from "node:fs";
import path from "node:path";
import { claimNodeHostRuntimeActivation } from "../../node-host-launcher.mjs";
import { resolveStateDir } from "../config/paths.js";
import { ignoreMissingPath } from "../infra/errno.js";

export function reconcileNodeRuntimeSelection(
  options: { channel?: string; tag?: string; sha?: string; dryRun?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (
    options.dryRun ||
    !(options.channel || options.tag || options.sha) ||
    env.OPENCLAW_UPDATE_POST_CORE === "1"
  ) {
    return;
  }
  const directory = path.join(resolveStateDir(env), "node-runtime");
  if (!existsSync(directory)) {
    return;
  }
  const release = claimNodeHostRuntimeActivation(directory);
  try {
    for (const name of ["current.previous", "current"]) {
      try {
        unlinkSync(path.join(directory, name));
      } catch (error) {
        ignoreMissingPath(error);
      }
    }
  } finally {
    release();
  }
}
