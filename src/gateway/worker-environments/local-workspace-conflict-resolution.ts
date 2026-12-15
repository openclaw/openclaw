import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type { LocalWorkspaceManifestCheckpoint } from "./local-workspace-store.types.js";
import { sameEntry } from "./workspace-manifest-comparison.js";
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
  ref: string,
  checkpoint: Pick<
    LocalWorkspaceManifestCheckpoint,
    "baseManifestRef" | "currentManifestRef" | "buildCacheInputs" | "fileConflicts"
  >,
) {
  if (isLocalWorkspaceBaseRefreshRef(ref)) {
    return undefined;
  }
  if (checkpoint.fileConflicts) {
    return { ref, paths: checkpoint.fileConflicts };
  }
  // A pending scan can predate conflict indexing (2026.12.12). Inspect the
  // staged delta without replaying it before Files checks the preview version.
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
  const paths = retainedConflictPaths(pending);
  // A matching result can settle normally. An unresolved deletion still
  // blocks ordinary edits even though it has no editable file.
  return paths.length
    ? { ref, paths: pendingRegularFiles(staged.current.entries, paths) }
    : undefined;
}

export function pendingRegularFiles(
  entries: readonly WorkerWorkspaceManifestEntry[],
  paths: readonly string[],
) {
  // A recreated deletion or type change has no staged file to replace.
  const files = new Set(
    entries.filter((entry) => entry.type === "file").map((entry) => entry.path),
  );
  return paths.filter((file) => files.has(file));
}

/** A resolution is complete only when both files still match the recorded save.
 * The caller holds the guest pause and the projection lease through publication. */
export async function verifyWorkspaceResolutions(
  checkpoint: LocalWorkspaceManifestCheckpoint,
  canonical: string,
  projection: string,
) {
  const verified = new Map<string, FileEntry>();
  for (const resolution of checkpoint.fileResolutions ?? []) {
    const file = await localWorkspaceNode(canonical, resolution.path);
    if (
      file?.type === "file" &&
      file.sha256 === resolution.sha256 &&
      file.mode === resolution.mode &&
      sameEntry(file, await localWorkspaceNode(projection, resolution.path))
    ) {
      verified.set(file.path, file);
    }
  }
  return verified;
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
