import { realpathSync } from "node:fs";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isMissingPathError } from "../infra/errors.js";

export function memoryHostRootsOverlap(left: string, right: string): boolean {
  const inside = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
  };
  return inside(left, right) || inside(right, left);
}

export function canonicalWorkspaceKey(canonical: string): string {
  const normalized = canonical.replaceAll("\\", "/");
  return sha256Hex(process.platform === "win32" ? normalized.toLowerCase() : normalized);
}

export function resourceWorkspaceKey(workspaceDir: string, resourceId: string | null): string {
  if (resourceId !== null) {
    return sha256Hex(JSON.stringify(["memory-resource-v1", resourceId]));
  }
  const resolved = path.resolve(workspaceDir);
  let canonical = resolved;
  try {
    canonical = realpathSync.native(resolved);
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
  }
  return canonicalWorkspaceKey(canonical);
}

// The same logical path can be remapped repeatedly. Retries of one reservation must be idempotent.
export function remappedHistoryKey(
  workspaceKey: string,
  relativePath: string,
  reservationId: string,
): string {
  return `${workspaceKey}:${sha256Hex(JSON.stringify([relativePath, reservationId]))}`;
}
