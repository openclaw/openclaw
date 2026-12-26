import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { stableHomebrewNodePathCandidates } from "@openclaw/normalization-core/stable-node-path";
import { pathExists } from "./fs-safe.js";

// Managed services must probe the durable target before the shell link changes.
// Foreground callers can outlive the link and must not require it to still exist.
export async function resolveFnmShellNodePath(nodePath: string): Promise<string> {
  const portable = nodePath.replaceAll("\\", "/");
  return /(?:^|\/)fnm_multishells\/[^/]+\/(?:bin\/)?node(?:\.exe)?$/iu.test(portable)
    ? fs.realpath(nodePath)
    : nodePath;
}

export async function resolveStableNodePath(nodePath: string): Promise<string> {
  for (const candidate of stableHomebrewNodePathCandidates(nodePath)) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }
  return nodePath;
}

export function resolveLaunchableNodePath(nodePath = process.execPath): string {
  if (existsSync(nodePath)) {
    return nodePath;
  }
  return stableHomebrewNodePathCandidates(nodePath).find(existsSync) ?? nodePath;
}
