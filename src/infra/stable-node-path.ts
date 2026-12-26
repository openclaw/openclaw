import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { stableHomebrewNodePathCandidates } from "@openclaw/normalization-core/stable-node-path";
import { pathExists } from "./fs-safe.js";

/**
 * Version-manager shells expose a per-shell link to the running Node, such as
 * fnm's `<localappdata>/fnm_multishells/<pid>_<stamp>/node.exe`. The link exists
 * while the installing shell lives and disappears when it exits, so a service
 * recorded with that path fails to launch afterwards. Resolve the link to the
 * installation it points at, which is what survives the shell.
 */
async function canonicalNodePath(nodePath: string): Promise<string> {
  try {
    return await fs.realpath(nodePath);
  } catch {
    return nodePath;
  }
}

export async function resolveStableNodePath(nodePath: string): Promise<string> {
  const canonicalPath = await canonicalNodePath(nodePath);
  for (const candidate of stableHomebrewNodePathCandidates(canonicalPath)) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }
  return canonicalPath;
}

export function resolveLaunchableNodePath(nodePath = process.execPath): string {
  if (existsSync(nodePath)) {
    return nodePath;
  }
  return stableHomebrewNodePathCandidates(nodePath).find(existsSync) ?? nodePath;
}
