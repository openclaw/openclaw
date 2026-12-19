import { existsSync } from "node:fs";
import { stableHomebrewNodePathCandidates } from "@openclaw/normalization-core/stable-node-path";
import { pathExists } from "./fs-safe.js";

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
