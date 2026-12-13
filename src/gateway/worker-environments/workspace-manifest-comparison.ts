import { isStringArray } from "@openclaw/normalization-core/record-coerce";
import { isStagedInputPath, stagedInputDirectoriesFromEntries } from "../../media/staged-inputs.js";
import {
  MAX_WORKSPACE_RESULT_CHANGED_PATHS,
  WorkspaceResultLimitError,
} from "./workspace-inventory-limits.js";
import {
  MAX_RECONCILIATION_FILE_BYTES,
  MAX_RECONCILIATION_TOTAL_BYTES,
  type WorkerWorkspaceManifest,
  type WorkerWorkspaceManifestEntry,
} from "./workspace-manifest.js";
import { workspacePathAncestors } from "./workspace-path-ancestors.js";
import {
  isDerivedWorkspacePath,
  buildCacheInputPaths,
  workspaceToolCacheHint,
} from "./workspace-path-exclusions.js";

type ManifestNode = WorkerWorkspaceManifestEntry | { path: string; type: "directory" };
const OVERSIZED_WORKSPACE_FILE_ERROR_PREFIX = "Cloud workspace result is too large: ";
const WORKSPACE_FILE_LIMIT_GUIDANCE = "\nThe file limit is ";
export const OVERSIZED_WORKSPACE_TOTAL_ERROR_PREFIX =
  "Cloud workspace staged result exceeds its byte limit";
const RECOVERY_CANDIDATES_PREFIX = "Largest new files: ";
/** Worker errors preserve messages, not custom fields; these paths are advice, never authority. */
export function workspaceSizeRecoveryPaths(error: Error): string[] {
  if (error.message.startsWith(OVERSIZED_WORKSPACE_FILE_ERROR_PREFIX)) {
    const file = error.message.slice(OVERSIZED_WORKSPACE_FILE_ERROR_PREFIX.length);
    const guidance = file.lastIndexOf(WORKSPACE_FILE_LIMIT_GUIDANCE);
    return [guidance === -1 ? file.split("\nCache guidance: ", 1)[0]! : file.slice(0, guidance)];
  }
  if (!error.message.startsWith(OVERSIZED_WORKSPACE_TOTAL_ERROR_PREFIX)) {
    return [];
  }
  const line = error.message.split("\n")[1];
  if (!line?.startsWith(RECOVERY_CANDIDATES_PREFIX)) {
    return [];
  }
  try {
    const paths: unknown = JSON.parse(line.slice(RECOVERY_CANDIDATES_PREFIX.length));
    return isStringArray(paths) ? paths : [];
  } catch {
    return [];
  }
}

export type WorkspaceNode = ManifestNode | { path: string; type: "unsupported" } | undefined;

type ManifestNodes = ReturnType<typeof manifestNodes>;
type ComparisonNodes = { baseNodes: ManifestNodes; currentNodes: ManifestNodes };
export type WorkspaceReconciliationPreparation = ReturnType<typeof prepareWorkspaceReconciliation>;
export type WorkspacePreflightInput = {
  baseNodes: Array<[string, ManifestNode]>;
  currentNodes: WorkspacePreflightInput["baseNodes"];
  changedPaths: string[];
  buildCacheInputs?: string[];
};

export function sameEntry(left: WorkspaceNode, right: WorkspaceNode): boolean {
  if (left === right) {
    return true;
  }
  if (!left || !right || left.path !== right.path || left.type !== right.type) {
    return false;
  }
  switch (left.type) {
    case "file":
      return (
        right.type === "file" &&
        left.mode === right.mode &&
        left.size === right.size &&
        left.sha256 === right.sha256
      );
    case "symlink":
      return right.type === "symlink" && left.mode === right.mode && left.target === right.target;
    default:
      return true;
  }
}

export function manifestNodes(manifest: WorkerWorkspaceManifest) {
  const staged = stagedInputDirectoriesFromEntries(manifest.entries);
  const retained = buildCacheInputPaths(manifest.buildCacheInputs);
  const nodes = new Map<string, ManifestNode>();
  for (const directory of manifest.directories ?? []) {
    if (
      !isDerivedWorkspacePath(
        directory,
        retained.has(directory) || isStagedInputPath(directory, staged),
        manifest.buildCacheInputs !== undefined,
      )
    ) {
      nodes.set(directory, { path: directory, type: "directory" });
    }
  }
  for (const entry of manifest.entries) {
    if (
      !isDerivedWorkspacePath(
        entry.path,
        retained.has(entry.path) || isStagedInputPath(entry.path, staged),
        manifest.buildCacheInputs !== undefined,
      )
    ) {
      nodes.set(entry.path, entry);
    }
  }
  return nodes;
}

export function hasPathAncestor(paths: ReadonlySet<string>, entryPath: string): boolean {
  for (const ancestor of workspacePathAncestors(entryPath)) {
    if (paths.has(ancestor)) {
      return true;
    }
  }
  return false;
}

export function changedPaths(
  base: WorkerWorkspaceManifest,
  current: WorkerWorkspaceManifest,
): Set<string> {
  return diffNodePaths(manifestNodes(base), manifestNodes(current));
}

