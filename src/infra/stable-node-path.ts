import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { stableHomebrewNodePathCandidates } from "@openclaw/normalization-core/stable-node-path";
import { pathExists } from "./fs-safe.js";

export async function resolveFnmShellNodePath(nodePath: string): Promise<string> {
  const portable = nodePath.replaceAll("\\", "/");
  return /(?:^|\/)fnm_multishells\/[^/]+\/(?:bin\/)?node(?:\.exe)?$/iu.test(portable)
    ? fs.realpath(nodePath)
    : nodePath;
}

export async function resolveStableNodePath(nodePath: string): Promise<string> {
  const canonicalPath = await resolveFnmShellNodePath(nodePath);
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
