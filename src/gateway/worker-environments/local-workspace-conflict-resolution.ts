import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type { LocalWorkspaceManifestCheckpoint } from "./local-workspace-store.types.js";
import { sameEntry, type WorkspacePreflightInput } from "./workspace-manifest-comparison.js";
import { applyWorkspaceSourceOverlay } from "./workspace-manifest-overlay.js";
import {
  loadStagedWorkspaceManifest,
  preflightWorkspaceApply,
} from "./workspace-manifest-worker.js";
import {
  parseWorkerWorkspaceManifest,
  serializeWorkerWorkspaceManifest,
  type WorkerWorkspaceManifestEntry,
} from "./workspace-manifest.js";
import { retainedConflictPaths } from "./workspace-reconcile-core.js";
import { localWorkspaceNode } from "./workspace-reconcile-fs.js";
import { isLocalWorkspaceBaseRefreshRef } from "./workspace-result-inventory.js";
import { hasWorkerWorkspaceResultRef } from "./workspace-result-staging.js";

type FileEntry = Extract<WorkerWorkspaceManifestEntry, { type: "file" }>;

export async function pendingWorkspaceFiles(
  root: string,
  projection: string,
  ref: string,
  checkpoint: Pick<
    LocalWorkspaceManifestCheckpoint,
    "baseManifestRef" | "currentManifestRef" | "buildCacheInputs" | "fileResolutions"
  >,
) {
  if (isLocalWorkspaceBaseRefreshRef(ref)) {
    return undefined;
  }
  // A retained result can converge between previews. Inspect the original
  // staged delta without replaying it or caching a list of editable files.
  if (!(await hasWorkerWorkspaceResultRef({ root, stagedResultRef: ref }))) {
    return undefined;
  }
  const staged = await loadStagedWorkspaceManifest(
    root,
    ref,
    undefined,
    checkpoint.buildCacheInputs,
  );
  if (
    staged.baseManifestRef !== checkpoint.baseManifestRef ||
    staged.currentManifestRef !== checkpoint.currentManifestRef
  ) {
    throw new Error("Local workspace checkpoint payload changed");
  }
  const pending = await preflightWorkspaceApply({ root, ...staged.reconciliation.preflight });
  const { paths } = await inspectWorkspaceConflicts(
    retainedConflictPaths(pending),
    checkpoint.fileResolutions,
    root,
    projection,
    staged.reconciliation.preflight,
  );
  // A matching result can settle normally. An unresolved deletion still
  // blocks ordinary edits even though it has no editable file.
  if (!paths.length) {
    return undefined;
  }
  // A recreated deletion or type change has no staged file to replace.
  const files = new Set(
    staged.changedEntries.filter((entry) => entry.type === "file").map((entry) => entry.path),
  );
  return { ref, paths: paths.filter((file) => files.has(file)) };
}

/** Preview is read-only. Settlement repeats this check with the guest paused
 * before the verified entries can replace the staged guest bytes. */
export async function inspectWorkspaceConflicts(
  paths: string[],
  resolutions: LocalWorkspaceManifestCheckpoint["fileResolutions"],
  canonical: string,
  projection: string,
  projectionPreflight: WorkspacePreflightInput,
) {
  // The administrator can accept the staged draft while the guest changes it
  // again. A host-only check would let synchronization replay that new edit.
  const guest = await preflightWorkspaceApply({ root: projection, ...projectionPreflight });
  const pending = new Set(paths);
  for (const file of retainedConflictPaths(guest)) {
    pending.add(file);
  }
  const verified = new Map<string, FileEntry>();
  for (const resolution of resolutions ?? []) {
    const file = await localWorkspaceNode(canonical, resolution.path);
    if (
      file?.type === "file" &&
      file.sha256 === resolution.sha256 &&
      file.mode === resolution.mode &&
      sameEntry(file, await localWorkspaceNode(projection, resolution.path))
    ) {
      verified.set(file.path, file);
      pending.delete(file.path);
    } else {
      // A crash between the writes can leave only one side at the staged version.
      pending.add(resolution.path);
    }
  }
  return { paths: [...pending], verified };
}

/** The staged pair is a delta. Preserve uninspected entries from the accepted tree
 * and replace the staged guest entries with the bytes actually saved by Files. */
export function resolvedWorkspaceBaseline(
  checkpoint: LocalWorkspaceManifestCheckpoint,
  baseline: { rawManifest: string; manifestRef: string },
  verified: ReadonlyMap<string, FileEntry>,
) {
  const parse = (raw: string, ref: string) =>
    parseWorkerWorkspaceManifest(raw, ref, checkpoint.buildCacheInputs, "stored");
  const base = parse(checkpoint.baseManifestRaw, checkpoint.baseManifestRef);
  const current = parse(checkpoint.currentManifestRaw, checkpoint.currentManifestRef);
  const complete = parse(baseline.rawManifest, baseline.manifestRef);
  const merged = applyWorkspaceSourceOverlay(base, complete, {
    ...current,
    entries: current.entries.map((entry) => verified.get(entry.path) ?? entry),
  });
  const raw = serializeWorkerWorkspaceManifest(merged, "stored");
  return { raw, ref: `sha256:${sha256Hex(raw)}` };
}