export function diffNodePaths(baseNodes: ManifestNodes, currentNodes: ManifestNodes): Set<string> {
  const changed = new Set<string>();
  // Preserve base order followed by newly introduced current paths.
  for (const entry of baseNodes.values()) {
    if (!sameEntry(entry, currentNodes.get(entry.path))) {
      changed.add(entry.path);
    }
  }
  for (const entryPath of currentNodes.keys()) {
    if (!baseNodes.has(entryPath)) {
      changed.add(entryPath);
    }
  }
  return changed;
}

/** Immutable source facts live for one apply; every preflight still reads the target afresh. */
export function prepareWorkspaceReconciliation(
  base: WorkerWorkspaceManifest,
  current: WorkerWorkspaceManifest,
  nodes?: ComparisonNodes,
) {
  const preflight: WorkspacePreflightInput = {
    baseNodes: [],
    currentNodes: [],
    changedPaths: [],
    buildCacheInputs:
      base.buildCacheInputs === undefined && current.buildCacheInputs === undefined
        ? undefined
        : [
            ...buildCacheInputPaths([
              ...(base.buildCacheInputs ?? []),
              ...(current.buildCacheInputs ?? []),
            ]),
          ],
  };
  if (!nodes && base === current) {
    return {
      preflight,
      includePaths: current.baseCommit ? new Set(manifestNodes(current).keys()) : undefined,
    };
  }
  const { baseNodes, currentNodes } = nodes ?? {
    baseNodes: manifestNodes(base),
    currentNodes: manifestNodes(current),
  };
  const changed = diffNodePaths(baseNodes, currentNodes);
  preflight.changedPaths = [...changed];
  const inspected = new Set(changed);
  for (const entryPath of changed) {
    for (const ancestor of workspacePathAncestors(entryPath)) {
      inspected.add(ancestor);
    }
  }
  for (const entryPath of inspected) {
    const previous = baseNodes.get(entryPath);
    const next = currentNodes.get(entryPath);
    if (previous) {
      preflight.baseNodes.push([entryPath, previous]);
    }
    if (next) {
      preflight.currentNodes.push([entryPath, next]);
    }
  }
  return {
    preflight,
    includePaths: current.baseCommit
      ? new Set([...baseNodes.keys(), ...currentNodes.keys()])
      : undefined,
  };
}

export function parseChangedWorkspaceResult(
  base: WorkerWorkspaceManifest,
  current: WorkerWorkspaceManifest,
  enforceChangeLimit = true,
  nodes?: ComparisonNodes,
): { changed: boolean; entries: WorkerWorkspaceManifestEntry[] } {
  if (!nodes && base === current) {
    return { changed: false, entries: [] };
  }
  const { baseNodes, currentNodes } = nodes ?? {
    baseNodes: manifestNodes(base),
    currentNodes: manifestNodes(current),
  };
  let changedPathCount = 0;
  const entries: WorkerWorkspaceManifestEntry[] = [];
  const newFiles: Array<Extract<WorkerWorkspaceManifestEntry, { type: "file" }>> = [];
  for (const entry of currentNodes.values()) {
    const previous = baseNodes.get(entry.path);
    if (!sameEntry(previous, entry)) {
      changedPathCount++;
      if (entry.type !== "directory") {
        entries.push(entry);
        if (!previous && entry.type === "file" && entry.size > 0) {
          newFiles.push(entry);
        }
      }
    }
  }
  for (const entryPath of baseNodes.keys()) {
    if (!currentNodes.has(entryPath)) {
      changedPathCount++;
    }
  }
  if (enforceChangeLimit && changedPathCount > MAX_WORKSPACE_RESULT_CHANGED_PATHS) {
    throw new WorkspaceResultLimitError(
      `Workspace result changes ${changedPathCount} files/directories (limit ${MAX_WORKSPACE_RESULT_CHANGED_PATHS}).`,
    );
  }
  let totalBytes = 0;
  for (const entry of entries) {
    if (entry.type === "file" && entry.size > MAX_RECONCILIATION_FILE_BYTES) {
      throw new Error(
        OVERSIZED_WORKSPACE_FILE_ERROR_PREFIX +
          entry.path +
          WORKSPACE_FILE_LIMIT_GUIDANCE +
          `${MAX_RECONCILIATION_FILE_BYTES / (1024 * 1024)} MiB. Move this file outside the workspace or reduce its size, then retry.` +
          workspaceToolCacheHint(entry.path),
      );
    }
    totalBytes += entry.type === "file" ? entry.size : Buffer.byteLength(entry.target);
  }
  if (totalBytes > MAX_RECONCILIATION_TOTAL_BYTES) {
    const candidates = newFiles.toSorted((left, right) => right.size - left.size).slice(0, 5);
    throw new WorkspaceResultLimitError(
      OVERSIZED_WORKSPACE_TOTAL_ERROR_PREFIX +
        ": " +
        totalBytes +
        " bytes across " +
        entries.length +
        " changed files/symlinks; " +
        MAX_RECONCILIATION_TOTAL_BYTES +
        " byte limit.\n" +
        RECOVERY_CANDIDATES_PREFIX +
        JSON.stringify(candidates.map((entry) => entry.path)) +
        "\n",
    );
  }
  return { changed: changedPathCount > 0, entries };
}
