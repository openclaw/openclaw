import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { claimNodeHostRuntimeActivation } from "../../node-host-launcher.mjs";
import { resolveStateDir } from "../config/paths.js";
import { formatErrorMessage } from "../infra/errors.js";
import { defaultRuntime } from "../runtime.js";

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
  try {
    const directory = path.join(resolveStateDir(env), "node-runtime");
    if (!existsSync(directory)) {
      return;
    }
    using _ = { [Symbol.dispose]: claimNodeHostRuntimeActivation(directory) };
    for (const name of ["current.previous", "current"]) {
      rmSync(path.join(directory, name), { force: true });
    }
  } catch (error) {
    defaultRuntime.error(
      `Warning: OpenClaw update completed, but the node may still start its previous version. Resolve this error and retry the same update: ${formatErrorMessage(error)}`,
    );
  }
}
