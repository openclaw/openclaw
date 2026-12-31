import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  prepareWorkspacePatch,
  runWorkspaceFilesystemComputation,
} from "../../src/gateway/worker-environments/workspace-manifest-worker.ts";
import type { WorkerWorkspaceManifestEntry } from "../../src/gateway/worker-environments/workspace-manifest.ts";
import { recoverWorkerWorkspaceReconciliation } from "../../src/gateway/worker-environments/workspace-reconcile-recovery.ts";

export async function createGitWorkspaceForkWorkload(directory: string) {
  const root = path.join(directory, "workspace");
  const stagingRoot = path.join(directory, "staging");
  const patchPath = path.join(directory, "workspace.patch");
  await Promise.all([
    fs.mkdir(root, { recursive: true }),
    fs.mkdir(stagingRoot, { recursive: true }),
  ]);
  async function entries(
    destination: string,
    changed: boolean,
  ): Promise<WorkerWorkspaceManifestEntry[]> {
    const manifest: WorkerWorkspaceManifestEntry[] = [];
    for (let index = 0; index < 64; index++) {
      const file = `file-${index}.txt`;
      const contents = Buffer.from(
        `fixture ${index}\n`.repeat(768) + (changed && index < 8 ? "after\n" : "before\n"),
      );
      await fs.writeFile(path.join(destination, file), contents);
      manifest.push({
        path: file,
        type: "file",
        mode: 0o644,
        size: contents.byteLength,
        sha256: createHash("sha256").update(contents).digest("hex"),
      });
    }
    return manifest;
  }
  const [baseEntries, appliedEntries] = await Promise.all([
    entries(root, false),
    entries(stagingRoot, true),
  ]);
  const prepare = () => prepareWorkspacePatch({ root, stagingRoot, baseEntries, appliedEntries });
  const apply = async (patch: Uint8Array) => {
    await fs.writeFile(patchPath, patch);
    await runWorkspaceFilesystemComputation({
      type: "workspace.reconcile.apply",
      input: { root, patchPath, appliedEntries, directories: { retained: [], removed: [] } },
    });
    assert.match(await fs.readFile(path.join(root, "file-0.txt"), "utf8"), /after\n$/u);
  };
  const recover = async (result: Awaited<ReturnType<typeof prepare>>) => {
    await recoverWorkerWorkspaceReconciliation({
      root,
      journal: {
        ...result,
        version: 1,
        temporaryNonce: "fixture",
        baseManifestRef: `sha256:${"a".repeat(64)}`,
        currentManifestRef: `sha256:${"b".repeat(64)}`,
        baseEntries,
        appliedEntries,
      },
    });
    assert.match(await fs.readFile(path.join(root, "file-0.txt"), "utf8"), /before\n$/u);
  };
  return {
    prepare,
    async reconcile() {
      const result = await prepare();
      assert(result.patch.byteLength > 0);
      await apply(result.patch);
      await recover(result);
    },
  };
}
