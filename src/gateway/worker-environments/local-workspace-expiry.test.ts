import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as gitOwner from "../../agents/worktrees/git.js";
import { localWorkspaceDigestBytes } from "./local-workspace-cas.js";
import { checkLocalWorkspaceExpiry } from "./local-workspace-expiry.js";
import {
  localWorkspaceManifestDocument,
  prepareLocalWorkspaceBuildInputs,
} from "./local-workspace-inventory.js";
import {
  createLocalWorkspaceManifestTree,
  localWorkspaceManifestRootReference,
} from "./local-workspace-manifest-tree.js";
import { withWorkspaceHashMemo } from "./workspace-hash-memo.js";
import {
  workerWorkspaceResultRef,
  workerWorkspaceResultStaging,
} from "./workspace-result-staging.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

function fileNode(file: string, contents: string) {
  return {
    path: file,
    type: "file" as const,
    mode: 0o644,
    size: Buffer.byteLength(contents),
    sha256: createHash("sha256").update(contents).digest("hex"),
  };
}

it.each([
  { receipt: false, accepted: "old", differentSize: "longer edit", sameSize: "new" },
  { receipt: true, accepted: "accepted", differentSize: "old", sameSize: "modified" },
])(
  "stops hashing edited retired files and fully verifies restored contents (receipt=$receipt)",
  async ({ receipt, accepted, differentSize, sameSize }) => {
    const root = await fs.realpath(dirs.make("workspace-expiry-"));
    const repoRoot = receipt ? await fs.realpath(dirs.make("workspace-repo-")) : root;
    const base = "a".repeat(40);
    const files = Array.from({ length: 8 }, (_, index) => fileNode(`file-${index}.txt`, "old"));
    const original = [...files, fileNode("last.txt", "old")];
    const current = [...files, fileNode("last.txt", accepted)];
    const records = createLocalWorkspaceManifestTree(original);
    const changed = path.join(root, "last.txt");
    const writeFiles = async (contents: string) => {
      await Promise.all(files.map((file) => fs.writeFile(path.join(root, file.path), contents)));
    };
    await writeFiles("old");
    const pending = receipt ? workerWorkspaceResultRef("expiry") : null;
    if (pending) {
      await fs.writeFile(changed, accepted);
      const baseline = localWorkspaceManifestDocument(original, base);
      const staged = localWorkspaceManifestDocument(current, base);
      await workerWorkspaceResultStaging.stageWorkerWorkspaceResult({
        root: repoRoot,
        stagingRoot: root,
        stagedResultRef: pending,
        baseManifestRef: baseline.manifestRef,
        baseManifestRaw: baseline.rawManifest,
        currentManifestRef: staged.manifestRef,
        currentManifestRaw: staged.rawManifest,
      });
    }
    const row = {
      revision: 0,
      projection_path: root,
      base_commit: base,
      baseline_ref: localWorkspaceManifestRootReference(records, base),
      baseline_json: null,
      pending_ref: pending,
      source_paths_json: "[]",
      tree_root_digest: localWorkspaceDigestBytes(records.get("")!.treeRef),
    };
    const expire = () =>
      checkLocalWorkspaceExpiry(
        row,
        {
          kind: "expire",
          worktree: { path: root, repoRoot, removedAt: 1 },
          checkReceipt: receipt,
        },
        records,
      );
    const metrics = { contentHashCount: 0, memoHitCount: 0 };
    const check = () => withWorkspaceHashMemo(new Map(), expire, metrics);
    if (pending) {
      await fs.unlink(changed);
    }
    await expect(check()).rejects.toThrow("unaccepted edits");
    expect(metrics.contentHashCount).toBe(0);
    expect(await fs.readFile(path.join(root, "file-0.txt"), "utf8")).toBe("old");
    await fs.writeFile(changed, accepted);
    const added = path.join(root, "unsaved.txt");
    await fs.writeFile(added, "keep");
    await expect(check()).rejects.toThrow("unaccepted edits");
    expect(metrics.contentHashCount).toBe(0);
    expect(await fs.readFile(added, "utf8")).toBe("keep");
    await fs.unlink(added);
    await fs.writeFile(changed, differentSize);
    await expect(check()).rejects.toThrow("unaccepted edits");
    expect(metrics.contentHashCount).toBe(0);
    await fs.writeFile(changed, sameSize);
    await expect(check()).rejects.toThrow("unaccepted edits");
    expect(metrics.contentHashCount).toBeGreaterThan(0);
    expect(await fs.readFile(changed, "utf8")).toBe(sameSize);

    // Change every file so discovery order cannot affect the short circuit.
    await writeFiles("new");
    metrics.contentHashCount = 0;
    await expect(check()).rejects.toThrow("unaccepted edits");
    expect(metrics.contentHashCount).toBeGreaterThan(0);
    expect(metrics.contentHashCount).toBeLessThan(current.length);

    metrics.contentHashCount = 0;
    await writeFiles("old");
    await fs.writeFile(changed, accepted);
    const result = await check();
    expect(metrics.contentHashCount).toBe(current.length);
    if (receipt) {
      expect(result).toMatchObject({ kind: "expire", accepted: { entries: current } });
    } else {
      expect(result).toEqual({ kind: "expire" });
    }
  },
);

it("validates archived names without decoding a tree that has no build inputs", async () => {
  const ordinary = Buffer.from("README.md\0src/article-ä.txt\0");
  using decode = vi.spyOn(ordinary, "toString");
  using inventory = vi.spyOn(gitOwner, "requireGitBuffer");
  const read = () =>
    prepareLocalWorkspaceBuildInputs({
      worktree: {
        path: "retired",
        repoRoot: "repo",
        removedAt: 1,
        snapshotRef: "refs/heads/saved",
      },
      projection: { source_paths_json: "[]", baseline_ref: "base" },
      assertCurrent: () => {},
      retainSourcePaths: async () => {},
    });

  inventory.mockResolvedValueOnce(ordinary);
  expect((await read()).retained).toEqual([]);
  expect(decode).not.toHaveBeenCalled();

  inventory.mockResolvedValueOnce(Buffer.from([0xff, 0]));
  await expect(read()).rejects.toThrow("UTF-8");

  const prefix = "docs/résumé.md\0";
  const span =
    "fixtures/.artifacts/build-cache-inputs/copy\0.artifacts/build-all-cache/source\0.artifacts/build-cache-inputs/saved";
  const archived = Buffer.from(prefix + span + "\0src/unrelated.ts\0");
  using decodeRange = vi.spyOn(archived, "toString");
  inventory.mockResolvedValueOnce(archived);
  expect((await read()).retained).toEqual([
    ".artifacts",
    ".artifacts/build-all-cache",
    ".artifacts/build-all-cache/source",
    ".artifacts/build-cache-inputs",
    ".artifacts/build-cache-inputs/saved",
  ]);
  expect(decodeRange).toHaveBeenCalledWith(
    "utf8",
    Buffer.byteLength(prefix),
    Buffer.byteLength(prefix + span),
  );
});
