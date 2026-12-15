import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type { LocalWorkspaceManifestCheckpoint } from "./local-workspace-store.types.js";
import { sameEntry } from "./workspace-manifest-comparison.js";
import { applyWorkspaceSourceOverlay } from "./workspace-manifest-overlay.js";
import {
  parseWorkerWorkspaceManifest,
  serializeWorkerWorkspaceManifest,
  type WorkerWorkspaceManifestEntry,
} from "./workspace-manifest.js";
import { localWorkspaceNode } from "./workspace-reconcile-fs.js";

type FileEntry = Extract<WorkerWorkspaceManifestEntry, { type: "file" }>;

/** A resolution is complete only when both files still match the recorded save.
 * The caller holds the guest pause and the projection lease through publication. */
export async function verifyWorkspaceResolutions(
  checkpoint: LocalWorkspaceManifestCheckpoint,
  canonical: string,
  projection: string,
  conflicts: string[],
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
    } else {
      conflicts.push(resolution.path);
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
